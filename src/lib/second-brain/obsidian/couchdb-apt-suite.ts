import { readFileSync } from 'node:fs'

// Apache's couchdb-deb/dists/<suite>/Release endpoints. Keep suite selection
// independent of a network probe. APT verifies the signed index at update time.
const publishedSuites = new Set([
  'precise', 'trusty', 'xenial', 'bionic', 'focal', 'jammy', 'noble', 'resolute',
  'jessie', 'stretch', 'buster', 'bullseye', 'bookworm', 'trixie',
])
const fallbackSuite = 'noble'

export function getCouchdbAptSuite(osReleasePath = '/etc/os-release'): { suite: string; codename?: string } {
  let osRelease: string
  try {
    osRelease = readFileSync(osReleasePath, 'utf8')
  } catch {
    return { suite: fallbackSuite }
  }

  const codenames = new Map<string, string>()
  for (const [, key, doubleQuoted, singleQuoted, unquoted] of osRelease.matchAll(
    /^(VERSION_CODENAME|UBUNTU_CODENAME)=(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\s'"#]*))[ \t]*\r?$/gm,
  )) {
    codenames.set(key, doubleQuoted ?? singleQuoted ?? unquoted)
  }

  const version = codenames.get('VERSION_CODENAME')
  const ubuntu = codenames.get('UBUNTU_CODENAME')
  const published = [version, ubuntu].find((name) => name && publishedSuites.has(name))
  return { suite: published ?? fallbackSuite, codename: published ?? (version || ubuntu) }
}
