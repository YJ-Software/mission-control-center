import * as diskFs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Database from 'better-sqlite3'
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest'
import './helpers/offline-owner-mocks'
import {
  createOpenClawBackup,
  verifyOpenClawBackup,
  restoreOpenClawBackup,
  type OpenClawBackendDeps,
} from '@/lib/backup/openclaw-backend'
import { convertAgentDatabasesToWal } from '@/lib/backup/agent-db-wal'

const HOME = '/home/u'

/** 記憶體假 fs：node = 字串(檔案內容) | 物件(目錄) | {link} (symlink) */
type Node = string | { [k: string]: Node } | { __link: string }
function isDir(n: Node | undefined): n is { [k: string]: Node } {
  return typeof n === 'object' && n !== null && !('__link' in n)
}
class FakeFs {
  root: { [k: string]: Node } = {}
  failOn: { op: string; match: RegExp; once?: boolean }[] = []
  private parts(p: string) {
    return p.split('/').filter(Boolean)
  }
  private parent(p: string, create = false) {
    const ps = this.parts(p)
    const name = ps.pop()!
    let cur = this.root
    for (const seg of ps) {
      let next = cur[seg]
      if (!isDir(next)) {
        if (!create) return null
        next = cur[seg] = {}
      }
      cur = next
    }
    return { dir: cur, name }
  }
  private get(p: string): Node | undefined {
    const pr = this.parent(p)
    return pr ? pr.dir[pr.name] : undefined
  }
  private maybeFail(op: string, p: string) {
    const f = this.failOn.find((x) => x.op === op && x.match.test(p))
    if (f) {
      if (f.once) this.failOn.splice(this.failOn.indexOf(f), 1)
      throw new Error(`injected ${op} failure on ${p}`)
    }
  }
  put(p: string, n: Node) {
    const pr = this.parent(p, true)!
    pr.dir[pr.name] = n
  }
  snapshot(p: string): Node | undefined {
    const n = this.get(p)
    return n === undefined ? undefined : JSON.parse(JSON.stringify(n))
  }
  existsSync = (p: string) => this.get(p) !== undefined
  readdirSync = ((p: string) => {
    const n = this.get(p)
    if (!isDir(n)) throw new Error(`ENOTDIR ${p}`)
    return Object.keys(n).sort()
  }) as unknown as OpenClawBackendDeps['fs']['readdirSync']
  renameSync = (a: string, b: string) => {
    this.maybeFail('rename', a + ' -> ' + b)
    const src = this.parent(a)
    if (!src || src.dir[src.name] === undefined) throw new Error(`ENOENT ${a}`)
    const dst = this.parent(b)
    if (!dst) throw new Error(`ENOENT parent of ${b}`)
    const existing = dst.dir[dst.name]
    const moving = src.dir[src.name]
    if (existing !== undefined) {
      // 比照 Linux rename(2)：目的地是非空目錄 -> ENOTEMPTY；目錄蓋不了檔案/反之；空目錄與檔案可被取代
      if (isDir(existing) && Object.keys(existing).length > 0) throw new Error(`ENOTEMPTY ${b}`)
      if (isDir(existing) !== isDir(moving)) throw new Error(`ENOTDIR/EISDIR ${b}`)
    }
    dst.dir[dst.name] = moving
    delete src.dir[src.name]
  }
  rmSync = ((p: string, o?: { force?: boolean; recursive?: boolean }) => {
    this.maybeFail('rm', p)
    const pr = this.parent(p)
    if (!pr || pr.dir[pr.name] === undefined) {
      if (o?.force) return
      throw new Error(`ENOENT ${p}`)
    }
    if (isDir(pr.dir[pr.name]) && !o?.recursive) throw new Error(`ERR_FS_EISDIR ${p}`)
    delete pr.dir[pr.name]
  }) as unknown as OpenClawBackendDeps['fs']['rmSync']
  cpSync = ((a: string, b: string, o?: { verbatimSymlinks?: boolean }) => {
    this.maybeFail('cp', a + ' -> ' + b)
    if (!o?.verbatimSymlinks) throw new Error('cpSync must use verbatimSymlinks')
    const n = this.get(a)
    if (n === undefined) throw new Error(`ENOENT ${a}`)
    const copy = JSON.parse(JSON.stringify(n)) as Node
    const existing = this.get(b)
    // 真正的 cpSync 會把目錄「合併」進既有目錄
    if (isDir(existing) && isDir(copy)) Object.assign(existing, copy)
    else this.put(b, copy)
  }) as unknown as OpenClawBackendDeps['fs']['cpSync']
  lstatSync = ((p: string) => {
    const n = this.get(p)
    return n === undefined ? undefined : {
      mode: 0o700,
      isDirectory: () => isDir(n),
      isFile: () => typeof n === 'string',
      isSymbolicLink: () => typeof n === 'object' && '__link' in n,
    }
  }) as unknown as OpenClawBackendDeps['fs']['lstatSync']
  chmodSync = () => {}
  mkdirSync = ((p: string) => {
    if (!isDir(this.get(p))) this.put(p, {})
    return undefined
  }) as unknown as OpenClawBackendDeps['fs']['mkdirSync']
  private n = 0
  mkdtempSync = ((prefix: string) => {
    const p = `${prefix}${++this.n}`
    this.put(p, {})
    return p
  }) as unknown as OpenClawBackendDeps['fs']['mkdtempSync']
}

const LIVE_OPENCLAW = (): { [k: string]: Node } => ({
  'openclaw.json': 'LIVE-CONFIG',
  agents: { main: 'LIVE-AGENT' },
  extensions: { big: 'LIVE-EXT' },
  npm: { pkg: 'LIVE-NPM' },
  tmp: { x: 'LIVE-TMP' },
  skills: { s1: { __link: '../../.agents/skills/s1' } },
})
const STAGED_OPENCLAW = (): { [k: string]: Node } => ({
  'openclaw.json': 'RESTORED-CONFIG',
  agents: { main: 'RESTORED-AGENT' },
  extensions: { small: 'RESTORED-EXT' },
  skills: { s1: { __link: '../../.agents/skills/s1' } },
})

