import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const orchestrator = fileURLToPath(new URL('../../scripts/e2e/twnoc/run-e2e.mjs', import.meta.url))

describe('E2E orchestrator with fake SSH and Playwright', () => {
  let cwd: string

  beforeEach(() => {
    cwd = mkdtempSync(join(tmpdir(), 'mcc-e2e-orchestrator-'))
    writeFileSync(join(cwd, '.env.e2e.local'), [
      'E2E_SSH_HOST=hermes.example.test',
      'E2E_SSH_USER=root',
      'E2E_SSH_KEY=/unused/test-key',
      'AUTH_PASSWORD=test-fixture',
      'PLAYWRIGHT_BASE_URL=http://localhost:3737',
    ].join('\n'))
    writeFileSync(join(cwd, 'ssh'), `#!${process.execPath}
const { appendFileSync } = require('node:fs')
appendFileSync('calls', JSON.stringify(['ssh', ...process.argv.slice(2)]) + '\\n')
if (process.env.FAKE_SSH_FAIL) process.exit(255)
process.on('SIGTERM', () => {
  appendFileSync('calls', JSON.stringify(['ssh stopped']) + '\\n')
  process.exit()
})
console.log('Hermes E2E tunnel ready')
setInterval(() => {}, 1000)
`, { mode: 0o700 })
    writeFileSync(join(cwd, 'npx'), `#!${process.execPath}
const { appendFileSync } = require('node:fs')
appendFileSync('calls', JSON.stringify([
  'npx', ...process.argv.slice(2), process.env.PLAYWRIGHT_BASE_URL, process.env.HERMES_E2E_TUNNEL_PORT,
]) + '\\n')
process.exit(Number(process.env.FAKE_PLAYWRIGHT_EXIT || 0))
`, { mode: 0o700 })
  })

  afterEach(() => rmSync(cwd, { recursive: true, force: true }))

  function run(args: string[], env: Record<string, string> = {}) {
    return spawnSync(process.execPath, [orchestrator, ...args], {
      cwd, env: { NODE_ENV: 'test', PATH: cwd, ...env }, encoding: 'utf8', timeout: 5_000,
    })
  }

  function calls() {
    return readFileSync(join(cwd, 'calls'), 'utf8').trim().split('\n').map(line => JSON.parse(line))
  }

  it('runs only the Hermes project through its own tunnel and closes the tunnel', () => {
    const result = run(['hermes', '--from=hermes-specs'])
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain('plan=hermes-specs\n')
    const [ssh, playwright, cleanup] = calls()
    expect(ssh).toEqual(expect.arrayContaining([
      'ssh', '-N', 'ExitOnForwardFailure=yes', '-L', '127.0.0.1:43737:127.0.0.1:3737',
    ]))
    expect(ssh.at(-1)).toBe('root@hermes.example.test')
    expect(playwright).toEqual(['npx', 'playwright', 'test', '--project=hermes', 'http://127.0.0.1:43737', '43737'])
    expect(cleanup).toEqual(['ssh stopped'])
    expect(calls()).toHaveLength(3)
  })

  it.each(['3737', '65536', '123x'])('rejects port %s before starting a child', port => {
    const result = run(['hermes'], { HERMES_E2E_TUNNEL_PORT: port })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('HERMES_E2E_TUNNEL_PORT must be a TCP port')
    expect(() => calls()).toThrow(/ENOENT/)
  })

  it('rejects selecting the firewall phase in Hermes mode', () => {
    const result = run(['hermes', '--from=firewall'])
    expect(result.status).toBe(2)
    expect(result.stderr).toContain('--from=firewall not in plan (hermes-specs)')
    expect(() => calls()).toThrow(/ENOENT/)
  })

  it('requires the deployed MCC password before opening a tunnel', () => {
    const result = run(['hermes'], { AUTH_PASSWORD: '' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('the deployed MCC AUTH_PASSWORD')
    expect(() => calls()).toThrow(/ENOENT/)
  })

  it('rejects a loopback SSH destination before opening a tunnel', () => {
    const result = run(['hermes'], { E2E_SSH_HOST: '127.0.0.1' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Set E2E_SSH_HOST to the remote Hermes throwaway')
    expect(() => calls()).toThrow(/ENOENT/)
  })

  it('keeps Playwright from starting if the tunnel fails', () => {
    const result = run(['hermes'], { FAKE_SSH_FAIL: '1' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('Hermes SSH tunnel exited (exit=255)')
    expect(calls()).toHaveLength(1)
  })

  it('honors a custom port and closes the tunnel after Playwright fails', () => {
    const result = run(['hermes'], { HERMES_E2E_TUNNEL_PORT: '43123', FAKE_PLAYWRIGHT_EXIT: '1' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('hermes-specs FAILED: npx exit=1')
    const [ssh, playwright, cleanup] = calls()
    expect(ssh).toContain('127.0.0.1:43123:127.0.0.1:3737')
    expect(playwright.slice(-2)).toEqual(['http://127.0.0.1:43123', '43123'])
    expect(cleanup).toEqual(['ssh stopped'])
  })

  it('keeps OpenClaw smoke on the original project and URL', () => {
    const result = run(['smoke'])
    expect(result.status, result.stderr).toBe(0)
    expect(calls()).toEqual([['npx', 'playwright', 'test', '--project=mcc', 'http://localhost:3737', null]])
  })
})
