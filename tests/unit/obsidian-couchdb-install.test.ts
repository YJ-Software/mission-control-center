import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { pbkdf2Sync } from 'node:crypto'
import { tmpdir } from 'node:os'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installCouchDB } from '@/lib/second-brain/obsidian/installer'

const { spawn, execFileSync, config } = vi.hoisted(() => ({
  spawn: vi.fn(),
  execFileSync: vi.fn(),
  config: new Map<string, string>(),
}))

vi.mock('node:timers/promises', () => ({ setTimeout: vi.fn().mockResolvedValue(undefined) }))
vi.mock('child_process', () => ({ spawn, execFileSync }))
vi.mock('@/lib/second-brain/obsidian/config', () => ({
  getObsidianConfig: (key: string) => config.get(key) ?? '',
  setObsidianConfig: (key: string, value: string) => config.set(key, value),
}))
vi.mock('@/lib/system-update/check', () => ({ invalidateAptCheck: vi.fn() }))

const password = 'fixture-only-couchdb-password'
type Command = { args: string[]; input: string }
let calls: Command[]
let exitFor: (args: string[]) => { code: number; stderr: string[] } | undefined
let fetchMock: ReturnType<typeof vi.fn>
let dataDir: string
let dockerEnv: { path: string; mode: number; passwordMatches: boolean } | undefined

async function install(method: 'apt' | 'docker') {
  const read = new Response(installCouchDB(method)).text()
  await vi.runAllTimersAsync()
  return (await read).split('\n')
    .filter(line => line.startsWith('data: '))
    .map(line => JSON.parse(line.slice(6)) as { type: string; data: string })
}

beforeEach(() => {
  vi.useFakeTimers()
  config.clear()
  dataDir = mkdtempSync(join(tmpdir(), 'mcc-couchdb-test-'))
  config.set('couchdb_data_dir', join(dataDir, 'data'))
  config.set('couchdb_url', 'http://localhost:5984')
  config.set('couchdb_user', 'admin')
  config.set('couchdb_password', password)
  config.set('couchdb_database', 'obsidian_livesync')
  config.set('couchdb_installed', 'false')
  config.set('couchdb_install_method', 'docker')
  calls = []
  dockerEnv = undefined
  exitFor = () => undefined
  execFileSync.mockReset().mockImplementation((cmd: string) => {
    if (cmd === 'dpkg-query') throw new Error('package missing')
    if (cmd === 'systemctl') return 'active\n'
    if (cmd === 'sudo') return 'true\n'
  })
  spawn.mockReset().mockImplementation((cmd: string, args: string[]) => {
    const call = { args: [cmd, ...args], input: '' }
    calls.push(call)
    const envFileIndex = args.indexOf('--env-file')
    if (envFileIndex !== -1) {
      const path = args[envFileIndex + 1]
      dockerEnv = {
        path,
        mode: statSync(path).mode & 0o777,
        passwordMatches: readFileSync(path, 'utf8').includes(`COUCHDB_PASSWORD=${password}\n`),
      }
    }
    const child = Object.assign(new EventEmitter(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
      stdin: new PassThrough(),
    })
    child.stdin.on('data', (chunk: Buffer) => { call.input += chunk.toString() })
    queueMicrotask(() => {
      const failure = exitFor(call.args)
      for (const line of failure?.stderr ?? []) child.stderr.write(line)
      child.stdout.end()
      child.stderr.end()
      child.emit('close', failure?.code ?? 0)
    })
    return child
  })
  fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 200 }))
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  rmSync(dataDir, { recursive: true, force: true })
})