function setup(opts: { healthy?: boolean | 'throw'; restoreCode?: number } = {}) {
  const fs = new FakeFs()
  fs.put(`${HOME}/.openclaw`, LIVE_OPENCLAW())
  fs.put(`${HOME}/.agents/skills/s1`, { f: 'LIVE-SKILL-S1' })
  fs.put(`${HOME}/.agents/skills/mine`, { f: 'LIVE-MINE' })
  const calls: string[][] = []
  const events: string[] = []
  const logs: string[] = []
  const deps: OpenClawBackendDeps = {
    fs: fs as unknown as OpenClawBackendDeps['fs'],
    home: HOME,
    convertAgentDatabasesToWal: () => {},
    now: () => new Date('2026-10-06T08:00:00.123Z'),
    log: (_s, t) => logs.push(t),
    gateway: {
      stop: async () => void events.push('stop'),
      start: async () => void events.push('start'),
      waitHealthy: async () => {
        events.push('wait')
        if (opts.healthy === 'throw') throw new Error('probe boom')
        return opts.healthy !== false
      },
      waitAgentDatabases: async () => [],
    },
    run: async (args) => {
      calls.push(args)
      if (args[1] === 'restore') {
        if (opts.restoreCode) return { code: opts.restoreCode, stdout: '', stderr: 'restore exploded' }
        const target = args[args.indexOf('--target') + 1]
        const base = `${target}/ROOT/payload/posix${HOME}`
        fs.put(`${base}/.openclaw`, STAGED_OPENCLAW())
        fs.put(`${base}/.agents/skills/s1`, { f: 'RESTORED-SKILL-S1' })
        return { code: 0, stdout: `noise line\n${JSON.stringify({ ok: true, archiveRoot: 'ROOT' })}\n`, stderr: '' }
      }
      if (args[1] === 'create') {
        return {
          code: 0,
          stdout: JSON.stringify({ verified: true, archivePath: '/out/a.tar.gz', warnings: ['w1'] }),
          stderr: '',
        }
      }
      return { code: 0, stdout: JSON.stringify({ ok: true, runtimeVersion: '2026.9.8' }), stderr: '' }
    },
  }
  return { fs, deps, calls, events, logs }
}

describe('createOpenClawBackup / verify', () => {
  it('returns archivePath + verify version; args include --output --verify --json; warnings logged', async () => {
    const { deps, calls, logs } = setup()
    const r = await createOpenClawBackup('/out', deps)
    expect(r).toEqual({ archivePath: '/out/a.tar.gz', version: '2026.9.8', warnings: ['w1'] })
    expect(calls[0]).toEqual(['backup', 'create', '--output', '/out', '--verify', '--json'])
    expect(calls[1]).toEqual(['backup', 'verify', '/out/a.tar.gz', '--json'])
    expect(logs).toContain('w1')
  })
  it('create 的逾時給到 30 分鐘：2026-10-26 實機封存 2.1 GB 光 create --verify 就要 ~600 s，舊的 10 分鐘一半以上被砍', async () => {
    const { deps } = setup()
    const timeouts: Record<string, number> = {}
    const orig = deps.run
    deps.run = async (args, t) => {
      timeouts[args[1]] = t
      return orig(args, t)
    }
    await createOpenClawBackup('/out', deps)
    expect(timeouts.create).toBeGreaterThanOrEqual(30 * 60_000)
    expect(timeouts.verify).toBeGreaterThanOrEqual(5 * 60_000)
  })
  it('逾時（code 124）的錯誤訊息要說出逾時，不可只有空白原因', async () => {
    const { deps } = setup()
    deps.run = async () => ({ code: 124, stdout: '', stderr: '\ntimed out after 1800000ms' })
    const msg = await createOpenClawBackup('/out', deps).then(() => '', (e: Error) => e.message)
    expect(msg).toMatch(/timed out after 30 min/)
    expect(msg).not.toMatch(/: $/)
  })
  it('throws when verified is false, including stderr tail', async () => {
    const { deps } = setup()
    deps.run = async () => ({ code: 0, stdout: '{"verified":false,"archivePath":"/x"}', stderr: 'bad-sum' })
    await expect(createOpenClawBackup('/out', deps)).rejects.toThrow(/bad-sum/)
  })
  it('throws on non-zero exit', async () => {
    const { deps } = setup()
    deps.run = async () => ({ code: 2, stdout: '', stderr: 'disk full' })
    await expect(createOpenClawBackup('/out', deps)).rejects.toThrow(/disk full/)
  })
  it('non-zero exit keeps the OpenClaw Reason line instead of a tail that cuts it off (2026-10-20 regression)', async () => {
    // 實機 stderr 形狀（OpenClaw 2026.8.2 formatCliFailureLines）：Reason 行很長、後面接三行提示。
    // 舊實作取最後 300 字元，剛好切掉「Archive symbolic link target must be relative」這段真正原因。
    const stderr = [
      '[openclaw] The CLI command failed.',
      '[openclaw] Reason: Backup archive write failed: Archive symbolic link target must be relative: ' +
        '2026-10-20T22-00-38.721+08-00-openclaw-backup/payload/posix/home/moni/.openclaw/skills/supplier-search' +
        ' -> /home/moni/projects/direct-b2c/skills/supplier-search (after 1 attempt)',
      '[openclaw] Debug: set OPENCLAW_DEBUG=1 to include the stack trace.',
      '[openclaw] Try: openclaw doctor',
      '[openclaw] Help: openclaw --help',
      '',
    ].join('\n')
    const { deps } = setup()
    deps.run = async () => ({ code: 1, stdout: '', stderr })
    const err = await createOpenClawBackup('/out', deps).then(() => null, (e: Error) => e)
    expect(err).toBeInstanceOf(Error)
    const msg = (err as Error).message
    expect(msg).toContain('Archive symbolic link target must be relative')
    expect(msg).toContain('-> /home/moni/projects/direct-b2c/skills/supplier-search')
    expect(msg).not.toContain('OPENCLAW_DEBUG')
  })
  it('non-zero exit without a Reason line still reports the stderr tail, minus CLI hint lines', async () => {
    const { deps } = setup()
    deps.run = async () => ({
      code: 1,
      stdout: '',
      stderr: 'some raw failure text\n[openclaw] Try: openclaw doctor\n[openclaw] Help: openclaw --help\n',
    })
    const msg = await createOpenClawBackup('/out', deps).then(() => '', (e: Error) => e.message)
    expect(msg).toContain('some raw failure text')
    expect(msg).not.toContain('openclaw doctor')
  })
  it('throws when the post-create verify fails (unverified backup is not good)', async () => {
    const { deps } = setup()
    let n = 0
    deps.run = async () =>
      n++ === 0
        ? { code: 0, stdout: '{"verified":true,"archivePath":"/x"}', stderr: '' }
        : { code: 1, stdout: '', stderr: 'verify broke' }
    await expect(createOpenClawBackup('/out', deps)).rejects.toThrow(/verify broke/)
  })
  it('verify throws when ok !== true', async () => {
    const { deps } = setup()
    deps.run = async () => ({ code: 0, stdout: '{"ok":false}', stderr: '' })
    await expect(verifyOpenClawBackup('/a', deps)).rejects.toThrow()
  })
})

