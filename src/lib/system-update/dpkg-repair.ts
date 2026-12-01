/** dpkg 中斷後的自癒。
 *
 * MCC 重啟（或主機重開、OOM）會把跑到一半的 apt/dpkg 一起殺掉，留下
 * 「dpkg was interrupted, you must manually run 'sudo dpkg --configure -a'」：之後每一次 apt 都會失敗。
 * `dpkg --configure -a` 是冪等的。自動修復只在沒有鎖持有者時執行，失敗會記錄並交由後續 apt 回報。
 *
 * 偵測三個來源（見 checkDpkgHealth）：
 * - `/var/lib/dpkg/updates/` 有沒有待處理的 journal（dpkg 被中斷時留下的；非 root 可讀）。
 * - `sudo -n dpkg --audit`：dpkg 1.22（Ubuntu 24.04）起非 root 跑 `dpkg --audit` 會因為碰不到鎖檔
 *   exit 2、stdout 空，什麼都看不到，所以要 sudo。
 * - sudo 不放行或失敗時退回 `dpkg-query -W`（非 root 可跑）逐一看套件狀態。 */

import { spawn } from 'node:child_process'
import { readdirSync } from 'node:fs'
import { getServerEnv } from '@/lib/server-env'
import { aptLockOption, skipBusyDpkgRepair } from './package-lock'

/** sudo 會清掉環境變數，所以要用 `sudo env KEY=val` 明確帶進去，否則 maintainer script 可能停在互動提問 */
const NONINTERACTIVE_ENV = [
  'DEBIAN_FRONTEND=noninteractive',
  'NEEDRESTART_MODE=a',
  'NEEDRESTART_SUSPEND=1',
  'UCF_FORCE_CONFFOLD=1',
  'APT_LISTCHANGES_FRONTEND=none',
]

/** dpkg 的 conffile 提問發生在 configure 階段、不看 DEBIAN_FRONTEND：沒有這兩個旗標，被管理者改過的設定檔
 *  （例如 sshd_config）會讓 dpkg 停在提問，stdin 關著就失敗、開著就永遠卡住 */
export const DPKG_CONFFILE_FLAGS: readonly string[] = ['--force-confdef', '--force-confold']
/** apt 透過 -o 把同樣的旗標交給 dpkg */
export const APT_CONFFILE_OPTS: readonly string[] = [
  '-o', 'Dpkg::Options::=--force-confdef', '-o', 'Dpkg::Options::=--force-confold',
]

/** dpkg --configure -a 本體（不含 sudo/env） */
export const DPKG_REPAIR_ARGS: readonly string[] = ['dpkg', ...DPKG_CONFFILE_FLAGS, '--configure', '-a']

/** 給直接 spawn 用的 sudo 參數（-n：需要密碼時直接失敗，不會卡住） */
export const DPKG_REPAIR_SUDO_ARGS: readonly string[] = [
  '-n', 'env', ...NONINTERACTIVE_ENV, ...DPKG_REPAIR_ARGS,
]

/** `sudo -n env <非互動> <program> <args>` 的 sudo 參數；program 是 apt/apt-get 時一併補上 -y 與 conffile 選項 */
export function sudoNonInteractiveArgs(programArgs: readonly string[], lockSeconds?: number): string[] {
  const [program, ...args] = programArgs
  const locale = lockSeconds === undefined ? [] : ['LC_ALL=C']
  return ['-n', 'env', ...NONINTERACTIVE_ENV, ...locale, program, ...withAptNonInteractive(program, args, lockSeconds)]
}

export const DPKG_REPAIR_LABEL = '修復上次中斷的套件安裝（dpkg --configure -a）'

const APT_PROGRAMS = new Set(['apt', 'apt-get', 'dpkg', 'aptitude'])
const APT_FRONTENDS = new Set(['apt', 'apt-get', 'aptitude'])

/** 套件管理程式在 args 裡的位置：cmd 本身是 apt 類時回 -1；找不到回 null */
function aptProgramIndex(cmd: string, args: readonly string[]): number | null {
  if (APT_PROGRAMS.has(cmd)) return -1
  if (cmd !== 'sudo') return null
  let i = 0
  while (i < args.length && args[i].startsWith('-')) i++ // sudo 自己的旗標
  if (args[i] === 'env') {
    i++
    while (i < args.length && (args[i].includes('=') || args[i].startsWith('-'))) i++
  }
  return i < args.length && APT_PROGRAMS.has(args[i]) ? i : null
}

/** 這個指令會不會動到 dpkg 資料庫：`apt-get …`、`sudo apt-get …`、`sudo env K=V apt …`、`dpkg -r …` */
export function isAptCommand(cmd: string, args: readonly string[]): boolean {
  return aptProgramIndex(cmd, args) !== null
}

/**
 * 回傳補齊非互動參數後的 args（不改原陣列）：
 * - apt/apt-get/aptitude：程式名後面補 `-y` 與 `-o Dpkg::Options::=--force-confdef/--force-confold`
 * - dpkg 的 --configure / -i / --install：補 `--force-confdef --force-confold`（-r/--remove 不會問 conffile，不動）
 * 已經有的不重複加。
 */
