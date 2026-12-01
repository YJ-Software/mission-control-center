import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { getCouchdbAptSuite } from '@/lib/second-brain/obsidian/couchdb-apt-suite'

let dir: string
let osRelease: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'mcc-couchdb-suite-'))
  osRelease = join(dir, 'os-release')
})

afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('CouchDB APT suite', () => {
  it.each(['resolute', 'noble', 'jammy', 'trixie'])('uses the published %s suite', (suite) => {
    writeFileSync(osRelease, `ID=ubuntu\nVERSION_CODENAME="${suite}"\n`)
    expect(getCouchdbAptSuite(osRelease)).toEqual({ suite, codename: suite })
  })

  it('uses UBUNTU_CODENAME when VERSION_CODENAME is unpublished or missing', () => {
    writeFileSync(osRelease, "VERSION_CODENAME=wilma\nUBUNTU_CODENAME='noble'\n")
    expect(getCouchdbAptSuite(osRelease)).toEqual({ suite: 'noble', codename: 'noble' })
    writeFileSync(osRelease, "UBUNTU_CODENAME='jammy'\n")
    expect(getCouchdbAptSuite(osRelease)).toEqual({ suite: 'jammy', codename: 'jammy' })
  })

  it.each(['questing', 'unrecognized'])('falls back to Noble for %s', (codename) => {
    writeFileSync(osRelease, `VERSION_CODENAME=${codename}\n`)
    expect(getCouchdbAptSuite(osRelease)).toEqual({ suite: 'noble', codename })
  })

  it('falls back to Noble when os-release is missing', () => {
    expect(getCouchdbAptSuite(osRelease)).toEqual({ suite: 'noble', codename: undefined })
  })
})