it('還原在停止 gateway 前轉換 SQLite 並移除過時的 seal，保留資料、檔案權限與擁有者', async () => {
  const home = diskFs.mkdtempSync(join(tmpdir(), 'mcc-agent-db-'))
  const { deps } = setup()
  let stagedDb = ''
  let original: diskFs.Stats
  deps.fs = diskFs
  deps.home = home
  deps.convertAgentDatabasesToWal = convertAgentDatabasesToWal
  deps.run = async (args) => {
    const agent = join(args[args.indexOf('--target') + 1], 'ROOT', 'payload', 'posix', home, '.openclaw', 'agents', 'main', 'agent')
    diskFs.mkdirSync(agent, { recursive: true })
    stagedDb = join(agent, 'openclaw-agent.sqlite')
    const db = new Database(stagedDb)
    db.exec('CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES (\'kept\')')
    db.close()
    diskFs.writeFileSync(stagedDb + '.seal', 'obsolete sidecar')
    diskFs.chmodSync(stagedDb, 0o640)
    original = diskFs.statSync(stagedDb)
    expect([...diskFs.readFileSync(stagedDb).subarray(18, 20)]).toEqual([1, 1])
    return { code: 0, stdout: '{"archiveRoot":"ROOT"}', stderr: '' }
  }
  deps.gateway.stop = async () => {
    expect([...diskFs.readFileSync(stagedDb).subarray(18, 20)]).toEqual([2, 2])
    expect(diskFs.existsSync(stagedDb + '.seal')).toBe(false)
  }
  try {
    await restoreOpenClawBackup('/a', deps)
    const live = join(home, '.openclaw', 'agents', 'main', 'agent', 'openclaw-agent.sqlite')
    expect(diskFs.statSync(live)).toMatchObject({ mode: original!.mode, uid: original!.uid, gid: original!.gid })
    for (const suffix of ['-wal', '-shm', '.seal']) expect(diskFs.existsSync(live + suffix)).toBe(false)
    const db = new Database(live, { readonly: true })
    try { expect(db.prepare('SELECT value FROM sample').get()).toEqual({ value: 'kept' }) } finally { db.close() }
  } finally {
    diskFs.rmSync(home, { recursive: true, force: true })
  }
})

describe('以真實 SQLite 檔案轉換 agent 資料庫', () => {
  let home: string
  beforeEach(() => { home = diskFs.mkdtempSync(join(tmpdir(), 'mcc-agent-db-')) })
  afterEach(() => diskFs.rmSync(home, { recursive: true, force: true }))

  it('第二個 agent 的資料庫損毀時在換檔前中止，現行資料不變且不停止 gateway', async () => {
    const { deps, events } = setup()
    const liveAgent = join(home, '.openclaw', 'agents', 'a-good', 'agent')
    const liveDb = join(liveAgent, 'openclaw-agent.sqlite')
    diskFs.mkdirSync(liveAgent, { recursive: true })
    const live = new Database(liveDb)
    live.exec("CREATE TABLE sample (value TEXT); INSERT INTO sample VALUES ('live')")
    live.close()
    const before = diskFs.readFileSync(liveDb)
    deps.fs = diskFs
    deps.home = home
    deps.run = async (args) => {
      const agents = join(args[args.indexOf('--target') + 1], 'ROOT', 'payload', 'posix', home, '.openclaw', 'agents')
      for (const id of ['a-good', 'b-corrupt']) diskFs.mkdirSync(join(agents, id, 'agent'), { recursive: true })
      const db = new Database(join(agents, 'a-good', 'agent', 'openclaw-agent.sqlite'))
      db.exec('CREATE TABLE sample (value TEXT)')
      db.close()
      diskFs.writeFileSync(join(agents, 'b-corrupt', 'agent', 'openclaw-agent.sqlite'), 'not a database '.repeat(100))
      return { code: 0, stdout: '{"archiveRoot":"ROOT"}', stderr: '' }
    }
    let firstHeader: number[] = []
    deps.convertAgentDatabasesToWal = (root) => {
      try {
        convertAgentDatabasesToWal(root)
      } finally {
        firstHeader = [...diskFs.readFileSync(join(root, 'agents', 'a-good', 'agent', 'openclaw-agent.sqlite')).subarray(18, 20)]
      }
    }
    await expect(restoreOpenClawBackup('/a', deps)).rejects.toThrow(/無法將 agent 資料庫切換為 WAL（.*b-corrupt/)
    expect(firstHeader).toEqual([2, 2]) // 第一個已轉換完成，失敗的確實是第二個
    expect(events).toEqual([])
    expect(diskFs.readdirSync(home)).toEqual(['.openclaw'])
    expect(diskFs.readdirSync(liveAgent)).toEqual(['openclaw-agent.sqlite'])
    expect(diskFs.readFileSync(liveDb).equals(before)).toBe(true)
  })

  it('尚未 checkpoint 的 -wal 內已提交的資料在轉換後仍保留', () => {
    const agent = join(home, 'agents', 'main', 'agent')
    diskFs.mkdirSync(agent, { recursive: true })
    const source = join(home, 'source.sqlite')
    const path = join(agent, 'openclaw-agent.sqlite')
    const bare = join(home, 'bare.sqlite')
    const count = (file: string) => {
      const db = new Database(file)
      try { return db.prepare('SELECT count(*) AS n FROM sample').get() } finally { db.close() }
    }
    const db = new Database(source)
    try {
      db.pragma('journal_mode = WAL')
      db.exec('CREATE TABLE sample (value TEXT)')
      db.pragma('wal_checkpoint(TRUNCATE)')
      db.pragma('wal_autocheckpoint = 0')
      db.exec("INSERT INTO sample VALUES ('one'), ('two')")
      // 連線仍開啟時複製，才會留下未合併的 -wal（正常關閉會自動 checkpoint）
      diskFs.copyFileSync(source, path)
      diskFs.copyFileSync(source + '-wal', path + '-wal')
      diskFs.copyFileSync(source, bare)
    } finally {
      db.close()
    }
    expect(count(bare)).toEqual({ n: 0 }) // 資料確實只在 -wal 內

    convertAgentDatabasesToWal(home)

    for (const suffix of ['-wal', '-shm']) expect(diskFs.existsSync(path + suffix)).toBe(false)
    expect(count(path)).toEqual({ n: 2 })
  })
})

