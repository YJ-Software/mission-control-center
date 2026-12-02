import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { eq, sql } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_TOPIC_TEMPLATES } from '@/lib/morning-report/default-templates'
import { morningReportTopics, morningReportTemplateVersions } from '@/lib/schema'

const curlDefault = readFileSync(new URL('./fixtures/social-curl-default.md', import.meta.url), 'utf8')
const firstCurlDefault = curlDefault.replace(/^## X \(Twitter\) - 可選 TweetClaw plugin\n[\s\S]+?^---\n\n/m, '')
let scratch: string
let database: typeof import('@/lib/db')
let templateVersions: typeof import('@/lib/morning-report/template-versions')

beforeAll(async () => {
  scratch = mkdtempSync(join(tmpdir(), 'mcc-social-migration-'))
  vi.stubEnv('HOME', scratch)
  database = await import('@/lib/db')
  expect(database.DB_PATH).toBe(join(scratch, '.mission-control', 'db.sqlite'))
  templateVersions = await import('@/lib/morning-report/template-versions')
  database.initDb()
})

afterAll(() => {
  database?.closeDb()
  vi.unstubAllEnvs()
  rmSync(scratch, { recursive: true, force: true })
})

const socialId = eq(morningReportTopics.id, 'social')
const getSocial = () => database.db.select().from(morningReportTopics).where(socialId).get()!
const saveSocial = (template: string) => database.db.update(morningReportTopics).set({ template }).where(socialId).run()
const socialHistory = () => templateVersions.listTemplateVersions('topic', 'social')

beforeEach(() => {
  saveSocial('')
  database.db.delete(morningReportTemplateVersions).run()
})

describe('bundled social template migration', () => {
  it.each([['original release', firstCurlDefault], ['with TweetClaw', curlDefault]])(
    'updates the exact curl default from %s once and versions the change', (_, previous) => {
      saveSocial(previous)
      const original = getSocial()
      const next = DEFAULT_TOPIC_TEMPLATES.social

      database.initDb()

      expect(next).toContain('reddit subreddit')
      expect(getSocial()).toEqual({ ...original, template: next })
      const history = socialHistory()
      expect(history.map(({ content, contentHash, origin }) => [content, contentHash, origin])).toEqual([
        [next, createHash('sha256').update(next).digest('hex'), 'save'],
        [previous, createHash('sha256').update(previous).digest('hex'), 'baseline'],
      ])

      database.initDb()

      expect(getSocial().template).toBe(next)
      expect(socialHistory()).toEqual(history)
    },
  )

  it('keeps a customized template and its history, even if it differs by one byte', () => {
    const custom = curlDefault + ' '
    saveSocial(custom)
    templateVersions.recordTemplateVersion({ scope: 'topic', refId: 'social', content: custom, previous: curlDefault })
    const original = getSocial()
    const history = socialHistory()

    database.initDb()

    expect(getSocial()).toEqual(original)
    expect(socialHistory()).toEqual(history)
  })

  it('leaves a blank template alone for the existing setup flow', () => {
    database.initDb()
    expect(getSocial().template).toBe('')
    expect(socialHistory()).toEqual([])
  })

  it('rolls back the template update if history cannot be written', () => {
    saveSocial(curlDefault)
    database.db.run(sql`
      CREATE TRIGGER reject_social_version BEFORE INSERT ON morning_report_template_versions
      WHEN NEW.origin = 'save'
      BEGIN SELECT RAISE(ABORT, 'test history write failure'); END
    `)
    try {
      expect(() => database.initDb()).toThrow('test history write failure')
      expect(getSocial().template).toBe(curlDefault)
      expect(socialHistory()).toEqual([])
    } finally {
      database.db.run(sql`DROP TRIGGER reject_social_version`)
    }
  })

  it('restores the new default through the existing reset endpoint', async () => {
    const { POST } = await import('@/app/api/morning-report/migrate/route')
    saveSocial('custom before reset')
    const response = await POST()

    expect(response.status).toBe(200)
    expect(getSocial().template).toBe(DEFAULT_TOPIC_TEMPLATES.social)
    expect(getSocial().template).toContain('reddit subreddit')
    expect(socialHistory().map(({ origin }) => origin)).toEqual(['reset-default', 'baseline'])
  })
})
