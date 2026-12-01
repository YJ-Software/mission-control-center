/** Version parsing and ordering for backend and MCC update checks. */

/** Matches `2026.7.1`, `2026.7.1-2`, `0.3.76`, `1.2.3-beta.1`. */
const VERSION_TOKEN = String.raw`\d+\.\d+(?:\.\d+)*(?:[-+][0-9A-Za-z.]+)*`

/**
 * Pull a version out of a `--version` line, suffix included.
 *
 * `product` anchors the match on the tool's own banner so a commit hash or
 * tagline can't win: `OpenClaw 2026.7.1-2 (0790d9f) — …` → `2026.7.1-2`.
 * Falls back to the first version-shaped token in the string.
 */
export function parseCliVersion(raw: string, product?: string): string {
  if (!raw) return ''
  if (product) {
    const anchored = raw.match(new RegExp(`${product}\\s+v?(${VERSION_TOKEN})`, 'i'))
    if (anchored) return anchored[1]
  }
  const loose = raw.match(new RegExp(`\\bv?(${VERSION_TOKEN})`))
  return loose ? loose[1] : ''
}

/** Every number in the version, left to right: `2026.7.1-2` → `[2026, 7, 1, 2]`. */
function numericSegments(v: string): number[] {
  return (v.match(/\d+/g) ?? []).map(Number)
}

/** Whatever is left once digits and separators are gone: `1.2.3-beta.1` → `beta`. */
function tag(v: string): string {
  return v.replace(/[\d.\-+]/g, '').toLowerCase()
}

/**
 * Compare two versions. Returns <0 / 0 / >0 like a sort comparator.
 *
 * A `-N` suffix is treated as one more numeric segment rather than a semver
 * prerelease, because that is what OpenClaw means by it: `2026.7.1-2` is a
 * rebuild *after* `2026.7.1`, so it must sort higher. A missing suffix reads as
 * 0. Non-numeric tags (`-beta`) only break ties between otherwise equal
 * versions, and sort after the bare version for the same reason.
 */
export function compareVersions(a: string, b: string): number {
  const na = numericSegments(a)
  const nb = numericSegments(b)
  const len = Math.max(na.length, nb.length, 3)
  for (let i = 0; i < len; i++) {
    const d = (na[i] ?? 0) - (nb[i] ?? 0)
    if (d !== 0) return d < 0 ? -1 : 1
  }
  const ta = tag(a)
  const tb = tag(b)
  if (ta === tb) return 0
  return ta < tb ? -1 : 1
}

/**
 * True when `latest` is genuinely newer than `installed`. Missing either side
 * means "we can't tell" — never prompt an update on a failed lookup.
 */
export function isUpdateAvailable(installed: string, latest: string): boolean {
  if (!installed || !latest) return false
  return compareVersions(latest, installed) > 0
}

/** Extract MCC semver from a legacy display version like `2026.6.1-v0.3.52`.
 *  Returns the input unchanged for the current bare form. */
export function parseMccVersion(s: string): string {
  const m = s.match(/^\d+\.\d+\.\d+(?:-\d+)?-v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/)
  return m ? m[1] : s
}

const MCC_SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/
const NUMERIC_IDENTIFIER = /^\d+$/

function parseMccSemver(version: string) {
  const match = MCC_SEMVER.exec(version)
  if (!match) return null
  const [, major, minor, patch, prerelease] = match
  const identifiers = prerelease?.split('.') ?? []
  if (identifiers.some(id => /^0\d+$/.test(id))) return null
  return { core: [major, minor, patch], identifiers }
}

function compareAscii(a: string, b: string): number {
  return a === b ? 0 : a < b ? -1 : 1
}

function compareNumericIdentifiers(a: string, b: string): number {
  // No leading zeros. Comparing length first preserves integer precision.
  return a.length - b.length || compareAscii(a, b)
}

/** Compare MCC versions by SemVer precedence. Invalid input yields null. */
export function compareMccVersions(a: string, b: string): number | null {
  const parsedA = parseMccSemver(a)
  const parsedB = parseMccSemver(b)
  if (!parsedA || !parsedB) return null

  for (let i = 0; i < parsedA.core.length; i++) {
    const order = compareNumericIdentifiers(parsedA.core[i], parsedB.core[i])
    if (order !== 0) return order
  }

  const preA = parsedA.identifiers
  const preB = parsedB.identifiers
  if (preA.length === 0 || preB.length === 0) return preB.length - preA.length

  for (let i = 0; i < Math.min(preA.length, preB.length); i++) {
    const numericA = NUMERIC_IDENTIFIER.test(preA[i])
    const numericB = NUMERIC_IDENTIFIER.test(preB[i])
    if (numericA !== numericB) return numericA ? -1 : 1
    const order = numericA
      ? compareNumericIdentifiers(preA[i], preB[i])
      : compareAscii(preA[i], preB[i])
    if (order !== 0) return order
  }
  return preA.length - preB.length
}

export function isMccUpdateAvailable(installed: string, latest: string): boolean {
  return (compareMccVersions(latest, installed) ?? 0) > 0
}
