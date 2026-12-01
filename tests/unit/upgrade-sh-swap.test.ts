import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const SCRIPT = resolve(__dirname, '../../deploy/release/upgrade.sh')
let oldVersion: string
let candidate: string

let dir: string
let prefix: string
let state: string
let bin: string
let tarball: string
let current: string
let previous: string
let next: string

function stub(name: string, body: string) {
  writeFileSync(join(bin, name), `#!/bin/bash\nset -eu\n${body}\n`, { mode: 0o755 })
}

function upgrade(healthy: boolean) {
  stub('curl', healthy
    ? `if [[ -f "$PREFIX/started" ]]; then echo '{"mccVersion":"${candidate}"}'; else echo '{"mccVersion":"${oldVersion}"}'; fi`
    : `echo '{"mccVersion":"${oldVersion}"}'`)
  return execFileSync('/bin/bash', [SCRIPT, tarball], {
    cwd: dir,
    env: {
      HOME: dir,
      NODE_ENV: 'test',
      PATH: `${bin}:/usr/bin:/bin`,
      PREFIX: prefix,
      STATE: state,
      CGROUP_ROOT: dir,
      SELF_CGROUP_FILE: join(dir, 'empty-cgroup'),
      SYSTEMD_RUN: '',
      HEALTH_TIMEOUT: '1',
    },
    encoding: 'utf8',
  })
}

function prepare(old: string, target: string) {
  oldVersion = old
  candidate = target
  dir = mkdtempSync(join(tmpdir(), 'mcc-upgrade-swap-'))
  prefix = join(dir, 'release')
  state = join(dir, 'state')
  bin = join(dir, 'bin')
  tarball = join(dir, 'test.tar.gz')
  current = join(prefix, 'current')
  previous = join(prefix, 'versions', `v${oldVersion}`)
  next = join(prefix, 'versions', `v${candidate}`)

  mkdirSync(previous, { recursive: true })
  mkdirSync(join(state, 'data'), { recursive: true })
  mkdirSync(bin)
  writeFileSync(join(state, '.env.local'), 'PORT=18080\n')
  writeFileSync(join(dir, 'empty-cgroup'), '')
  symlinkSync(previous, current)
  symlinkSync(process.execPath, join(bin, 'node'))
  stub('systemctl', 'if [[ "$2" == "start" ]]; then touch "$PREFIX/started"; fi')
  stub('sleep', 'exit 0')
  // Reject forced links at current and check it is still live at the rename.
  stub('ln', `[[ "${'${@: -1}'}" != "$PREFIX/current" ]]\nexec /usr/bin/ln "$@"`)
  stub('mv', `if [[ "${'${@: -1}'}" == "$PREFIX/current" ]]; then
  [[ -L "$PREFIX/current" && -L "${'${@: -2:1}'}" ]]
fi
exec /usr/bin/mv "$@"`)
  writeFileSync(join(dir, 'version.json'), JSON.stringify({ mccVersion: candidate }))
  execFileSync('tar', ['czf', tarball, '-C', dir, './version.json'])
}

afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('upgrade.sh current link', () => {
  it.each([false, true])('swaps to a prerelease and cleans up (stale temp=%s)', (staleTemp) => {
    prepare('0.5.5', '0.5.6-rc.1')
    if (staleTemp) symlinkSync(join(dir, 'does-not-exist'), `${current}.tmp`)

    expect(upgrade(true)).toContain(`upgraded to Mission Control v${candidate}`)
    expect(readlinkSync(current)).toBe(next)
    expect(readdirSync(prefix).sort()).toEqual(['current', 'started', 'versions'])
  })

  it('swaps from a prerelease to its final release', () => {
    prepare('0.5.5-rc.2', '0.5.5')

    expect(upgrade(true)).toContain(`upgraded to Mission Control v${candidate}`)
    expect(readlinkSync(current)).toBe(next)
  })

  it('atomically restores the old link after a failed health check', () => {
    prepare('0.5.5', '0.5.6-rc.1')
    expect(() => upgrade(false)).toThrow(`rolled back to v${oldVersion}`)
    expect(readlinkSync(current)).toBe(previous)
    expect(readdirSync(prefix).sort()).toEqual(['current', 'started', 'versions'])
  })
})