export function withAptNonInteractive(cmd: string, args: readonly string[], lockSeconds?: number): string[] {
  const at = aptProgramIndex(cmd, args)
  if (at === null) return [...args]
  const program = at === -1 ? cmd : args[at]
  const rest = args.slice(at + 1)
  const add: string[] = []
  if (APT_FRONTENDS.has(program)) {
    if (!rest.includes('-y') && !rest.includes('--yes') && !rest.includes('--assume-yes')) add.push('-y')
    if (!rest.some((a) => a.includes('--force-confold'))) add.push(...APT_CONFFILE_OPTS)
    if (lockSeconds !== undefined && program !== 'aptitude') add.push('-o', aptLockOption(lockSeconds))
  } else if (program === 'dpkg') {
    const configures = rest.some((a) => a === '--configure' || a === '-i' || a === '--install')
    if (configures && !rest.includes('--force-confold')) add.push(...DPKG_CONFFILE_FLAGS)
  }
  return [...args.slice(0, at + 1), ...add, ...rest]
}

/** 自己判斷是不是 dpkg --configure -a（中間可夾 --force-* 旗標），避免已經有一步時又重複加一次 */
export function isDpkgRepairCommand(cmd: string, args: readonly string[]): boolean {
  const all = [cmd, ...args]
  const at = all.indexOf('dpkg')
  if (at < 0) return false
  const rest = all.slice(at + 1).filter((a) => !a.startsWith('--force-'))
  return rest[0] === '--configure' && rest[1] === '-a'
}

export interface ExecResult { code: number; stdout: string; stderr: string }
export type ExecFn = (cmd: string, args: readonly string[], timeoutMs: number) => Promise<ExecResult>

const MAX_OUTPUT = 1024 * 1024

/**
 * 跑一個不可互動的指令並收集輸出；絕不丟錯。stdin 一律 'ignore'：execFile 留著一條開著但沒資料的 pipe，
 * 任何提問都會讓子行程永遠卡住（直到逾時被殺，等於自己製造一次 dpkg 中斷）。spawn 失敗（ENOENT）回 127。
 */
