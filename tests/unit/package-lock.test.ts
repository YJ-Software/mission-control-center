import { EventEmitter } from 'node:events'
import { existsSync, readFileSync } from 'node:fs'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createSSEStream } from '@/lib/headless-vnc/sse-stream'
import { listLongRuns } from '@/lib/long-running'
import { buildDpkgRepairPhase, buildSystemUpdatePhases } from '@/lib/system-update/apt'
import { installOllamaVendor } from '@/lib/system-update/ollama-install'

const { fakeSpawn, spawn, locks } = vi.hoisted(() => {
  const spawn = vi.fn()
  // Keep the inherited spawn environment out of mock failure output.
  const fakeSpawn = (cmd: string, args: string[]) => spawn(cmd, args)
  return { fakeSpawn, spawn, locks: { text: '' } }
})
vi.mock('child_process', () => ({ spawn: fakeSpawn }))
vi.mock('node:child_process', () => ({ spawn: fakeSpawn }))
vi.mock('node:fs', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs')>()
  return {
    ...fs,
    statSync: (path: string, options: Parameters<typeof fs.statSync>[1]) =>
      path === '/var/lib/dpkg/lock-frontend' ? { dev: BigInt(0xfd02), ino: BigInt(270729) }
        : /^\/var\/(?:lib\/(?:apt|dpkg)|cache\/apt)\//.test(path) ? undefined
          : fs.statSync(path, options),
    readFileSync: (path: string, options: Parameters<typeof fs.readFileSync>[1]) => {
      if (path === '/proc/locks') return locks.text
      if (path === '/proc/4321/comm') return 'unattended-upgr\n'
      return fs.readFileSync(path, options)
    },
  }
})

const install = [{ label: 'Install test package', cmd: 'sudo', args: ['apt-get', 'install', 'test-package'] }]
const held = '1: POSIX ADVISORY WRITE 4321 fd:02:270729 0 EOF\n'

async function readEvents(stream: ReadableStream<Uint8Array>) {
  const decoder = new TextDecoder()
  const events: Array<{ type: string; data: string }> = []
  const reader = stream.getReader()
  for (;;) {
    const { value, done } = await reader.read()
    if (done) return events
    events.push(JSON.parse(decoder.decode(value).slice(6)))
  }
}

function fakeChild(code: number, stderr = '') {
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() })
  queueMicrotask(() => {
    child.stdout.end()
    child.stderr.end(stderr)
    child.emit('exit', code)
    child.emit('close', code, null)
  })
  return child
}

const context = { setPid: vi.fn(), setExpectedVersion: vi.fn(), setExtra: vi.fn() }

