import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const SCRIPT = resolve(__dirname, '../../deploy/release/install.sh')

let dir: string
let home: string
let bin: string
let tarball: string
let state: string
let envFile: string

function stub(name: string, body: string) {
  writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 })
}

function install() {
  execFileSync('/bin/bash', [SCRIPT, tarball], {
    env: {
      HOME: home,
      NODE_ENV: 'test',
      PATH: `${bin}:/usr/bin:/bin`,
      USER: 'mcc-test',
      STATE: state,
      INSTALL_PORT: '18080',
      HEALTH_TIMEOUT: '1',
    },
  })
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mcc-install-'))
  home = join(dir, 'home')
  bin = join(dir, 'bin')
  tarball = join(dir, 'release.tar.gz')
  state = join(dir, 'state')
  envFile = join(state, '.env.local')
  const openclaw = join(home, '.openclaw')
  mkdirSync(openclaw, { recursive: true })
  mkdirSync(bin)
  symlinkSync(process.execPath, join(bin, 'node'))
  // Keep the real installer on the fixture filesystem and away from services.
  stub('systemctl', 'exit 0')
  stub('loginctl', 'echo Linger=yes')
  stub('tailscale', `echo '"OperatorUser": "mcc-test"'`)
  stub('sudo', 'exit 1')
  stub('curl', `echo '{"status":"ok"}'`)
  writeFileSync(join(openclaw, 'openclaw.json'), JSON.stringify({ gateway: { auth: { token: 'fixture-token' } } }))
  writeFileSync(join(dir, 'version.json'), JSON.stringify({ mccVersion: '0.0.1' }))
  execFileSync('tar', ['czf', tarball, '-C', dir, './version.json'])
})

afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('install.sh state environment', () => {
  it('writes the gateway URLs without copying the gateway token', () => {
    install()

    const env = readFileSync(envFile, 'utf8')
    expect(env).toMatch(/^OPENCLAW_GATEWAY_WS=ws:\/\/127\.0\.0\.1:18789$/m)
    expect(env).toMatch(/^OPENCLAW_GATEWAY_HTTP=http:\/\/127\.0\.0\.1:18789$/m)
    expect(env).not.toMatch(/^OPENCLAW_TOKEN=/m)
    expect(statSync(envFile).mode & 0o777).toBe(0o600)
  })

  it('preserves an existing operator override and the rest of the state env file', () => {
    const existing = '# operator config\nAUTH_PASSWORD=fixture-password\nOPENCLAW_TOKEN=operator-override\nPORT=18080\n'
    mkdirSync(state)
    writeFileSync(envFile, existing)

    install()

    expect(readFileSync(envFile, 'utf8')).toBe(existing)
  })
})
