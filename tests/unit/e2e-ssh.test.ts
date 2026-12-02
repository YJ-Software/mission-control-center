import { ChildProcess, spawn } from 'node:child_process'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildSshArgs } from '../../scripts/e2e/twnoc/lib/ssh.mjs'
import { onHermes } from '../e2e/hermes/target'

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
})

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
    const child = Object.assign(new ChildProcess(), {
      stdout: new PassThrough(),
      stderr: new PassThrough(),
    })
    vi.mocked(spawn).mockReturnValueOnce(child)

    const result = onHermes<number>('print(42)')
    child.stdout.end('42')
    child.stderr.end()
    child.emit('close', 0)

    await expect(result).resolves.toBe(42)
    expect(spawn).toHaveBeenCalledOnce()
    const [executable, args] = vi.mocked(spawn).mock.calls[0]
    expect(executable).toBe('ssh')
    expect(args?.slice(0, args.indexOf('-o'))).toEqual(['-i', credentials.keyPath, ...portArgs])
    expect(args?.at(-2)).toBe('root@hermes.example.test')
    expect(args?.at(-1)).toContain('sudo -u hermes')
  })
})
