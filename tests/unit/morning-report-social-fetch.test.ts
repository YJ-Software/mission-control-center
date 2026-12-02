import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { DEFAULT_TOPIC_TEMPLATES } from '@/lib/morning-report/default-templates'

const template = DEFAULT_TOPIC_TEMPLATES.social
const fetchBlock = template.split('## Reddit —')[1].match(/```bash\n([\s\S]*?)\n```/)![1]
const subreddits = 'singularity LocalLLaMA AI_Agents ClaudeAI AgentsOfAI'
const successRow = {
  title: 'Fixture post about a rate limit',
  url: 'https://www.reddit.com/r/ClaudeAI/comments/fixture/',
  upvotes: 42,
  comments: 7,
}
const successEnvelope = JSON.stringify({ ok: true, data: [successRow] }, null, 2)

const bash = execFileSync('bash', ['-c', 'command -v bash'], { encoding: 'utf8' }).trim()
let scratch: string

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), 'mcc-social-fetch-'))
  // Keep system tools available while excluding host OpenCLI installations.
  const tools = join(scratch, 'tools')
  mkdirSync(tools)
  for (const tool of ['grep', 'jq', 'mktemp', 'mv', 'rm', 'tail', 'touch']) {
    const executable = execFileSync('bash', ['-c', `command -v "$1"`, 'bash', tool], { encoding: 'utf8' }).trim()
    symlinkSync(executable, join(tools, tool))
  }
})

afterEach(() => {
  rmSync(scratch, { recursive: true, force: true })
})

function fetchReddit(fixture?: { stdout: string; status?: number; stderr?: string; failedSub?: string }) {
  const bin = join(scratch, '.npm-global', 'bin')
  mkdirSync(bin, { recursive: true })
  if (fixture) {
    writeFileSync(join(bin, 'opencli'), `#!/bin/bash
[[ "$*" == "reddit subreddit $3 --sort top --time day --limit 3 -f json" ]] || exit 64
if [[ -n "$FIXTURE_SUB" && "$3" != "$FIXTURE_SUB" ]]; then
  printf '%s\\n' "$FIXTURE_SUCCESS"
  exit 0
fi
printf '%s\\n' "$FIXTURE_STDOUT"
printf '%s\\n' "$FIXTURE_STDERR" >&2
exit "$FIXTURE_STATUS"
`, { mode: 0o700 })
  }

  const stdout = execFileSync(bash, ['-c', fetchBlock], {
    cwd: scratch,
    encoding: 'utf8',
    timeout: 10_000,
    env: {
      NODE_ENV: 'test',
      HOME: scratch,
      PATH: join(scratch, 'tools'),
      TMPDIR: scratch,
      FIXTURE_STDOUT: fixture?.stdout ?? '',
      FIXTURE_STDERR: fixture?.stderr ?? '',
      FIXTURE_STATUS: String(fixture?.status ?? 0),
      FIXTURE_SUB: fixture?.failedSub ?? '',
      FIXTURE_SUCCESS: successEnvelope,
    },
  })
  const runDir = stdout.trim().split('\n').at(-1)!.replace(/^RUN_DIR=/, '')
  expect(runDir.startsWith(join(scratch, 'reddit-top.'))).toBe(true)
  expect(readdirSync(runDir).sort()).toEqual(['result.txt', 'started'])
  const result = readFileSync(join(runDir, 'result.txt'), 'utf8')
  return { result, marker: `FETCH_OK:${runDir}` }
}

describe('bundled social Reddit fetch', () => {
  it.each([
    ['OpenCLI 2.0.3 success envelope', successEnvelope],
    ['legacy array', JSON.stringify([successRow])],
  ])('accepts %s', (_, stdout) => {
    const { result, marker } = fetchReddit({ stdout })
    expect(result.match(/^=== r\/\w+ ===$/gm)).toEqual(subreddits.split(' ').map(sub => `=== r/${sub} ===`))
    expect(result).toContain('[42↑ 7💬] Fixture post about a rate limit\n' + successRow.url)
    expect(result).toContain(marker)
    expect(result).not.toContain('FAILED_SUBS')
  })

  it.each([
    ['AUTH_REQUIRED', 77, 'Reddit API returned HTTP 403'],
    ['LOGIN_WALL', 77, 'Reddit requires login'],
    ['BROWSER_CONNECT', 69, 'Browser bridge disconnected'],
    ['RATE_LIMITED', 75, 'Reddit API returned HTTP 429'],
    ['SECURITY_BLOCK', 1, 'Reddit API returned HTTP 403'],
    ['COMMAND_EXEC', 0, 'Error envelope with exit zero'],
  ])('keeps the %s error code, exit status and message', (code, status, message) => {
    const stdout = JSON.stringify({ ok: false, error: { code, message } })
    const { result, marker } = fetchReddit({ stdout, status, stderr: 'ignored stderr' })
    expect(result).toContain(`exit=${status}; error=${code}; message=${message}`)
    expect(result).toContain('Reddit 走備援來源')
    expect(result).not.toContain(marker)
    expect(result).not.toContain('ignored stderr')
  })

  it.each([
    ['an empty listing', JSON.stringify({ ok: true, data: [] })],
    ['malformed JSON', '{"ok":true,'],
    ['invalid rows', JSON.stringify([successRow, { title: 'Missing URL' }])],
    ['empty title', JSON.stringify([{ ...successRow, title: '' }])],
    ['multiple JSON values', successEnvelope + successEnvelope],
  ])('rejects %s for all five subreddits', (_, stdout) => {
    const { result, marker } = fetchReddit({ stdout })
    expect(result).toContain(`FAILED_SUBS: ${subreddits}`)
    expect(result).toContain('Reddit 走備援來源')
    expect(result).not.toContain(marker)
    expect(result).not.toContain(successRow.title)
  })

  it('redacts diagnostic fields and slices by character, including stderr fallback', () => {
    const short = '文'.repeat(299) + '😀'
    const stdout = JSON.stringify({ ok: false, error: { code: 'sid=hidden-test-value', message: short + '結尾' } })
    const structured = fetchReddit({ stdout })
    expect(structured.result).toContain(`error=[REDACTED]; message=${short}）`)
    expect(structured.result).not.toContain('hidden-test-value')
    expect(structured.result).not.toContain('結尾')

    const stderr = fetchReddit({ stdout: '', status: 1, stderr: 'first line\napi_key=hidden-test-value' })
    expect(stderr.result).toContain('stderr=[REDACTED]')
    expect(stderr.result).not.toContain('first line')
    expect(stderr.result).not.toContain('hidden-test-value')
  })

  it('preserves accepted listings when only one subreddit fails', () => {
    const { result, marker } = fetchReddit({ stdout: '[]', failedSub: 'AgentsOfAI' })
    expect(result).toContain(marker)
    expect(result).toContain('FAILED_SUBS: AgentsOfAI')
    expect(result.match(/Fixture post/g)).toHaveLength(4)
    expect(template).toContain('site:reddit.com r/singularity AI')
  })

  it('marks all subreddits for fallback when OpenCLI is unavailable', () => {
    const { result, marker } = fetchReddit()
    expect(result).toContain('Reddit 走備援來源')
    expect(result).toContain(`FAILED_SUBS: ${subreddits}`)
    expect(result).not.toContain(marker)
  })
})
