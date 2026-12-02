import { createHash } from 'crypto'
import { and, eq, desc, sql } from 'drizzle-orm'
import type { BetterSQLite3Database } from 'drizzle-orm/better-sqlite3'
import { morningReportTemplateVersions } from '../schema'

type VersionDatabase = Pick<BetterSQLite3Database, 'select' | 'insert' | 'run'>

export type TemplateScope = 'topic' | 'format' | 'config'

/** How a version came to exist. `baseline` is the pre-existing value captured
 *  the first time a ref is versioned — see recordTemplateVersion. */
export type VersionOrigin = 'baseline' | 'save' | 'reset-default' | 'restore'

/** Versions kept per ref. Plain text a few KB each; this is a spam bound, not
 *  a space concern. */
export const MAX_VERSIONS_PER_REF = 50

export function hashTemplateContent(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex')
}

function newestHash(database: VersionDatabase, scope: TemplateScope, refId: string): string | undefined {
  return database
    .select({ contentHash: morningReportTemplateVersions.contentHash })
    .from(morningReportTemplateVersions)
    .where(and(
      eq(morningReportTemplateVersions.scope, scope),
      eq(morningReportTemplateVersions.refId, refId),
    ))
    .orderBy(desc(morningReportTemplateVersions.id))
    .limit(1)
    .get()?.contentHash
}

function insert(
  database: VersionDatabase,
  scope: TemplateScope,
  refId: string,
  content: string,
  origin: VersionOrigin,
  note?: string,
): void {
  database.insert(morningReportTemplateVersions)
    .values({ scope, refId, content, contentHash: hashTemplateContent(content), origin, note: note ?? null })
    .run()
}

/** Drop everything past the newest MAX_VERSIONS_PER_REF for this ref. */
function prune(database: VersionDatabase, scope: TemplateScope, refId: string): void {
  database.run(sql`
    DELETE FROM morning_report_template_versions
     WHERE scope = ${scope} AND ref_id = ${refId}
       AND id NOT IN (
         SELECT id FROM morning_report_template_versions
          WHERE scope = ${scope} AND ref_id = ${refId}
          ORDER BY id DESC
          LIMIT ${MAX_VERSIONS_PER_REF}
       )
  `)
}

export interface RecordVersionInput {
  scope: TemplateScope
  refId: string
  /** The content being saved. */
  content: string
  /** What the template held immediately before this write, when the caller can
   *  cheaply read it. Used only to seed the baseline (see below). */
  previous?: string
  origin?: VersionOrigin
  note?: string
}

// Let callers running a transaction roll back the template write if history fails.
export function writeTemplateVersion(database: VersionDatabase, input: RecordVersionInput): void {
  const { scope, refId, content, previous, origin = 'save', note } = input
  const latestHash = newestHash(database, scope, refId)

  if (!latestHash && previous !== undefined && previous !== '' && previous !== content) {
    insert(database, scope, refId, previous, 'baseline')
  }

  if (latestHash === hashTemplateContent(content)) return

  insert(database, scope, refId, content, origin, note)
  prune(database, scope, refId)
}
