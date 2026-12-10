import { ChildProcess, spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildSshArgs } from '../../scripts/e2e/twnoc/lib/ssh.mjs'
import { onHermes, selectProbePython } from '../e2e/hermes/target'

vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  spawn: vi.fn(),
}))

const credentials = { user: 'root', host: 'hermes.example.test', keyPath: '/unused/test-key' }

describe('buildSshArgs', () => {
  it('includes BatchMode and IdentityFile', () => {
    const args = buildSshArgs({
      user: 'root',
      host: '203.0.113.5',
      keyPath: '/tmp/key',
      command: 'whoami',
    })
    expect(args).toContain('-i')
    expect(args).toContain('/tmp/key')
    expect(args).toContain('-o')
    expect(args).toContain('BatchMode=yes')
    expect(args).not.toContain('-p')
    expect(args[args.length - 2]).toBe('root@203.0.113.5')
    expect(args[args.length - 1]).toBe('whoami')
  })

  it('expands ~ in keyPath', () => {
    const args = buildSshArgs({
      user: 'root',
      host: 'h',
      keyPath: '~/.ssh/id_ed25519',
      command: ':',
    })
    const idx = args.indexOf('-i')
    expect(args[idx + 1]).toBe(`${process.env.HOME}/.ssh/id_ed25519`)
  })

  it('adds only the SSH port option when configured', () => {
    const input = { ...credentials, command: 'whoami' }
    const defaults = buildSshArgs(input)
    const args = buildSshArgs({ ...input, port: '18300' })
    const portIndex = args.indexOf('-p')
    expect(args.splice(portIndex, 2)).toEqual(['-p', '18300'])
    expect(args).toEqual(defaults)
  })

  it.each(['', '0', '65536', '1.5', '-22', '22x'])('rejects invalid SSH port %j', port => {
    expect(() => buildSshArgs({ ...credentials, port })).toThrow('E2E_SSH_PORT must be a TCP port')
  })

  it('requires the pinned host key when a known-hosts file is configured', () => {
    const args = buildSshArgs({ ...credentials, knownHostsPath: '/tmp/pinned-known-hosts' })
    expect(args).toContain('StrictHostKeyChecking=yes')
    expect(args).toContain('UserKnownHostsFile=/tmp/pinned-known-hosts')
    expect(args).toContain('GlobalKnownHostsFile=/dev/null')
    expect(args).not.toContain('StrictHostKeyChecking=no')
    expect(args).not.toContain('UserKnownHostsFile=/dev/null')
  })
})

describe('Hermes probe Python selection', () => {
  it('takes the first interpreter that can run the import check', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mcc-hermes-python-'))
    try {
      const legacy = join(dir, 'legacy-python')
      const pm = join(dir, 'PM python')
      const system = join(dir, 'system-python')
      const check = () => spawnSync('sh', ['-c', selectProbePython, 'sh', legacy, pm, system], { encoding: 'utf8' })
      writeFileSync(system, '#!/bin/sh\nexit 0\n', { mode: 0o700 })
      writeFileSync(pm, '#!/bin/sh\nexit 0\n', { mode: 0o700 })
      writeFileSync(legacy, '#!/bin/sh\nexit 0\n', { mode: 0o700 })
      expect(check().stdout.trim()).toBe(legacy)
      rmSync(legacy)
      expect(check().stdout.trim()).toBe(pm)
      writeFileSync(pm, '#!/bin/sh\nexit 1\n')
      expect(check().stdout.trim()).toBe(system)
      rmSync(system)
      expect(check()).toMatchObject({ status: 42, stdout: '' })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

function mockSshResult(stdout: string, code = 0) {
  vi.mocked(spawn).mockImplementationOnce(() => {
    const child = Object.assign(new ChildProcess(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
    })
    queueMicrotask(() => {
      child.stdout.end(stdout)
      child.stderr.end()
      child.emit('close', code)
    })
    return child
  })
}

describe('Hermes native SSH probes', () => {
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.mocked(spawn).mockReset()
  })

  it.each([
    { port: undefined, portArgs: [] },
    { port: '18300', portArgs: ['-p', '18300'] },
  ])('uses SSH port $port for native probes', async ({ port, portArgs }) => {
    vi.stubEnv('E2E_SSH_HOST', credentials.host)
    vi.stubEnv('E2E_SSH_USER', credentials.user)
    vi.stubEnv('E2E_SSH_KEY', credentials.keyPath)
    vi.stubEnv('E2E_SSH_PORT', port)
    vi.stubEnv('E2E_SSH_KNOWN_HOSTS', '/tmp/pinned-known-hosts')
    mockSshResult('/usr/bin/python3\n')
    mockSshResult('42')
    mockSshResult('43')

    await expect(Promise.all([onHermes<number>('print(42)'), onHermes<number>('print(43)')])).resolves.toEqual([42, 43])
    expect(spawn).toHaveBeenCalledTimes(3)
    for (const [executable, args] of vi.mocked(spawn).mock.calls) {
      expect(executable).toBe('ssh')
      expect(args?.slice(0, args.indexOf('-o'))).toEqual(['-i', credentials.keyPath, ...portArgs])
      expect(args).toContain('UserKnownHostsFile=/tmp/pinned-known-hosts')
      expect(args?.at(-2)).toBe('root@hermes.example.test')
      expect(args?.at(-1)).toContain('sudo -u hermes')
    }
    const commands = vi.mocked(spawn).mock.calls.map(([, args]) => args?.at(-1))
    expect(commands[0]).toContain('/.hermes/tools/python-*/bin/python3')
    expect(commands[1]).toContain("'/usr/bin/python3' '-c' 'print(42)'")
    expect(commands[2]).toContain("'/usr/bin/python3' '-c' 'print(43)'")
  })

  it('reports when none of the interpreters can run the probes', async () => {
    vi.stubEnv('E2E_SSH_HOST', 'no-python.example.test')
    vi.stubEnv('E2E_SSH_USER', credentials.user)
    vi.stubEnv('E2E_SSH_KEY', credentials.keyPath)
    mockSshResult('', 42)
    await expect(onHermes('print(42)')).rejects.toThrow('No usable Hermes probe Python')
    expect(spawn).toHaveBeenCalledOnce()
  })
})
