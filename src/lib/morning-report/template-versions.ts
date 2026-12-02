import { db } from '@/lib/db'
import { morningReportTemplateVersions } from '@/lib/schema'
import { and, eq, desc } from 'drizzle-orm'
import {
  MAX_VERSIONS_PER_REF,
  writeTemplateVersion,
  type RecordVersionInput,
  type TemplateScope,
  type VersionOrigin,
} from './template-version-store'

export type { RecordVersionInput, TemplateScope, VersionOrigin } from './template-version-store'

/**
 * Edit history for operator-editable templates.
 *
 * Three storage locations feed this: per-topic prompts, the shared FORMAT
 * block, and the message/HTML/script templates in morning_report_config.
 * `scope` distinguishes them; `refId` picks one out.
 *
 * Capture happens server-side on purpose. The templates are also rewritten by
 * `loadDefaultTemplates()` (the "還原預設" button, which rewrites *every* topic
 * at once) and could be written by the CLI or a cron-driven call — hooking the
 * client mutation would miss all of those, and the bulk reset is precisely the
 * case where history matters most.
 */

export interface TemplateVersionRow {
  id: number
  scope: string
  refId: string
  content: string
  contentHash: string
  origin: string
  note: string | null
  createdAt: number
}

/**
 * Record a version, if there is anything new to record.
 *
 * Two behaviours worth knowing:
 *
 * - **Baseline seeding.** History stores what a template *became*, so the
 *   newest row is always the current value. On its own that loses the original
 *   the first time someone edits a template they didn't write — the exact
 *   moment they're most likely to want it back. So when a ref has no history
 *   yet, the pre-edit content is written first as a `baseline` version.
 *
 * - **No-op saves are ignored.** Re-saving unchanged text (a stray click, a
 *   sync that rewrites every field) matches the newest hash and is dropped, so
 *   the list stays meaningful.
 *
 * Never throws: losing a history entry must not fail the save it accompanies.
 */
export function recordTemplateVersion(input: RecordVersionInput): void {
  try {
    writeTemplateVersion(db, input)
  } catch (err) {
    console.warn('[template-versions] failed to record version:', (err as Error).message)
  }
}

/**
 * Origin a client is allowed to claim.
 *
 * Only 'restore' — 'baseline' and 'reset-default' describe server-side events
 * and are set by the code paths that cause them, so a caller can't mislabel an
 * ordinary edit as one.
 */
export function callerOrigin(value: unknown): VersionOrigin {
  return value === 'restore' ? 'restore' : 'save'
}

/** Newest-first history for one template. */
export function listTemplateVersions(
  scope: TemplateScope,
  refId: string,
  limit = MAX_VERSIONS_PER_REF,
): TemplateVersionRow[] {
  return db
    .select()
    .from(morningReportTemplateVersions)
    .where(and(
      eq(morningReportTemplateVersions.scope, scope),
      eq(morningReportTemplateVersions.refId, refId),
    ))
    .orderBy(desc(morningReportTemplateVersions.id))
    .limit(limit)
    .all() as TemplateVersionRow[]
}

/** One version by id, for loading an older revision into the editor. */
export function getTemplateVersion(id: number): TemplateVersionRow | undefined {
  return db
    .select()
    .from(morningReportTemplateVersions)
    .where(eq(morningReportTemplateVersions.id, id))
    .get() as TemplateVersionRow | undefined
}