function expectOnlyExistingPaths(fs: FakeFs, msg: string) {
  const paths = msg.match(/\/home\/u\/[^\s,;)]+/g) ?? []
  for (const raw of paths) {
    const p = raw.replace(/[.:]+$/, '')
    expect(fs.existsSync(p), `message names nonexistent path ${p}: ${msg}`).toBe(true)
  }
}

describe('原生備份還原的檔案權限', () => {
  let home: string
  let liveDir: string
  let deps: OpenClawBackendDeps

  beforeEach(() => {
    home = diskFs.mkdtempSync(join(tmpdir(), 'mcc-restore-modes-'))
    liveDir = join(home, '.openclaw')
    deps = {
      fs: diskFs,
      home,
      convertAgentDatabasesToWal: () => {},
      now: () => new Date('2026-10-06T08:00:00.123Z'),
      log: vi.fn(),
      gateway: {
        stop: vi.fn(async () => {}),
        start: vi.fn(async () => {}),
        waitHealthy: vi.fn(async () => true),
        waitAgentDatabases: vi.fn(async () => []),
      },
      run: async (args) => {
        const target = args[args.indexOf('--target') + 1]
        const root = join(target, 'ROOT', 'payload', 'posix', home, '.openclaw')
        diskFs.mkdirSync(join(root, 'state', 'nested'), { recursive: true })
        diskFs.chmodSync(root, 0o775)
        diskFs.chmodSync(join(root, 'state'), 0o775)
        diskFs.chmodSync(join(root, 'state', 'nested'), 0o777)
        diskFs.writeFileSync(join(root, 'state', 'nested', 'db'), 'restored')
        diskFs.chmodSync(join(root, 'state', 'nested', 'db'), 0o664)
        diskFs.writeFileSync(join(root, 'openclaw.json'), '{}')
        diskFs.chmodSync(join(root, 'openclaw.json'), 0o600)
        diskFs.symlinkSync(join(home, 'outside'), join(root, 'link'))
        diskFs.symlinkSync('missing', join(root, 'dangling'))
        return { code: 0, stdout: JSON.stringify({ archiveRoot: 'ROOT', warnings: ['first', 1, 'second'] }), stderr: '' }
      },
    }
  })

  afterEach(() => diskFs.rmSync(home, { recursive: true, force: true }))

  function mode(path: string) {
    return diskFs.lstatSync(path).mode & 0o7777
  }

  it('首次還原將根目錄設為 0700，收緊子目錄和一般檔案且略過 symlink', async () => {
    const outside = join(home, 'outside')
    const outsideFile = join(outside, 'file')
    diskFs.mkdirSync(outside)
    diskFs.chmodSync(outside, 0o777)
    diskFs.writeFileSync(outsideFile, 'outside')
    diskFs.chmodSync(outsideFile, 0o666)

    await restoreOpenClawBackup('/a.tar.gz', deps)

    expect(mode(liveDir)).toBe(0o700)
    expect(mode(join(liveDir, 'state'))).toBe(0o755)
    expect(mode(join(liveDir, 'state', 'nested'))).toBe(0o755)
    expect(mode(join(liveDir, 'state', 'nested', 'db'))).toBe(0o644)
    expect(mode(join(liveDir, 'openclaw.json'))).toBe(0o600)
    expect(diskFs.readlinkSync(join(liveDir, 'link'))).toBe(outside)
    expect(diskFs.readlinkSync(join(liveDir, 'dangling'))).toBe('missing')
    expect(mode(outside)).toBe(0o777)
    expect(mode(outsideFile)).toBe(0o666)
  })

  it('沿用現行根目錄的權限，並記錄還原 JSON 中的每則字串警告', async () => {
    diskFs.mkdirSync(liveDir)
    diskFs.chmodSync(liveDir, 0o2750)

    const { preRestoreDir } = await restoreOpenClawBackup('/a.tar.gz', deps)

    expect(mode(liveDir)).toBe(0o2750)
    expect(mode(preRestoreDir!)).toBe(0o2750)
    expect(deps.log).toHaveBeenNthCalledWith(1, 'system', 'first')
    expect(deps.log).toHaveBeenNthCalledWith(2, 'system', 'second')
    expect(deps.log).toHaveBeenCalledTimes(3)
  })

  it('chmod 失敗時清除暫存目錄，保留現行資料且不停止 gateway', async () => {
    diskFs.mkdirSync(liveDir, { mode: 0o700 })
    diskFs.writeFileSync(join(liveDir, 'marker'), 'live')
    deps.fs = { ...diskFs, chmodSync: () => { throw new Error('injected chmod failure') } }

    await expect(restoreOpenClawBackup('/a.tar.gz', deps)).rejects.toThrow(
      'Cannot normalize restored .openclaw permissions: injected chmod failure',
    )

    expect(deps.gateway.stop).not.toHaveBeenCalled()
    expect(deps.gateway.start).not.toHaveBeenCalled()
    expect(diskFs.readdirSync(home)).toEqual(['.openclaw'])
    expect(mode(liveDir)).toBe(0o700)
    expect(diskFs.readFileSync(join(liveDir, 'marker'), 'utf8')).toBe('live')
  })
})

