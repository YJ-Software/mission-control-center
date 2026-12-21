import { lstatSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import Database from 'better-sqlite3'

/** gateway 停止時或換檔前執行，避免 OpenClaw 首次可寫開啟才搶獨占鎖。 */
export function convertAgentDatabasesToWal(root: string): void {
  const agents = join(root, 'agents')
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory() ||
      !lstatSync(agents, { throwIfNoEntry: false })?.isDirectory()) return
  for (const id of readdirSync(agents)) {
    const agent = join(agents, id)
    if (!lstatSync(agent)?.isDirectory()) continue
    const dir = join(agent, 'agent')
    if (!lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) continue
    const path = join(dir, 'openclaw-agent.sqlite')
    const before = lstatSync(path, { throwIfNoEntry: false })
    if (!before) continue
    try {
      // SQLite 也會自己開啟日誌檔，先確定它們都在這個目錄內。
      const sidecars = ['-wal', '-shm', '-journal'].map((suffix) => path + suffix)
      for (const file of [path, ...sidecars]) {
        const entry = lstatSync(file, { throwIfNoEntry: false })
        if (entry && (!entry.isFile() || entry.nlink !== 1)) {
          throw new Error(`必須是無其他連結的一般檔案：${file}`)
        }
      }
      const db = new Database(path, { fileMustExist: true })
      try {
        if (db.pragma('journal_mode = WAL', { simple: true }) !== 'wal') {
          throw new Error('SQLite 未切換為 WAL')
        }
        const [checkpoint] = db.pragma('wal_checkpoint(TRUNCATE)') as Array<{ busy: number }>
        if (checkpoint?.busy !== 0) throw new Error('無法將 WAL 合併回資料庫')
      } finally {
        db.close()
      }
      if (sidecars.slice(0, 2).some((file) => lstatSync(file, { throwIfNoEntry: false }))) {
        throw new Error('關閉資料庫後仍有 WAL 或 SHM 檔案')
      }
      const after = lstatSync(path)
      if (before.mode !== after.mode || before.uid !== after.uid || before.gid !== after.gid) {
        throw new Error('檔案權限或擁有者已變更')
      }
      // 封存的驗證結果只適用原檔，讓 OpenClaw 重新檢查轉換後的資料庫。
      rmSync(path + '.seal', { force: true })
    } catch (e) {
      throw new Error(`無法將 agent 資料庫切換為 WAL（${path}）：${(e as Error).message}`)
    }
  }
}