describe('installer package lock', () => {
  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    vi.stubEnv('MCC_APT_LOCK_TIMEOUT_SECONDS', '3')
    locks.text = held
    spawn.mockReset().mockImplementation(() => fakeChild(0))
    expect((await import('child_process')).spawn).toBe(fakeSpawn)
    expect((await import('node:child_process')).spawn).toBe(fakeSpawn)
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllEnvs()
  })

  it('names the holder, skips automatic repair while locked and keeps the restart interlock', async () => {
    const output = readEvents(createSSEStream(install))
    await vi.advanceTimersByTimeAsync(100)
    expect(spawn.mock.calls.length).toBe(0)
    expect(listLongRuns()).toHaveLength(1)
    locks.text = ''
    await vi.advanceTimersByTimeAsync(2000)
    const events = await output
    expect(events.some(event => event.type === 'progress' && /unattended-upgrades.*等待/.test(event.data))).toBe(true)
    expect(events.some(event => event.type === 'log' && event.data.includes('略過'))).toBe(true)
    expect(spawn).toHaveBeenCalledTimes(1)
    expect(spawn.mock.calls[0][1]).toEqual(expect.arrayContaining(['apt-get', 'DPkg::Lock::Timeout=2']))
    expect(events.at(-1)?.type).toBe('done')
    expect(listLongRuns()).toHaveLength(0)
  })

  it('reports a lock timeout as a terminal error without starting apt or CouchDB self-heal', async () => {
    const output = readEvents(createSSEStream(install, { skipAptSelfHeal: true }))
    await vi.advanceTimersByTimeAsync(4000)
    const events = await output
    expect(events.some(event => event.type === 'progress' && event.data.includes('unattended-upgrades'))).toBe(true)
    expect(events.at(-1)).toMatchObject({ type: 'error', data: expect.stringMatching(/3 秒.*逾時.*unattended-upgrades/) })
    expect(events.some(event => event.data.includes('dpkg --configure -a'))).toBe(false)
    expect(spawn.mock.calls.length).toBe(0)
    expect(listLongRuns()).toHaveLength(0)
  })

  it('retries a list lock race and preserves noninteractive apt-get update', async () => {
    locks.text = ''
    spawn.mockImplementationOnce(() => fakeChild(100, 'E: Could not get lock /var/lib/apt/lists/lock. It is held by process 4321 (apt-get)\n'))
    const log = vi.fn()
    const update = buildSystemUpdatePhases()[1]
    const result = update.inline!(log, context)
    await vi.advanceTimersByTimeAsync(2000)
    expect(await result).toBe(0)
    expect(spawn.mock.calls.length).toBe(2)
    expect(spawn.mock.calls[1][1]).toEqual([
      '-n', 'env', 'DEBIAN_FRONTEND=noninteractive', 'NEEDRESTART_MODE=a', 'NEEDRESTART_SUSPEND=1',
      'UCF_FORCE_CONFFOLD=1', 'APT_LISTCHANGES_FRONTEND=none', 'LC_ALL=C', 'apt-get', '-y',
      '-o', 'Dpkg::Options::=--force-confdef', '-o', 'Dpkg::Options::=--force-confold',
      '-o', 'DPkg::Lock::Timeout=2', 'update',
    ])
    expect(log).toHaveBeenCalledWith('system', expect.stringMatching(/apt-get.*等待/))
  })

  it('skips system update self-heal but waits for an explicit repair and returns its exit code', async () => {
    const [automatic] = buildSystemUpdatePhases()
    const log = vi.fn()
    expect(await automatic.inline!(log, context)).toBe(0)
    expect(spawn.mock.calls.length).toBe(0)
    expect(log).toHaveBeenCalledWith('system', expect.stringContaining('略過'))
    spawn.mockImplementationOnce(() => fakeChild(2, 'dpkg: configuration failed'))
    const manual = buildDpkgRepairPhase().inline!(log, context)
    await vi.advanceTimersByTimeAsync(100)
    expect(spawn.mock.calls.length).toBe(0)
    locks.text = ''
    await vi.advanceTimersByTimeAsync(1000)
    expect(await manual).toBe(2)
    expect(spawn.mock.calls[0][1]).toEqual(expect.arrayContaining(['dpkg', '--configure', '-a']))
  })


  it('waits before starting the Ollama vendor script and cleans up its APT configuration', async () => {
    const report = vi.fn()
    let aptConfig = ''
    let configContents = ''
    spawn.mockImplementationOnce((_cmd, args: string[]) => {
      aptConfig = args.at(-1) ?? ''
      configContents = readFileSync(aptConfig, 'utf8')
      return fakeChild(0)
    })
    const result = installOllamaVendor(240_000, report)
    await vi.advanceTimersByTimeAsync(100)
    expect(spawn.mock.calls.length).toBe(0)
    expect(report).toHaveBeenCalledWith(expect.stringContaining('unattended-upgrades'))
    locks.text = ''
    await vi.advanceTimersByTimeAsync(1000)
    await result
    expect(spawn.mock.calls.length).toBe(1)
    expect(configContents).toBe('DPkg::Lock::Timeout "2";\n')
    expect(existsSync(aptConfig)).toBe(false)
  })

})
