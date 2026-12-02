import { spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const orchestrator = fileURLToPath(new URL('../../scripts/e2e/twnoc/run-e2e.mjs', import.meta.url))

const openClawCommands = {
  rebuild: ['node', 'scripts/e2e/twnoc/rebuild-vps.mjs'],
  deploy: ['npx', 'playwright', 'test', '--project=twnoc-deploy', 'tests/e2e/twnoc/whmcs-deploy.spec.ts', 'http://localhost:3737', null],
  firewall: ['node', 'scripts/e2e/twnoc/setup-firewall.mjs'],
  specs: ['npx', 'playwright', 'test', '--project=mcc', 'http://localhost:3737', null],
  telegram: ['npx', 'playwright', 'test', '--project=twnoc-deploy', 'tests/e2e/twnoc/whmcs-telegram-pair.spec.ts', 'http://localhost:3737', null],
}
type OpenClawPhase = keyof typeof openClawCommands
const fullPlan: OpenClawPhase[] = ['rebuild', 'deploy', 'firewall', 'specs', 'telegram']
const openClawCases: { name: string; args: string[]; phases: OpenClawPhase[] }[] = [
  { name: 'default mode', args: [], phases: fullPlan },
  { name: 'full', args: ['full'], phases: fullPlan },
  { name: 'smoke', args: ['smoke'], phases: ['specs'] },
  { name: 'firewall-only', args: ['firewall-only'], phases: ['firewall'] },
  { name: '--from=deploy', args: ['--from=deploy'], phases: ['deploy', 'firewall', 'specs', 'telegram'] },
  { name: 'full --from=firewall', args: ['full', '--from=firewall'], phases: ['firewall', 'specs', 'telegram'] },
  { name: 'smoke --from=specs', args: ['smoke', '--from=specs'], phases: ['specs'] },
]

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
const args = process.argv.slice(2)
const record = (...entry) => appendFileSync('calls', JSON.stringify(entry) + '\\n')
record('ssh', process.pid, ...args)
if (process.env.FAKE_SSH_FAIL) process.exit(255)
process.on('SIGTERM', () => {
  record('ssh stopped', process.pid)
  process.exit()
})
const ready = () => console.log('Hermes E2E tunnel ready')
setTimeout(() => process.exit(124), 4000)
if (process.env.FAKE_SSH_BIND) {
  const { createServer } = require('node:net')
  const [, port] = args[args.indexOf('-L') + 1].split(':')
  const server = createServer()
  server.on('error', error => {
    console.error('SSH local forward bind failed: ' + error.code)
    if (args.includes('ExitOnForwardFailure=yes')) process.exit(255)
    ready()
  })
  server.listen(Number(port), '127.0.0.1', ready)
} else {
  ready()
}
`, { mode: 0o700 })
    writeFileSync(join(cwd, 'npx'), `#!${process.execPath}
const { appendFileSync } = require('node:fs')
const record = (...entry) => appendFileSync('calls', JSON.stringify(entry) + '\\n')
record(
  'npx', ...process.argv.slice(2), process.env.PLAYWRIGHT_BASE_URL, process.env.HERMES_E2E_TUNNEL_PORT,
)
const signal = process.env.FAKE_INTERRUPT
if (signal) {
  process.on('SIGTERM', () => {
    record('playwright stopped', process.pid)
    process.exit()
  })
  record('playwright running', process.pid)
  setTimeout(() => process.exit(124), 4000)
  process.kill(process.ppid, signal)
} else {
  process.exit(Number(process.env.FAKE_PLAYWRIGHT_EXIT || 0))
}
`, { mode: 0o700 })
    writeFileSync(join(cwd, 'node'), `#!${process.execPath}
const { appendFileSync } = require('node:fs')
appendFileSync('calls', JSON.stringify(['node', ...process.argv.slice(2)]) + '\\n')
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
    expect(ssh).not.toContain('-p')
    expect(ssh.at(-1)).toBe('root@hermes.example.test')
    expect(playwright).toEqual(['npx', 'playwright', 'test', '--project=hermes', 'http://127.0.0.1:43737', '43737'])
    expect(cleanup).toEqual(['ssh stopped', ssh[1]])
    expect(calls()).toHaveLength(3)
  })

  it('passes the configured remote SSH port from the env file to the tunnel', () => {
    appendFileSync(join(cwd, '.env.e2e.local'), '\nE2E_SSH_PORT=18300\n')
    const result = run(['hermes'])
    expect(result.status, result.stderr).toBe(0)
    const [ssh] = calls()
    const portIndex = ssh.indexOf('-p')
    expect(ssh.slice(portIndex, portIndex + 2)).toEqual(['-p', '18300'])
    expect(ssh).toContain('127.0.0.1:43737:127.0.0.1:3737')
  })

  it('rejects an invalid SSH port before starting a child', () => {
    const result = run(['hermes'], { E2E_SSH_PORT: '65536' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('E2E_SSH_PORT must be a TCP port')
    expect(() => calls()).toThrow(/ENOENT/)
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

  it('keeps Playwright from starting if the local forward port is already bound', async () => {
    const listener = createServer()
    try {
      listener.listen(0, '127.0.0.1')
      await once(listener, 'listening')
      const { port } = listener.address() as AddressInfo
      const result = run(['hermes'], { HERMES_E2E_TUNNEL_PORT: String(port), FAKE_SSH_BIND: '1' })
      expect(result.status).toBe(1)
      expect(result.stderr).toContain('SSH local forward bind failed: EADDRINUSE')
      expect(result.stderr).toContain('Hermes SSH tunnel exited (exit=255)')
      const recorded = calls()
      expect(recorded).toHaveLength(1)
      expect(recorded[0]).toContain(`127.0.0.1:${port}:127.0.0.1:3737`)
    } finally {
      listener.close()
      await once(listener, 'close')
    }
  })

  it.each(['SIGINT', 'SIGTERM'])('stops its SSH and Playwright PIDs on %s', signal => {
    const result = run(['hermes'], { FAKE_INTERRUPT: signal })
    expect(result.status, result.stderr).toBe(1)
    expect(result.stderr).toContain(`Hermes E2E interrupted (${signal})`)
    const [ssh, playwright, running, ...stopped] = calls()
    expect(playwright).toContain('--project=hermes')
    expect(running).toEqual(['playwright running', expect.any(Number)])
    expect(stopped).toHaveLength(2)
    expect(stopped).toEqual(expect.arrayContaining([
      ['ssh stopped', ssh[1]],
      ['playwright stopped', running[1]],
    ]))
  })

  it('honors a custom port and closes the tunnel after Playwright fails', () => {
    const result = run(['hermes'], { HERMES_E2E_TUNNEL_PORT: '43123', FAKE_PLAYWRIGHT_EXIT: '1' })
    expect(result.status).toBe(1)
    expect(result.stderr).toContain('hermes-specs FAILED: npx exit=1')
    const [ssh, playwright, cleanup] = calls()
    expect(ssh).toContain('127.0.0.1:43123:127.0.0.1:3737')
    expect(playwright.slice(-2)).toEqual(['http://127.0.0.1:43123', '43123'])
    expect(cleanup).toEqual(['ssh stopped', ssh[1]])
  })

  it.each(openClawCases)('keeps the main branch phase commands for $name', ({ args, phases }) => {
    const result = run(args)
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain(`plan=${phases.join(' → ')}\n`)
    expect(calls()).toEqual(phases.map(phase => openClawCommands[phase]))
  })
})
