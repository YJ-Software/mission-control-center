import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const LOCK_FILES = [
  '/var/lib/dpkg/lock-frontend',
  '/var/lib/dpkg/lock',
  '/var/lib/apt/lists/lock',
  '/var/cache/apt/archives/lock',
]

const DEFAULT_TIMEOUT_SECONDS = 900
type Report = (message: string) => void

function timeoutSeconds(): number {
  const seconds = Number(process.env.MCC_APT_LOCK_TIMEOUT_SECONDS)
  return Number.isInteger(seconds) && seconds >= 1 && seconds <= 3600 ? seconds : DEFAULT_TIMEOUT_SECONDS
}

export function aptLockOption(seconds: number): string {
  return `DPkg::Lock::Timeout=${seconds}`
}

function linuxDeviceId(dev: bigint): string {
  // Linux dev_t encoding (major/minor) as printed in /proc/locks.
  const majorMask = BigInt(0xfff)
  const minorMask = BigInt(0xff)
  const major = ((dev >> BigInt(8)) & majorMask) | ((dev >> BigInt(32)) & ~majorMask)
  const minor = (dev & minorMask) | ((dev >> BigInt(12)) & ~minorMask)
  return `${major.toString(16)}:${minor.toString(16)}`
}

function findPackageLock(): { path: string; pid: string; command: string } | undefined {
  if (process.platform !== 'linux') return
  try {
    const locks = readFileSync('/proc/locks', 'utf8').split('\n')
    for (const path of LOCK_FILES) {
      const stat = statSync(path, { bigint: true, throwIfNoEntry: false })
      if (!stat) continue
      const id = `${linuxDeviceId(stat.dev)}:${stat.ino}`
      for (const line of locks) {
        // Ignore FLOCK (independent from fcntl) and blocked waiters (->).
        const entry = line.match(/^\s*\d+:\s+(?:POSIX|OFDLCK)\s+ADVISORY\s+(?:WRITE|READ)\s+(-?\d+)\s+([\da-f]+):([\da-f]+):(\d+)/i)
        if (!entry) continue
        const [, pid, major, minor, inode] = entry
        const lockId = `${parseInt(major, 16).toString(16)}:${parseInt(minor, 16).toString(16)}:${inode}`
        if (lockId !== id) continue
        let command = ''
        try {
          const comm = readFileSync(`/proc/${pid}/comm`, 'utf8').trim()
          if (/^[\w.-]+$/.test(comm)) command = comm === 'unattended-upgr' ? 'unattended-upgrades' : comm
        } catch { /* The holder can exit before its name is read. */ }
        return { path, pid, command }
      }
    }
  } catch { /* On hosts with restricted /proc, APT still arbitrates its own locks. */ }
}

function describeHolder(lock: NonNullable<ReturnType<typeof findPackageLock>>): string {
  const pid = lock.pid === '-1' ? '' : `PID ${lock.pid}`
  const holder = [lock.command, pid].filter(Boolean).join('，')
  return holder ? `${holder} 持有 ${lock.path}` : lock.path
}

export function skipBusyDpkgRepair(report: Report): boolean {
  const lock = findPackageLock()
  if (!lock) return false
  report(`套件管理員正在使用中，略過自動 dpkg 修復（${describeHolder(lock)}）`)
  return true
}

function lockFailure(stderr: string): string | undefined {
  // APT may fail immediately for the list/cache locks, and dpkg has no timeout
  // flag. Retry only a confirmed lock collision, never a permission/IO error.
  const line = stderr.split(/[\r\n]+/).find(line =>
    /Could not get lock \/var\/(?:lib\/(?:dpkg|apt\/lists)|cache\/apt\/archives)\/lock(?:-frontend)?\b.*?(?:It is held by process|Resource temporarily unavailable|\(11:)/i.test(line)
    || /dpkg .*lock (?:was|is) locked by/i.test(line),
  )
  return line?.trim()
}

/** Wait before spawning, and pass the remaining budget to APT for lock races. */
export async function withPackageLock<T extends { code: number; stderr: string }>(
  run: (remainingSeconds: number) => Promise<T>,
  report: Report,
  retry = true,
): Promise<T> {
  const timeout = timeoutSeconds()
  const deadline = performance.now() + timeout * 1000
  let nextReport = 0
  let holder = ''
  let collision: string | undefined
  let wasLocked = false
  const timedOut = () => new Error(`等待套件管理員釋放鎖達 ${timeout} 秒，已逾時（${holder}）。請等套件更新完成後再試。`)

  for (;;) {
    const lock = findPackageLock()
    const now = performance.now()
    const remaining = deadline - now
    if (lock || collision) {
      wasLocked ||= Boolean(lock)
      holder = lock ? describeHolder(lock) : collision ?? holder
      if (remaining <= 0) throw timedOut()
      if (now >= nextReport) {
        const busy = lock?.command === 'unattended-upgrades' ? '系統正在自動更新' : '套件管理員正在使用中'
        report(`${busy}（${holder}），等待套件管理員釋放鎖…`)
        nextReport = now + 30_000
      }
      await new Promise(resolve => setTimeout(resolve, Math.min(1000, remaining)))
      collision = undefined
      continue
    }

    if (wasLocked) {
      report('套件管理員已釋放鎖，繼續執行…')
      wasLocked = false
    }
    const result = await run(Math.max(0, Math.ceil(remaining / 1000)))
    if (result.code === 0) return result
    collision = lockFailure(result.stderr)
    if (!collision) return result
    holder = collision
    if (performance.now() >= deadline) throw timedOut()
    if (!retry) return result // A third-party script may already have made changes.
  }
}

/** Give a vendor script's nested apt-get invocations their own process-local config. */
export async function withAptTimeoutConfig<T>(seconds: number, run: (config: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), 'mcc-apt-'))
  const config = join(dir, 'apt.conf')
  // Vendor scripts can have their own retry loops. Bound each nested APT wait.
  const nestedTimeout = Math.min(seconds, 60)
  try {
    writeFileSync(config, `DPkg::Lock::Timeout "${nestedTimeout}";\n`, { mode: 0o600 })
    return await run(config)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