describe('restoreOpenClawBackup', () => {
  const PRE = `${HOME}/.openclaw.pre-restore-2026-10-06T08-00-00-123Z`
  const FAILED = `${HOME}/.openclaw.failed-restore-2026-10-06T08-00-00-123Z`

  it('success: staged content live, extensions/npm/tmp from live, pre kept, stop→start, symlinks preserved', async () => {
    const { fs, deps, events } = setup()
    const r = await restoreOpenClawBackup('/a.tar.gz', deps)
    expect(r.preRestoreDir).toBe(PRE)
    const live = fs.snapshot(`${HOME}/.openclaw`) as { [k: string]: Node }
    expect(live['openclaw.json']).toBe('RESTORED-CONFIG')
    expect(live.agents).toEqual({ main: 'RESTORED-AGENT' })
    expect(live.extensions).toEqual({ big: 'LIVE-EXT' })
    expect(live.npm).toEqual({ pkg: 'LIVE-NPM' })
    expect(live.tmp).toEqual({ x: 'LIVE-TMP' })
    expect(live.skills).toEqual({ s1: { __link: '../../.agents/skills/s1' } })
    // pre 保留原 live 的其餘部分
    const pre = fs.snapshot(PRE) as { [k: string]: Node }
    expect(pre['openclaw.json']).toBe('LIVE-CONFIG')
    expect(pre.agents).toEqual({ main: 'LIVE-AGENT' })
    expect(pre.extensions).toBeUndefined()
    // managed skills：被取代者改名保留，沒被碰的不動
    expect(fs.snapshot(`${HOME}/.agents/skills/s1`)).toEqual({ f: 'RESTORED-SKILL-S1' })
    expect(fs.snapshot(`${HOME}/.agents/skills.pre-restore-2026-10-06T08-00-00-123Z/s1`)).toEqual({ f: 'LIVE-SKILL-S1' })
    expect(r.parkedSkillsDir).toBe(`${HOME}/.agents/skills.pre-restore-2026-10-06T08-00-00-123Z`)
    // 不可有任何 *.pre-restore-* 留在 skills 目錄裡（OpenClaw 會當成重複 skill 載入）
    expect(fs.readdirSync(`${HOME}/.agents/skills`).filter((n) => n.includes('pre-restore'))).toEqual([])
    expect(fs.snapshot(`${HOME}/.agents/skills/mine`)).toEqual({ f: 'LIVE-MINE' })
    expect(events).toEqual(['stop', 'start', 'wait'])
    // staging 已清除
    expect(fs.readdirSync(HOME).filter((n) => n.startsWith('.openclaw-restore-staging'))).toEqual([])
  })

  it('backup restore fails: live untouched, gateway never stopped, staging removed', async () => {
    const { fs, deps, events } = setup({ restoreCode: 3 })
    const before = fs.snapshot(HOME)
    await expect(restoreOpenClawBackup('/a.tar.gz', deps)).rejects.toThrow(/restore exploded/)
    expect(fs.snapshot(HOME)).toEqual(before) // staging 目錄也已清掉，整個 home 逐項相同
    expect(events).toEqual([])
  })

  it('archive without .openclaw: throws before touching live', async () => {
    const { fs, deps, events } = setup()
    const run = deps.run
    deps.run = async (args, t) => {
      if (args[1] === 'restore') {
        const target = args[args.indexOf('--target') + 1]
        fs.put(`${target}/ROOT/payload/posix${HOME}/other`, {})
        return { code: 0, stdout: '{"archiveRoot":"ROOT"}', stderr: '' }
      }
      return run(args, t)
    }
    const before = fs.snapshot(`${HOME}/.openclaw`)
    await expect(restoreOpenClawBackup('/a', deps)).rejects.toThrow(/\.openclaw/)
    expect(fs.snapshot(`${HOME}/.openclaw`)).toEqual(before)
    expect(events).toEqual([])
  })

  it('暫存資料庫轉換失敗時清理暫存區，保留原資料及 gateway', async () => {
    const { fs, deps, events } = setup()
    const before = fs.snapshot(HOME)
    deps.convertAgentDatabasesToWal = () => { throw new Error('無法將 agent 資料庫切換為 WAL') }
    await expect(restoreOpenClawBackup('/a', deps)).rejects.toThrow('無法將 agent 資料庫切換為 WAL')
    expect(fs.snapshot(HOME)).toEqual(before)
    expect(events).toEqual([])
  })

  it('短暫的 agent 資料庫故障自行復原，不重啟 gateway 或回滾資料', async () => {
    const { waitForAgentDatabases } = await import('@/lib/backup/restore-gateway-readiness')
    const { fs, deps, events } = setup()
    const convert = vi.fn()
    deps.convertAgentDatabasesToWal = convert
    deps.gateway.waitAgentDatabases = (timeout) => waitForAgentDatabases('http://127.0.0.1:18789', timeout, vi.fn())
    const fetch = vi.fn(async () => Response.json({ ready: true, failing: [] }))
      .mockImplementationOnce(async () => Response.json({ ready: false, coreReady: false,
        failing: ['agent-database:main'],
        agentDatabases: [{ agentId: 'main', code: 'agent-database-inspection-failed' }],
      }, { status: 503 }))
    vi.stubGlobal('fetch', fetch)
    try {
      await expect(restoreOpenClawBackup('/a', deps)).resolves.toMatchObject({ preRestoreDir: PRE })
      expect(fetch).toHaveBeenCalledTimes(2)
      expect(events).toEqual(['stop', 'start', 'wait'])
      expect(convert).toHaveBeenCalledTimes(1)
      expect(fs.snapshot(`${HOME}/.openclaw/openclaw.json`)).toBe('RESTORED-CONFIG')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it.each([{ remaining: [] }, { remaining: ['agent-database:main'] }])('偵測到 agent 資料庫故障時只嘗試復原一次（$remaining）', async ({ remaining }) => {
    const { fs, deps, events } = setup()
    const convert = vi.fn()
    deps.convertAgentDatabasesToWal = convert
    deps.gateway.waitAgentDatabases = vi.fn(async () => remaining)
      .mockResolvedValueOnce(['agent-database:main'])
    const before = fs.snapshot(`${HOME}/.openclaw`)
    const restore = restoreOpenClawBackup('/a', deps)
    if (remaining.length) {
      await expect(restore).rejects.toThrow(/agent-database:main.*rolled back/)
      expect(fs.snapshot(`${HOME}/.openclaw`)).toEqual(before)
    } else {
      await expect(restore).resolves.toMatchObject({ preRestoreDir: PRE })
    }
    expect(events).toEqual(['stop', 'start', 'wait', 'stop', 'start', 'wait', ...(remaining.length ? ['stop', 'start'] : [])])
    expect(convert).toHaveBeenCalledTimes(2)
    expect(convert).toHaveBeenLastCalledWith(`${HOME}/.openclaw`)
  })

  it('unhealthy after restore: rolled back exactly, error says rolled back, gateway last event is start', async () => {
    const { fs, deps, events } = setup({ healthy: false })
    const beforeOpenclaw = fs.snapshot(`${HOME}/.openclaw`)
    const beforeSkills = fs.snapshot(`${HOME}/.agents`)
    await expect(restoreOpenClawBackup('/a.tar.gz', deps)).rejects.toThrow(/rolled back/)
    expect(fs.snapshot(`${HOME}/.openclaw`)).toEqual(beforeOpenclaw)
    expect(fs.snapshot(`${HOME}/.agents`)).toEqual(beforeSkills)
    expect(fs.existsSync(PRE)).toBe(false)
    expect(events[events.length - 1]).toBe('start')
    expect(events).toEqual(['stop', 'start', 'wait', 'stop', 'start'])
    // 失敗的還原內容留作檢視
    const failed = fs.snapshot(`${HOME}/.openclaw.failed-restore-2026-10-06T08-00-00-123Z`) as { [k: string]: Node }
    expect(failed['openclaw.json']).toBe('RESTORED-CONFIG')
  })

  it('waitHealthy throwing counts as unhealthy and rolls back', async () => {
    const { fs, deps } = setup({ healthy: 'throw' })
    const before = fs.snapshot(`${HOME}/.openclaw`)
    await expect(restoreOpenClawBackup('/a', deps)).rejects.toThrow(/rolled back/)
    expect(fs.snapshot(`${HOME}/.openclaw`)).toEqual(before)
  })

  it('failure mid carry-over (step 5) rolls back exactly', async () => {
    const { fs, deps, events } = setup()
    fs.failOn.push({ op: 'rename', match: /pre-restore-.*\/npm -> /, once: true })
    const before = fs.snapshot(`${HOME}/.openclaw`)
    await expect(restoreOpenClawBackup('/a', deps)).rejects.toThrow(/rolled back/)
    expect(fs.snapshot(`${HOME}/.openclaw`)).toEqual(before)
    expect(events).toEqual(['stop', 'stop', 'start'])
  })

  it('failure copying a skill (step 6) rolls back openclaw dir and skills', async () => {
    const { fs, deps } = setup()
    fs.failOn.push({ op: 'cp', match: /skills\/s1 -> /, once: true })
    const b1 = fs.snapshot(`${HOME}/.openclaw`)
    const b2 = fs.snapshot(`${HOME}/.agents`)
    await expect(restoreOpenClawBackup('/a', deps)).rejects.toThrow(/rolled back/)
    expect(fs.snapshot(`${HOME}/.openclaw`)).toEqual(b1)
    expect(fs.snapshot(`${HOME}/.agents`)).toEqual(b2)
  })

  it('failure moving staged into place (step 4b) restores the original', async () => {
    const { fs, deps } = setup()
    fs.failOn.push({ op: 'rename', match: /payload.*\.openclaw -> /, once: true })
    const before = fs.snapshot(`${HOME}/.openclaw`)
    await expect(restoreOpenClawBackup('/a', deps)).rejects.toThrow(/rolled back/)
    expect(fs.snapshot(`${HOME}/.openclaw`)).toEqual(before)
  })

  it('gateway.start failing after swap rolls back too', async () => {
    const { fs, deps } = setup()
    let n = 0
    const origStart = deps.gateway.start
    deps.gateway.start = async () => {
      if (n++ === 0) throw new Error('start failed')
      return origStart()
    }
    const before = fs.snapshot(`${HOME}/.openclaw`)
    await expect(restoreOpenClawBackup('/a', deps)).rejects.toThrow(/rolled back/)
    expect(fs.snapshot(`${HOME}/.openclaw`)).toEqual(before)
  })

  it('rollback itself fails: error names both failures and the pre-restore dir; pre dir never deleted', async () => {
    const { fs, deps } = setup({ healthy: false })
    fs.failOn.push({ op: 'rename', match: /^\/home\/u\/\.openclaw\.pre-restore-.* -> \/home\/u\/\.openclaw$/ , once: true })
    // 該規則會在 undo 4a 時觸發（4a 的正向 rename 是 live -> pre，不符）
    let msg = ''
    try {
      await restoreOpenClawBackup('/a', deps)
    } catch (e) {
      msg = (e as Error).message
    }
    expect(msg).toMatch(/gateway 未回應/)
    expect(msg).toMatch(/Rollback of files FAILED/)
    expect(msg).toMatch(/Manual recovery/)
    expect(msg).toContain(PRE)
    expect(fs.existsSync(PRE)).toBe(true)
    expect(msg).toContain(`ORIGINAL data is at ${PRE}`)
    expect(msg).toContain(`RESTORED copy is at ${FAILED}`)
    // 此情境下 ~/.openclaw 確實不存在，訊息明說「不在那裡」是正確的（不套用只含存在路徑的檢查）
    expect(fs.existsSync(`${HOME}/.openclaw`)).toBe(false)
  })

  it('I2-A: gateway.stop always fails: live untouched, message names no nonexistent path, says restart needed', async () => {
    const { fs, deps } = setup()
    deps.gateway.stop = async () => {
      throw new Error('stop timed out')
    }
    const before = fs.snapshot(`${HOME}/.openclaw`)
    let msg = ''
    await restoreOpenClawBackup('/a', deps).catch((e) => (msg = (e as Error).message))
    expect(fs.snapshot(`${HOME}/.openclaw`)).toEqual(before)
    expect(msg).toMatch(/stop timed out/)
    expect(msg).toMatch(/restart the OpenClaw gateway/)
    expect(msg).toContain(`original data is at ${HOME}/.openclaw`)
    expect(msg).not.toContain('pre-restore')
    expectOnlyExistingPaths(fs, msg)
  })

  it('I2-B: gateway never starts (unhealthy then start fails in rollback): files rolled back, message says original is at ~/.openclaw', async () => {
    const { fs, deps } = setup({ healthy: false })
    deps.gateway.start = async () => {
      throw new Error('unit failed to start')
    }
    const before = fs.snapshot(`${HOME}/.openclaw`)
    let msg = ''
    await restoreOpenClawBackup('/a', deps).catch((e) => (msg = (e as Error).message))
    expect(fs.snapshot(`${HOME}/.openclaw`)).toEqual(before)
    expect(msg).toContain(`original data is at ${HOME}/.openclaw`)
    expect(msg).toMatch(/could not be started/)
    expect(msg).not.toContain('pre-restore')
    expect(msg).not.toMatch(/RESTORED data/)
    expectOnlyExistingPaths(fs, msg)
  })

  describe('回滾時無法確認 gateway 已停止', () => {
    const PARK = `${HOME}/.agents/skills.pre-restore-2026-10-06T08-00-00-123Z`

    /** 第一次 stop 成功（可換檔），之後一律失敗；記下最後一次 stop 失敗當下的磁碟狀態 */
    function stopFailsAfterSwap(ctx: ReturnType<typeof setup>) {
      const state: { atStop: Node | undefined } = { atStop: undefined }
      let n = 0
      ctx.deps.gateway.stop = async () => {
        ctx.events.push('stop')
        if (n++ === 0) return
        state.atStop = ctx.fs.snapshot(HOME)
        throw new Error('stop timed out')
      }
      return state
    }
    const failMessage = (deps: OpenClawBackendDeps) =>
      restoreOpenClawBackup('/a', deps).then(() => '', (e) => (e as Error).message)

    it.each(['health', 'recovery'])('換檔後 %s 失敗：不執行任何 undo 也不啟動，訊息指出資料實際位置', async (kind) => {
      const ctx = setup({ healthy: kind !== 'health' })
      const { fs, deps, events, logs } = ctx
      if (kind === 'recovery') deps.gateway.waitAgentDatabases = async () => ['agent-database:main']
      const state = stopFailsAfterSwap(ctx)
      const msg = await failMessage(deps)

      expect(fs.snapshot(HOME)).toEqual(state.atStop) // 沒有任何 rename／刪除，staging 也保留
      expect(events).toEqual(['stop', 'start', 'wait', 'stop', ...(kind === 'recovery' ? ['stop'] : [])])
      expect(fs.snapshot(PRE)).toMatchObject({ 'openclaw.json': 'LIVE-CONFIG', agents: { main: 'LIVE-AGENT' } })
      expect(fs.snapshot(`${HOME}/.openclaw`)).toMatchObject({ 'openclaw.json': 'RESTORED-CONFIG', npm: { pkg: 'LIVE-NPM' } })
      expect(fs.existsSync(FAILED)).toBe(false)

      expect(msg).toContain('Rollback was NOT attempted because the gateway could not be stopped (stop timed out)')
      expect(msg).toContain('none of your original data was deleted')
      expect(msg).toContain(`ORIGINAL data is at ${PRE}`)
      expect(msg).toContain(`RESTORED copy is at ${HOME}/.openclaw `)
      for (const x of ['extensions', 'npm', 'tmp']) expect(msg).toContain(`${HOME}/.openclaw/${x}`)
      expect(msg).toContain(`Replaced skills still parked in ${PARK}: s1.`)
      expect(msg).toMatch(/stop the OpenClaw gateway manually/)
      expect(msg).toContain(`rename ${PRE} to ${HOME}/.openclaw`)
      expect(msg).not.toMatch(/rolled back|Rollback of files FAILED/)
      expectOnlyExistingPaths(fs, msg)
      expect(logs.some((l) => l.includes('未執行回滾'))).toBe(true)
    })

    it('還原副本尚未就位：訊息指向暫存區，不宣稱 ~/.openclaw 有資料', async () => {
      const ctx = setup()
      const { fs, deps, events } = ctx
      fs.failOn.push({ op: 'rename', match: /payload.*\.openclaw -> /, once: true })
      const state = stopFailsAfterSwap(ctx)
      const msg = await failMessage(deps)
      expect(fs.snapshot(HOME)).toEqual(state.atStop)
      expect(events).toEqual(['stop', 'stop'])
      expect(fs.existsSync(`${HOME}/.openclaw`)).toBe(false)
      expect(msg).toContain(`ORIGINAL data is at ${PRE}`)
      expect(msg).toMatch(/RESTORED copy is at \/home\/u\/\.openclaw-restore-staging-1\/ROOT\//)
      expect(msg).not.toContain('move the current')
      expect(msg).toContain(`rename ${PRE} to ${HOME}/.openclaw`)
    })

    it('複製 skill 時失敗：不列出實際不存在的 skill 副本', async () => {
      const ctx = setup()
      ctx.fs.failOn.push({ op: 'cp', match: /skills\/s1 -> /, once: true })
      stopFailsAfterSwap(ctx)
      const msg = await failMessage(ctx.deps)
      expect(ctx.fs.existsSync(`${HOME}/.agents/skills/s1`)).toBe(false)
      expect(msg).toContain(`Replaced skills still parked in ${PARK}: s1.`)
      expect(msg).not.toContain('Restored skills copied into')
    })

    it('原本沒有 ~/.openclaw：不宣稱有原資料可搬回', async () => {
      const ctx = setup({ healthy: false })
      const { fs, deps } = ctx
      fs.rmSync(`${HOME}/.openclaw`, { recursive: true })
      const state = stopFailsAfterSwap(ctx)
      const msg = await failMessage(deps)
      expect(fs.snapshot(HOME)).toEqual(state.atStop)
      expect(msg).toContain('NOT attempted')
      expect(msg).toMatch(/no original ~\/\.openclaw/)
      expect(msg).not.toMatch(/ORIGINAL data is at|pre-restore-[^ ]* to /)
      expectOnlyExistingPaths(fs, msg)
    })
  })

  it.each(['stop', 'convert', 'start'] as const)('agent 資料庫復原的 %s 拋錯一次：回滾到原資料並啟動 gateway', async (step) => {
    const { fs, deps, events } = setup()
    const before = fs.snapshot(HOME) as { [k: string]: Node }
    deps.gateway.waitAgentDatabases = async () => ['agent-database:main']
    // 第一次呼叫屬於正常還原流程，第二次才是復原
    const failSecond = <T extends unknown[], R>(fn: (...args: T) => R) => {
      let n = 0
      return (...args: T): R => {
        if (++n === 2) throw new Error(`${step} boom`)
        return fn(...args)
      }
    }
    if (step === 'convert') deps.convertAgentDatabasesToWal = failSecond(deps.convertAgentDatabasesToWal)
    else deps.gateway[step] = failSecond(deps.gateway[step])
    await expect(restoreOpenClawBackup('/a', deps)).rejects.toThrow(new RegExp(`${step} boom.*rolled back to previous state`))
    const after = fs.snapshot(HOME) as { [k: string]: Node }
    delete after[FAILED.slice(HOME.length + 1)] // 失敗的還原內容留作檢視
    expect(after).toEqual(before)
    expect(events).toEqual(['stop', 'start', 'wait', ...(step === 'stop' ? [] : ['stop']), 'stop', 'start'])
  })

  it('M1: no live ~/.openclaw: restore works and preRestoreDir is null', async () => {
    const { fs, deps } = setup()
    fs.rmSync(`${HOME}/.openclaw`, { recursive: true })
    const r = await restoreOpenClawBackup('/a', deps)
    expect(r.preRestoreDir).toBeNull()
    expect((fs.snapshot(`${HOME}/.openclaw`) as { [k: string]: Node })['openclaw.json']).toBe('RESTORED-CONFIG')
  })

  it('M1: no live ~/.openclaw and unhealthy: rollback leaves no ~/.openclaw and no pre dir', async () => {
    const { fs, deps } = setup({ healthy: false })
    fs.rmSync(`${HOME}/.openclaw`, { recursive: true })
    await expect(restoreOpenClawBackup('/a', deps)).rejects.toThrow(/rolled back/)
    expect(fs.existsSync(`${HOME}/.openclaw`)).toBe(false)
    expect(fs.existsSync(PRE)).toBe(false)
  })

  it('M2: ~/.agents/skills created by this run is removed on rollback', async () => {
    const { fs, deps } = setup({ healthy: false })
    fs.rmSync(`${HOME}/.agents`, { recursive: true })
    await expect(restoreOpenClawBackup('/a', deps)).rejects.toThrow(/rolled back/)
    expect(fs.existsSync(`${HOME}/.agents/skills`)).toBe(false)
    expect(fs.existsSync(`${HOME}/.agents/skills.pre-restore-2026-10-06T08-00-00-123Z`)).toBe(false)
  })

  it('I1: rollback of parked skills puts them back and removes the park dir', async () => {
    const { fs, deps } = setup({ healthy: false })
    await expect(restoreOpenClawBackup('/a', deps)).rejects.toThrow(/rolled back/)
    expect(fs.snapshot(`${HOME}/.agents/skills/s1`)).toEqual({ f: 'LIVE-SKILL-S1' })
    expect(fs.readdirSync(`${HOME}/.agents`)).toEqual(['skills'])
  })

  it('M4: live entries are listed after gateway.stop', async () => {
    const { fs, deps } = setup()
    const origStop = deps.gateway.stop
    deps.gateway.stop = async () => {
      await origStop()
      fs.put(`${HOME}/.openclaw/late-entry`, { z: 'LATE' }) // gateway 停止前最後一刻建立的項目
    }
    await restoreOpenClawBackup('/a', deps)
    expect((fs.snapshot(`${HOME}/.openclaw`) as { [k: string]: Node })['late-entry']).toEqual({ z: 'LATE' })
  })

  it('M9: ~/.openclaw is a symlink: refuses before touching anything', async () => {
    const { fs, deps, calls, events } = setup()
    fs.rmSync(`${HOME}/.openclaw`, { recursive: true })
    fs.put(`${HOME}/.openclaw`, { __link: '/elsewhere' })
    const before = fs.snapshot(HOME)
    await expect(restoreOpenClawBackup('/a', deps)).rejects.toThrow(/symbolic link/)
    expect(fs.snapshot(HOME)).toEqual(before)
    expect(calls).toEqual([])
    expect(events).toEqual([])
  })

  it('rollback of a staged skill that did not exist live removes the copy', async () => {
    const { fs, deps } = setup({ healthy: false })
    fs.rmSync(`${HOME}/.agents/skills/s1`, { recursive: true })
    await expect(restoreOpenClawBackup('/a', deps)).rejects.toThrow(/rolled back/)
    expect(fs.existsSync(`${HOME}/.agents/skills/s1`)).toBe(false)
    expect(fs.snapshot(`${HOME}/.agents/skills/mine`)).toEqual({ f: 'LIVE-MINE' })
  })

  it('fake fs fidelity: rename onto a non-empty dir throws ENOTEMPTY', () => {
    const fs = new FakeFs()
    fs.put('/a/x', 'f')
    fs.put('/b/y', 'f')
    expect(() => fs.renameSync('/a', '/b')).toThrow(/ENOTEMPTY/)
  })

  it('N1: carry-back undo fails: message locates the carried item where it really is', async () => {
    const { fs, deps } = setup({ healthy: false })
    // 回滾時 npm 的 carry-back（live/npm -> pre/npm）失敗
    fs.failOn.push({ op: 'rename', match: /^\/home\/u\/\.openclaw\/npm -> /, once: true })
    let msg = ''
    await restoreOpenClawBackup('/a', deps).catch((e) => (msg = (e as Error).message))
    // 磁碟事實：npm 在 failed-restore 裡，原資料目錄回到 ~/.openclaw（但缺 npm）
    expect(fs.snapshot(`${FAILED}/npm`)).toEqual({ pkg: 'LIVE-NPM' })
    expect(fs.existsSync(`${HOME}/.openclaw/npm`)).toBe(false)
    expect(msg).toContain(`${FAILED}/npm`)
    expect(msg).not.toMatch(/still inside \/home\/u\/\.openclaw:/)
    expect(fs.snapshot(`${HOME}/.openclaw/agents`)).toEqual({ main: 'LIVE-AGENT' })
    expectOnlyExistingPaths(fs, msg.replace(/injected rename failure on [^)]*/, ''))
  })

  it('N2: no live ~/.openclaw and gateway stop fails: message does not claim ~/.openclaw holds original data', async () => {
    const { fs, deps } = setup()
    fs.rmSync(`${HOME}/.openclaw`, { recursive: true })
    deps.gateway.stop = async () => {
      throw new Error('stop timed out')
    }
    let msg = ''
    await restoreOpenClawBackup('/a', deps).catch((e) => (msg = (e as Error).message))
    expect(msg).not.toMatch(/original data is at/)
    expect(msg).not.toMatch(/intact at/)
    expect(msg).toMatch(/no original/i)
    expect(msg).toMatch(/restart the OpenClaw gateway/)
  })

  it('N3: staging is cleaned when rollback succeeded even though gateway start failed; pre dir kept', async () => {
    const { fs, deps } = setup({ healthy: false })
    deps.gateway.start = async () => {
      throw new Error('unit failed to start')
    }
    await restoreOpenClawBackup('/a', deps).catch(() => {})
    expect(fs.readdirSync(HOME).filter((n) => n.startsWith('.openclaw-restore-staging'))).toEqual([])
  })

  it('N3: staging is kept when file rollback failed', async () => {
    const { fs, deps } = setup({ healthy: false })
    fs.failOn.push({ op: 'rename', match: /^\/home\/u\/\.openclaw\.pre-restore-.* -> \/home\/u\/\.openclaw$/, once: true })
    await restoreOpenClawBackup('/a', deps).catch(() => {})
    expect(fs.readdirSync(HOME).filter((n) => n.startsWith('.openclaw-restore-staging')).length).toBe(1)
    expect(fs.existsSync(PRE)).toBe(true)
  })

  it('only ever runs backup create|verify|restore', async () => {
    const { deps, calls } = setup()
    await createOpenClawBackup('/out', deps)
    await restoreOpenClawBackup('/a', deps).catch(() => {})
    for (const c of calls) {
      expect(c[0]).toBe('backup')
      expect(['create', 'verify', 'restore']).toContain(c[1])
    }
    expect(calls.flat().join(' ')).not.toMatch(/uninstall|reset/)
  })
})
