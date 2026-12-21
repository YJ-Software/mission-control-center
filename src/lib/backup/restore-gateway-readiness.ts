import { setTimeout as sleep } from 'node:timers/promises'

type Log = (stream: 'stderr' | 'system', text: string) => void

export interface RestoreGateway {
  stop(): Promise<void>
  start(): Promise<void>
  waitHealthy(timeoutMs: number): Promise<boolean>
  waitAgentDatabases(timeoutMs: number): Promise<string[]>
}

/** 回傳已確定無法使用的 agent。舊版未提供明細時沿用 HTTP 檢查結果。 */
export async function waitForAgentDatabases(baseUrl: string, timeoutMs: number, log: Log): Promise<string[]> {
  const url = new URL('/readyz', baseUrl)
  const deadline = Date.now() + timeoutMs
  const logged = new Set<string>()
  const pause = () => sleep(Math.min(1000, Math.max(0, deadline - Date.now())))
  for (let remaining; (remaining = deadline - Date.now()) > 0; await pause()) {
    let body: { ready?: boolean; coreReady?: boolean; failing?: unknown[]; agentDatabases?: Array<{ agentId: string; code: string }> } | null
    try {
      const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(Math.min(remaining, 3000)) })
      body = await response.json().catch((e) => {
        if (e instanceof SyntaxError) return null
        throw e
      })
    } catch {
      continue
    }
    if (!Array.isArray(body?.failing)) return []
    const failing = body.failing.filter((value): value is string => typeof value === 'string')
    const pending = new Set<string>()
    if (Array.isArray(body.agentDatabases)) {
      for (const db of body.agentDatabases) {
        if (db?.code === 'agent-database-inspection-pending') pending.add(`agent-database:${db.agentId}`)
      }
    }
    const agents = failing.filter((entry) => entry.startsWith('agent-database:'))
    for (const entry of failing) {
      if (agents.includes(entry) || logged.has(entry)) continue
      logged.add(entry)
      log('system', `gateway 就緒檢查：${entry}`)
    }
    const degraded = agents.filter((entry) => !pending.has(entry))
    if (degraded.length) return degraded
    // 舊版沒有 coreReady。短暫的啟動狀態會先於 agent 錯誤回報。
    if (body.ready === true || (body.coreReady !== false && !pending.size &&
      !failing.some((entry) => entry.startsWith('startup-') || entry === 'gateway-draining'))) return []
  }
  log('stderr', '警告：等待 gateway 就緒逾時，尚未確認 agent 資料庫可用，已保留還原資料')
  return []
}

export async function checkRestoredGateway(
  root: string,
  { gateway, convertAgentDatabasesToWal, log }: {
    gateway: RestoreGateway
    convertAgentDatabasesToWal(root: string): void
    log: Log
  },
  timeoutMs: number,
): Promise<void> {
  const check = async () => {
    const deadline = Date.now() + timeoutMs
    if (!(await gateway.waitHealthy(timeoutMs).catch(() => false))) {
      throw new Error('還原後 gateway 未回應')
    }
    return gateway.waitAgentDatabases(deadline - Date.now())
  }
  const failed = await check()
  if (!failed.length) return
  const agents = failed.join('、')
  log('system', `agent 資料庫無法使用（${agents}），將停止 gateway、轉換 WAL 並重新啟動一次`)
  let remaining: string[]
  try {
    await gateway.stop()
    convertAgentDatabasesToWal(root)
    await gateway.start()
    remaining = await check()
  } catch (e) {
    throw new Error(`agent 資料庫復原失敗（${agents}）：${(e as Error).message}`)
  }
  if (remaining.length) throw new Error(`重新啟動後 agent 資料庫仍無法使用：${remaining.join('、')}`)
}
