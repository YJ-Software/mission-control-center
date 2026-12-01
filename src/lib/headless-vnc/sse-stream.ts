// src/lib/headless-vnc/sse-stream.ts
import { spawn } from 'child_process'
import { createInterface } from 'node:readline'
import { registerLongRun, unregisterLongRun, updateLongRun } from '@/lib/long-running'
import { DPKG_REPAIR_ARGS, DPKG_REPAIR_LABEL, isAptCommand, isDpkgRepairCommand, withAptNonInteractive } from '@/lib/system-update/dpkg-repair'
import { invalidateAptCheck } from '@/lib/system-update/check'
import { skipBusyDpkgRepair, withAptTimeoutConfig, withPackageLock } from '@/lib/system-update/package-lock'

export interface InstallEvent {
  type: 'log' | 'progress' | 'done' | 'error'
  data: string
}

export function sseEncode(event: InstallEvent): string {
  return `data: ${JSON.stringify(event)}\n\n`
}

export interface SSECommand {
  label: string
  cmd: string
  args: string[]
  optional?: boolean
  env?: Record<string, string>
  input?: string
  /** A vendor script that invokes package tools internally. */
  aptScript?: boolean
}

/**
 * 上次 apt 被中斷（MCC 重啟、主機重開）會留下 dpkg interrupted，之後每次 apt 都失敗。
 * 在第一個會動 dpkg 的步驟前插入一次 `dpkg --configure -a`（optional：失敗只記 log、不阻擋）。
 */
export function withAptSelfHeal(commands: SSECommand[]): SSECommand[] {
  if (commands.some((c) => isDpkgRepairCommand(c.cmd, c.args))) return commands
  const at = commands.findIndex(c => c.aptScript || isAptCommand(c.cmd, c.args))
  if (at < 0) return commands
  const repair: SSECommand = { label: DPKG_REPAIR_LABEL, cmd: 'sudo', args: ['-n', ...DPKG_REPAIR_ARGS], optional: true }
  return [...commands.slice(0, at), repair, ...commands.slice(at)]
}

// Env vars sudo strips by default — must be forwarded explicitly via
// `sudo env KEY=val` so apt + needrestart stay non-interactive.
const NON_INTERACTIVE_ENV_PAIRS = [
  'DEBIAN_FRONTEND=noninteractive',
  'NEEDRESTART_MODE=a',
  'NEEDRESTART_SUSPEND=1',
  'UCF_FORCE_CONFFOLD=1',
  'APT_LISTCHANGES_FRONTEND=none',
]

/**
 * 實際 spawn 的參數：apt/dpkg 補上 -y 與 conffile 旗標；sudo 時把非互動環境變數用 `env` 帶過去。
 * sudo 自己的旗標（例如 -n）要留在 env 之前，否則會被當成 env 的參數。
 */
export function buildSpawnArgs(cmd: string, rawArgs: readonly string[], lockSeconds?: number): string[] {
  const args = withAptNonInteractive(cmd, rawArgs, lockSeconds)
  if (cmd !== 'sudo') return args
  let i = 0
  while (i < args.length && args[i].startsWith('-')) i++
  const locale = lockSeconds === undefined ? [] : ['LC_ALL=C']
  return [...args.slice(0, i), 'env', ...NON_INTERACTIVE_ENV_PAIRS, ...locale, ...args.slice(i)]
}