describe('CouchDB install', () => {
  it('preseeds standalone APT using stdin, with a verifier of the existing password', async () => {
    const events = await install('apt')
    const seed = calls.find(call => call.args.includes('debconf-set-selections'))
    expect(seed?.input).toContain('couchdb couchdb/mode select standalone\n')
    expect(seed?.input).toContain('couchdb couchdb/bindaddress string 0.0.0.0\n')
    expect(seed?.input).toMatch(/couchdb couchdb\/cookie string [a-f0-9]{32,}\n/)
    const match = seed?.input.match(/couchdb couchdb\/adminpass password (-pbkdf2:sha256-([a-f0-9]+),([a-f0-9]+),(\d+))\n/)
    expect(Boolean(match)).toBe(true)
    const [, verifier, hash, salt, iterations] = match!
    expect(pbkdf2Sync(password, salt, Number(iterations), 32, 'sha256').toString('hex') === hash).toBe(true)
    expect(seed?.input.includes(`couchdb couchdb/adminpass_again password ${verifier}\n`)).toBe(true)
    const apt = calls.find(call => call.args.includes('apt-get') && call.args.includes('install'))
    expect(calls.indexOf(seed!)).toBeLessThan(calls.indexOf(apt!))
    expect(apt?.args).toContain('DEBIAN_FRONTEND=noninteractive')
    expect(JSON.stringify(calls.map(call => call.args)).includes(password)).toBe(false)
    expect(JSON.stringify(execFileSync.mock.calls).includes(password)).toBe(false)
    expect(JSON.stringify(events).includes(password)).toBe(false)
    expect(events.at(-1)?.type).toBe('done')
    expect(config.get('couchdb_installed')).toBe('true')
    expect(config.get('couchdb_install_method')).toBe('apt')
  })

  it('fails on a nonzero APT exit and reports redacted stderr', async () => {
    exitFor = args => args.includes('apt-get') && args.includes('install')
      ? { code: 100, stderr: ['dpkg: postinst failed with status 30 ' + password.slice(0, 8), password.slice(8) + '\n'] }
      : undefined
    const events = await install('apt')
    expect(events.at(-1)).toMatchObject({ type: 'error', data: expect.stringContaining('postinst failed with status 30 [redacted]') })
    expect(JSON.stringify(events).includes(password.slice(8))).toBe(false)
    expect(events.some(event => event.type === 'done')).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(config.get('couchdb_installed')).toBe('false')
  })

  it.each(['apt', 'docker'] as const)('fails when %s readiness is exhausted', async method => {
    fetchMock.mockResolvedValue(new Response(null, { status: 401 }))
    const events = await install(method)
    expect(fetchMock).toHaveBeenCalledTimes(30)
    expect(events.at(-1)).toMatchObject({ type: 'error', data: expect.stringContaining('HTTP 401') })
    expect(events.some(event => event.type === 'done')).toBe(false)
    expect(config.get('couchdb_installed')).toBe('false')
  })

  it('reseeds before configuring a previously half-configured package', async () => {
    execFileSync.mockImplementation((cmd: string) => cmd === 'dpkg-query' ? 'install ok half-configured' : 'active\n')
    const events = await install('apt')
    const seedIndex = calls.findIndex(call => call.args.includes('debconf-set-selections'))
    const recoveryIndex = calls.findIndex(call => call.args.includes('dpkg') && call.args.includes('--configure') && call.args.at(-1) === 'couchdb')
    expect(seedIndex).toBeGreaterThanOrEqual(0)
    expect(recoveryIndex).toBeGreaterThan(seedIndex)
    expect(calls[recoveryIndex]?.args).toContain('DEBIAN_FRONTEND=noninteractive')
    expect(events.at(-1)?.type).toBe('done')
    expect(config.get('couchdb_installed')).toBe('true')
  })

  it('stops when dpkg cannot recover the half-configured package', async () => {
    execFileSync.mockImplementation(() => 'install ok half-configured')
    exitFor = args => args.includes('dpkg') && args.includes('--configure')
      ? { code: 1, stderr: ['dpkg: dependency problems prevent configuration of couchdb\n'] }
      : undefined
    const events = await install('apt')
    expect(events.at(-1)).toMatchObject({ type: 'error', data: expect.stringContaining('dependency problems') })
    expect(calls.some(call => call.args.includes('systemctl'))).toBe(false)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(config.get('couchdb_installed')).toBe('false')
    expect(config.get('couchdb_install_method')).toBe('docker')
  })

  it('fails when /_up answers but the native service is inactive', async () => {
    execFileSync.mockImplementation((cmd: string) => {
      if (cmd === 'dpkg-query') throw new Error('package missing')
      return 'inactive'
    })
    const events = await install('apt')
    expect(events.at(-1)).toMatchObject({
      type: 'error', data: expect.stringContaining('couchdb.service is inactive'),
    })
    expect(config.get('couchdb_installed')).toBe('false')
  })

  it('fails when the Docker start command fails', async () => {
    exitFor = args => args.includes('docker') && args.includes('run')
      ? { code: 125, stderr: ['port is already in use\n'] }
      : undefined
    const events = await install('docker')
    expect(events.at(-1)).toMatchObject({ type: 'error', data: expect.stringContaining('port is already in use') })
    expect(fetchMock).not.toHaveBeenCalled()
    expect(config.get('couchdb_installed')).toBe('false')
    expect(JSON.stringify(calls.map(call => call.args)).includes(password)).toBe(false)
    expect(dockerEnv).toMatchObject({ mode: 0o600, passwordMatches: true })
    expect(existsSync(dockerEnv!.path)).toBe(false)
  })
})