export function runNonInteractive(
  cmd: string,
  args: readonly string[],
  timeoutMs?: number,
  log?: (stream: 'stdout' | 'stderr', text: string) => void,
  setPid?: (pid: number | null) => void,
): Promise<ExecResult> {
  return new Promise((resolve) => {
    let stdout = ''
    let stderr = ''
    let settled = false
    const done = (r: ExecResult) => { if (!settled) { settled = true; clearTimeout(timer); resolve(r) } }
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(cmd, [...args], { env: getServerEnv(), stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (e) {
      resolve({ code: 127, stdout: '', stderr: e instanceof Error ? e.message : String(e) })
      return
    }
    setPid?.(child.pid ?? null)
    let timedOut = false
    const timer = timeoutMs === undefined ? undefined : setTimeout(() => {
      timedOut = true
      stderr += `\n[timeout after ${Math.round(timeoutMs / 1000)}s]`
      child.kill('SIGTERM')
    }, timeoutMs)
    // 逾時被殺時以 exit 為準：孫行程可能還握著 stdout，等 close 會一直等下去
    child.on('exit', (code, signal) => {
      setPid?.(null)
      if (timedOut) done({ code: code ?? (signal ? 128 : 1), stdout, stderr })
    })
    child.stdout?.on('data', (d: Buffer) => {
      const text = d.toString()
      if (stdout.length < MAX_OUTPUT) stdout += text
      log?.('stdout', text)
    })
    child.stderr?.on('data', (d: Buffer) => {
      const text = d.toString()
      if (stderr.length < MAX_OUTPUT) stderr += text
      log?.('stderr', text)
    })
    child.on('error', (e) => {
      setPid?.(null)
      log?.('stderr', e.message)
      done({ code: 127, stdout, stderr: stderr || e.message })
    })
    child.on('close', (code, signal) => done({ code: code ?? (signal ? 128 : 1), stdout, stderr }))
  })
}

const defaultExec: ExecFn = runNonInteractive

/** 跑一次 `sudo -n dpkg --configure -a`；絕不丟錯。逾時 30 分鐘（maintainer script 可能很久）。 */
export async function runDpkgRepair(
  exec: ExecFn = defaultExec,
  onSkip: (message: string) => void = () => {},
): Promise<{ ok: boolean; output: string }> {
  if (skipBusyDpkgRepair(onSkip)) return { ok: true, output: '' }
  try {
    const r = await exec('sudo', DPKG_REPAIR_SUDO_ARGS, 30 * 60_000)
    const output = `${r.stdout}${r.stderr ? `\n${r.stderr}` : ''}`.trim()
    return { ok: r.code === 0, output }
  } catch (e) {
    return { ok: false, output: e instanceof Error ? e.message : String(e) }
  }
}

/** `dpkg --audit` 的輸出：空白代表沒有問題；有內容就原樣回傳（裁掉頭尾空白） */
export function parseDpkgAudit(raw: string): string | null {
  const s = raw.trim()
  return s.length > 0 ? s : null
}

/** /var/lib/dpkg/updates/ 裡的 journal 檔名是純數字；dpkg 被中斷時會留下這些檔 */
export function pendingDpkgJournals(names: readonly string[]): string[] {
  return names.filter((n) => /^\d+$/.test(n))
}

/** 正常的套件狀態（dpkg-query ${Status} 的第三欄）；其他（half-configured、unpacked、half-installed、
 *  triggers-awaited、triggers-pending）都代表 configure 沒做完 */
const SETTLED_STATES = new Set(['installed', 'config-files', 'not-installed'])

/**
 * 解析 `dpkg-query -W -f='${Status}\t${Package}\n'`，回傳中斷中的套件（「pkg（want ok half-configured）」）。
 * 只看 eflag 與狀態欄、不看 want 欄：hold／deinstall 等選擇標記不代表中斷（例如 `apt-mark hold` 的
 * `hold ok installed`），用整串字面比對會讓每台 hold 過套件的機器都誤報。eflag 不是 ok（reinstreq）也算中斷。
 */
export function parseDpkgQueryStatus(raw: string): string[] {
  const broken: string[] = []
  for (const line of raw.split('\n')) {
    const [status, pkg] = line.split('\t')
    if (!status || !pkg) continue
    const [, eflag, state] = status.trim().split(/\s+/)
    if (!state) continue
    if (eflag !== 'ok' || !SETTLED_STATES.has(state)) broken.push(`${pkg.trim()}（${status.trim()}）`)
  }
  return broken
}

export interface DpkgHealth {
  /** dpkg 不存在（非 Debian 系）或讀不到：不判斷 */
  supported: boolean
  interrupted: boolean
  /** 給通知內文用 */
  detail: string
}

export interface DpkgCheckDeps {
  exec?: ExecFn
  readUpdatesDir?: () => string[]
}

export async function checkDpkgHealth(deps: DpkgCheckDeps = {}): Promise<DpkgHealth> {
  const exec = deps.exec ?? defaultExec
  const readUpdates = deps.readUpdatesDir ?? (() => readdirSync('/var/lib/dpkg/updates'))

  let journals: string[] = []
  let updatesReadable = false
  try {
    journals = pendingDpkgJournals(readUpdates())
    updatesReadable = true
  } catch { /* 非 Debian 系或沒有權限 */ }

  const safeExec = async (cmd: string, args: readonly string[]): Promise<ExecResult> => {
    try { return await exec(cmd, args, 60_000) } catch (e) {
      return { code: 127, stdout: '', stderr: e instanceof Error ? e.message : String(e) }
    }
  }

  // 1. sudo -n dpkg --audit。有問題時新舊版 exit code 不一，但清單一定在 stdout：exit 0 或 stdout 有內容都算跑成功
  let findings: string | null = null
  let checked = false
  const audit = await safeExec('sudo', ['-n', 'dpkg', '--audit'])
  if (audit.code === 0 || audit.stdout.trim().length > 0) {
    checked = true
    const a = parseDpkgAudit(audit.stdout)
    if (a) findings = `dpkg --audit：\n${a.split('\n').slice(0, 20).join('\n')}`
  } else {
    // 2. sudo 不放行（或 dpkg 拿不到鎖）：退回非 root 也能跑的 dpkg-query
    const q = await safeExec('dpkg-query', ['-W', '-f=${Status}\t${Package}\n'])
    if (q.code === 0) {
      checked = true
      const broken = parseDpkgQueryStatus(q.stdout)
      if (broken.length > 0) {
        findings = `dpkg-query：${broken.length} 個套件沒有設定完成：\n${broken.slice(0, 20).join('\n')}`
      }
    } else if (updatesReadable) {
      // Debian 系（updates/ 讀得到）卻兩種檢查都跑不了：說出來，不靜默當成「沒問題」
      const tail = (t: string) => t.trim().split('\n').slice(-1)[0]?.slice(0, 200) ?? ''
      console.warn(
        `[dpkg] cannot check package states: sudo -n dpkg --audit exit ${audit.code} (${tail(audit.stderr)}); ` +
        `dpkg-query exit ${q.code} (${tail(q.stderr)}); only /var/lib/dpkg/updates/ was checked`,
      )
    }
  }

  if (!updatesReadable && !checked) return { supported: false, interrupted: false, detail: '' }

  const parts: string[] = []
  if (journals.length > 0) parts.push(`/var/lib/dpkg/updates/ 有 ${journals.length} 個未處理的 journal（dpkg 上次被中斷）`)
  if (findings) parts.push(findings)
  return { supported: true, interrupted: parts.length > 0, detail: parts.join('\n\n') }
}