export function createSSEStream(
  inputCommands: SSECommand[],
  opts?: {
    onBefore?: (enqueue: (event: InstallEvent) => void) => Promise<void> | void
    onAfter?: (enqueue: (event: InstallEvent) => void) => Promise<void> | void
    onFinally?: () => void
    redact?: (data: string) => string
    // Callers with package-specific recovery must seed answers before dpkg runs.
    skipAptSelfHeal?: boolean
    /** 登記為長時間作業時的名稱（重啟被 409 時顯示給操作者）；未給就用第一步的 label */
    name?: string
  },
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder()
  const runName = opts?.name ?? inputCommands[0]?.label ?? 'setup'

  return new ReadableStream({
    async start(controller) {
      const enqueue = (event: InstallEvent) => {
        const data = opts?.redact ? opts.redact(event.data) : event.data
        try { controller.enqueue(encoder.encode(sseEncode({ ...event, data }))) } catch {}
      }

      // 整段串流（含 onBefore/onAfter）都登記為長時間作業：MCC 自己的重啟路徑看到就 409。
      // 不只登記單一 spawn，因為兩步之間被重啟一樣會讓安裝停在一半。
      // MCC 即將重啟時登記會丟 RestartPendingError，在 catch 裡變成串流的 error 事件
      let longRunId: number | null = null
      let ranApt = false
      try {
        longRunId = registerLongRun(runName)
        const runId = longRunId
        if (opts?.onBefore) await opts.onBefore(enqueue)
        const commands = opts?.skipAptSelfHeal ? inputCommands : withAptSelfHeal(inputCommands)

        for (let i = 0; i < commands.length; i++) {
          const { label, cmd, args: rawArgs, optional, env, input, aptScript } = commands[i]
          enqueue({ type: 'progress', data: `[${i + 1}/${commands.length}] ${label}` })
          updateLongRun(runId, { step: label })

          const usesPackageTools = aptScript || isAptCommand(cmd, rawArgs)
          ranApt ||= Boolean(usesPackageTools)
          const reportWait = (data: string) => enqueue({ type: 'progress', data })
          const autoRepair = optional && isDpkgRepairCommand(cmd, rawArgs)
          if (autoRepair && skipBusyDpkgRepair(data => enqueue({ type: 'log', data }))) continue

          const run = (lockSeconds?: number, aptConfig?: string) =>
            new Promise<{ code: number; stderr: string; status: string }>((resolve, reject) => {
              const proc = spawn(cmd, buildSpawnArgs(cmd, rawArgs, lockSeconds), {
                stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
                env: {
                  ...process.env,
                  DEBIAN_FRONTEND: 'noninteractive',
                  NEEDRESTART_MODE: 'a',
                  NEEDRESTART_SUSPEND: '1',
                  UCF_FORCE_CONFFOLD: '1',
                  APT_LISTCHANGES_FRONTEND: 'none',
                  ...env,
                  ...(lockSeconds !== undefined ? { LC_ALL: 'C' } : {}),
                  ...(aptConfig ? { APT_CONFIG: aptConfig } : {}),
                },
              })
              updateLongRun(runId, { pid: proc.pid ?? null })
              // exit 時就清掉 PID（close 可能因孫行程握著 stdout 延後很久）：PID 只在子行程活著時存在，
              // 死 PID 清理才不會把仍在進行的串流整筆註銷；登記項本身留到串流結束才註銷
              proc.on('exit', () => updateLongRun(runId, { pid: null }))
              const stderr: string[] = []
              if (proc.stdout) {
                createInterface({ input: proc.stdout, crlfDelay: Infinity }).on('line', (line) => {
                  if (line) enqueue({ type: 'log', data: line })
                })
              }
              if (proc.stderr) {
                createInterface({ input: proc.stderr, crlfDelay: Infinity }).on('line', (line) => {
                  if (!line.trim()) return
                  const safeLine = opts?.redact ? opts.redact(line) : line
                  stderr.push(safeLine.slice(-500))
                  if (stderr.length > 5) stderr.shift()
                  enqueue({ type: 'log', data: `[stderr] ${safeLine}` })
                })
              }
              proc.on('close', (code, signal) => {
                updateLongRun(runId, { pid: null })
                const status = signal ? `signal ${signal}` : `exit code ${code}`
                resolve({ code: code ?? 1, stderr: stderr.join('\n'), status })
              })
              proc.on('error', reject)
              if (input !== undefined) {
                proc.stdin?.on('error', (err: NodeJS.ErrnoException) => {
                  // On early exit the command's stderr is more useful than EPIPE.
                  if (err.code !== 'EPIPE') reject(err)
                })
                proc.stdin?.end(input)
              }
            })

          try {
            // Vendor scripts retry internally. Cap each nested APT wait.
            const result = aptScript
              ? await withPackageLock(seconds => withAptTimeoutConfig(Math.min(seconds, 60), config => run(seconds, config)), reportWait, false)
              : usesPackageTools && !autoRepair
                ? await withPackageLock(run, reportWait)
                : await run()
            if (result.code !== 0) {
              const reason = result.stderr ? `\n${result.stderr}` : ''
              throw new Error(`${label} failed with ${result.status}${reason}`)
            }
          } catch (err) {
            if (optional) {
              enqueue({ type: 'log', data: `↑ Optional step failed: ${err instanceof Error ? err.message : String(err)}` })
            } else {
              throw err
            }
          }
        }

        if (opts?.onAfter) await opts.onAfter(enqueue)

        enqueue({ type: 'done', data: 'Installation complete' })
        // Give the browser time to read the done event before closing
        await new Promise(r => setTimeout(r, 500))
      } catch (err) {
        enqueue({ type: 'error', data: err instanceof Error ? err.message : String(err) })
        await new Promise(r => setTimeout(r, 500))
      } finally {
        if (ranApt) invalidateAptCheck()
        if (longRunId !== null) unregisterLongRun(longRunId)
        try { opts?.onFinally?.() } finally {
          try { controller.close() } catch {}
        }
      }
    },
  })
}
