import Database from 'better-sqlite3'
import { and, eq } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/better-sqlite3'
import * as schema from './schema'
import path from 'path'
import os from 'os'
import fs from 'fs'
import { applyPendingDbRestoreOnce } from './backup/pending-db-restore'
import { reconcileStaleBackupLogs } from './backup/reconcile'
import { runBackupSecretsCleanup } from './backup/secrets'
import { registerDbConnection } from './db-close'
import { loadTemplate } from './morning-report/template-files'
import { hashTemplateContent, writeTemplateVersion } from './morning-report/template-version-store'

export { closeDb } from './db-close'

const DB_DIR = path.join(os.homedir(), '.mission-control')
export const DB_PATH = path.join(DB_DIR, 'db.sqlite')

if (!fs.existsSync(DB_DIR)) {
  fs.mkdirSync(DB_DIR, { recursive: true })
}

// 測試行程絕不可替換或改動開發者的真實 DB（多個單元測試會間接 import 本檔並開啟真實 db.sqlite）
// applyPendingDbRestoreOnce 本身不丟錯；外層 try 是最後一道保險：模組載入時丟錯會讓 MCC 開機 crash-loop
let restoreResult: ReturnType<typeof applyPendingDbRestoreOnce> = 'none'
try {
  restoreResult = process.env.VITEST ? 'none' : applyPendingDbRestoreOnce(DB_PATH)
} catch (err) {
  console.error('[Backup] pending MCC database restore check failed; keeping current database:', err)
}
if (restoreResult === 'applied') {
  console.log('[Backup] restored MCC database applied from backup')
} else if (restoreResult === 'rejected') {
  console.error('[Backup] pending MCC database restore was rejected (expired or failed integrity check); keeping current database')
} else if (restoreResult === 'error') {
  console.error(fs.existsSync(DB_PATH)
    ? '[Backup] pending MCC database restore failed; moved aside and keeping current database (see last-db-restore.json)'
    : '[Backup] pending MCC database restore failed AND the database file is missing; starting with an EMPTY database. Your data is in a db.sqlite.pre-restore-* file (see last-db-restore.json)')
}

const sqlite = new Database(DB_PATH)
sqlite.pragma('journal_mode = WAL')
sqlite.pragma('foreign_keys = ON')
// 關機時由 closeDb() 關閉（server.ts 的 gracefulShutdown），否則 WAL 永遠不會 checkpoint
registerDbConnection(sqlite)

export const db = drizzle(sqlite, { schema })

// SHA-256 of the exact bundled social.md bytes from 40933ed and c8fff81.
const previousSocialDefaults = new Set([
  'c79e71e2b4d0e70d6f42a6a1e7c1ff3ba5aa76a7ba409ff122a38d925077e205',
  '5eb7a7f82d9067f871c2a22280eae0eda0067124d36d9a317697aa34a4868c73',
])

function migrateSocialTemplate() {
  const topics = schema.morningReportTopics
  const social = eq(topics.id, 'social')
  const previous = db.select({ template: topics.template }).from(topics).where(social).get()?.template
  if (!previous || !previousSocialDefaults.has(hashTemplateContent(previous))) return

  const content = loadTemplate('social.md')
  if (content === previous) return

  db.transaction(tx => {
    const { changes } = tx.update(topics).set({ template: content })
      .where(and(social, eq(topics.template, previous))).run()
    if (changes > 0) {
      writeTemplateVersion(tx, { scope: 'topic', refId: 'social', content, previous })
    }
  })
}

// Run migrations on startup
export function initDb() {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      description TEXT,
      status TEXT NOT NULL DEFAULT 'todo',
      priority TEXT NOT NULL DEFAULT 'medium',
      assignee TEXT,
      project TEXT,
      due_date TEXT,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      updated_at INTEGER NOT NULL DEFAULT (unixepoch())
    );

    CREATE TABLE IF NOT EXISTS content_items (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      platform TEXT,
      stage TEXT NOT NULL DEFAULT 'idea',
      script TEXT,
      notes TEXT,
      scheduled_date TEXT,
      status TEXT NOT NULL DEFAULT 'draft',
      external_link TEXT,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      updated_at INTEGER NOT NULL DEFAULT (unixepoch())
    );

    CREATE TABLE IF NOT EXISTS contacts (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      role TEXT,
      handle TEXT,
      timezone TEXT,
      compensation TEXT,
      notes TEXT,
      category TEXT NOT NULL DEFAULT 'external',
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      updated_at INTEGER NOT NULL DEFAULT (unixepoch())
    );

    CREATE TABLE IF NOT EXISTS calendar_events (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      description TEXT,
      start_time TEXT NOT NULL,
      end_time TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'task',
      google_event_id TEXT,
      google_calendar_id TEXT,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      updated_at INTEGER NOT NULL DEFAULT (unixepoch())
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at INTEGER NOT NULL DEFAULT (unixepoch())
    );

    CREATE TABLE IF NOT EXISTS morning_report_topics (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL DEFAULT (unixepoch())
    );
  `)

  // Expand morning_report_topics with new columns
  const alterStatements = [
    `ALTER TABLE morning_report_topics ADD COLUMN emoji TEXT DEFAULT '📰'`,
    `ALTER TABLE morning_report_topics ADD COLUMN template TEXT DEFAULT ''`,
    `ALTER TABLE morning_report_topics ADD COLUMN cron_time TEXT DEFAULT '0 8'`,
    `ALTER TABLE morning_report_topics ADD COLUMN timeout_seconds INTEGER DEFAULT 600`,
    `ALTER TABLE morning_report_topics ADD COLUMN output_filename TEXT DEFAULT ''`,
    `ALTER TABLE morning_report_topics ADD COLUMN updated_at INTEGER DEFAULT 0`,
    `ALTER TABLE morning_report_topics ADD COLUMN model TEXT DEFAULT ''`,
    `ALTER TABLE morning_report_topics ADD COLUMN delivery_mode TEXT DEFAULT 'none'`,
    // JSON array of news_feeds ids, matching how backup_jobs.source_ids models
    // the same many-to-many rather than introducing a join table.
    `ALTER TABLE morning_report_topics ADD COLUMN feed_ids TEXT NOT NULL DEFAULT '[]'`,
    // 'search' keeps the existing behaviour, so upgrading changes nothing
    // until a topic is deliberately switched over.
    `ALTER TABLE morning_report_topics ADD COLUMN source_mode TEXT NOT NULL DEFAULT 'search'`,
  ]
  for (const stmt of alterStatements) {
    try { sqlite.exec(stmt) } catch (err: any) {
      if (!err.message?.includes('duplicate column') && !err.message?.includes('already exists')) {
        console.warn(`Migration warning: ${stmt}`, err.message)
      }
    }
  }

  // Create new morning report tables
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS morning_report_config (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS morning_report_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      date TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      started_at INTEGER,
      completed_at INTEGER,
      error TEXT
    );

    CREATE TABLE IF NOT EXISTS morning_report_run_topics (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id INTEGER NOT NULL,
      topic_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      started_at INTEGER,
      completed_at INTEGER,
      output_path TEXT
    );

    CREATE TABLE IF NOT EXISTS morning_report_format_template (
      id INTEGER PRIMARY KEY DEFAULT 1,
      content TEXT NOT NULL DEFAULT '',
      updated_at INTEGER DEFAULT (unixepoch())
    );

    CREATE TABLE IF NOT EXISTS cs_conversations (
      user_id TEXT PRIMARY KEY,
      display_name TEXT,
      picture_url TEXT,
      language TEXT,
      last_message_at INTEGER,
      last_message_preview TEXT,
      last_direction TEXT,
      profile_fetched_at INTEGER,
      created_at INTEGER DEFAULT (unixepoch())
    );
    CREATE INDEX IF NOT EXISTS idx_cs_conv_last ON cs_conversations(last_message_at DESC);

    CREATE TABLE IF NOT EXISTS cs_messages (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      direction TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'text',
      text TEXT,
      payload TEXT,
      line_message_id TEXT,
      operator_id TEXT,
      created_at INTEGER DEFAULT (unixepoch())
    );
    CREATE INDEX IF NOT EXISTS idx_cs_msg_user_created ON cs_messages(user_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS cs_agent_pause (
      user_id TEXT PRIMARY KEY,
      paused_at INTEGER NOT NULL,
      resume_at INTEGER NOT NULL,
      operator_id TEXT
    );

    CREATE TABLE IF NOT EXISTS cs_outbound_filter_hits (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      channel_id TEXT,
      mode TEXT NOT NULL,
      outcome TEXT NOT NULL,
      rule_ids TEXT NOT NULL,
      matches TEXT NOT NULL,
      original_text TEXT NOT NULL,
      proposed_text TEXT,
      created_at INTEGER DEFAULT (unixepoch())
    );
    CREATE INDEX IF NOT EXISTS idx_cs_filter_hits_created ON cs_outbound_filter_hits(created_at DESC);

    CREATE TABLE IF NOT EXISTS notifications (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      severity TEXT NOT NULL DEFAULT 'info',
      title TEXT NOT NULL,
      body TEXT,
      link TEXT,
      dedup_key TEXT,
      created_at INTEGER DEFAULT (unixepoch()),
      read_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_notif_created ON notifications(created_at DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_notif_dedup ON notifications(dedup_key) WHERE dedup_key IS NOT NULL AND read_at IS NULL;

    CREATE TABLE IF NOT EXISTS morning_report_template_versions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scope TEXT NOT NULL,
      ref_id TEXT NOT NULL,
      content TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      origin TEXT NOT NULL DEFAULT 'save',
      note TEXT,
      created_at INTEGER NOT NULL DEFAULT (unixepoch())
    );
    -- Every read is "newest N for this ref", and the dedupe check reads just
    -- the newest row, so this ordering serves both.
    CREATE INDEX IF NOT EXISTS idx_tpl_ver_ref
      ON morning_report_template_versions(scope, ref_id, created_at DESC, id DESC);

    CREATE TABLE IF NOT EXISTS news_articles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      url_hash TEXT NOT NULL UNIQUE,
      url TEXT NOT NULL,
      raw_url TEXT,
      host TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      snippet TEXT DEFAULT '',
      simhash TEXT,
      source TEXT NOT NULL DEFAULT 'report',
      feed_id TEXT,
      published_at INTEGER,
      fetched_at INTEGER NOT NULL DEFAULT (unixepoch()),
      used_in_report TEXT
    );
    -- "URLs cited in the last N days" is the hot read; the partial index keeps
    -- it off the candidate rows, which will outnumber cited ones.
    CREATE INDEX IF NOT EXISTS idx_news_used
      ON news_articles(used_in_report) WHERE used_in_report IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_news_feed_fetched ON news_articles(feed_id, fetched_at DESC);

    CREATE TABLE IF NOT EXISTS news_feeds (
      id TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      url TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      last_fetched_at INTEGER,
      last_status TEXT,
      last_error TEXT,
      last_item_count INTEGER DEFAULT 0,
      created_at INTEGER NOT NULL DEFAULT (unixepoch())
    );
  `)

  // Create backup tables
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS backup_destinations (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      type TEXT NOT NULL,
      config TEXT NOT NULL DEFAULT '{}',
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      updated_at INTEGER NOT NULL DEFAULT (unixepoch())
    );

    CREATE TABLE IF NOT EXISTS backup_sources (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      path TEXT NOT NULL,
      description TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      updated_at INTEGER NOT NULL DEFAULT (unixepoch())
    );

    CREATE TABLE IF NOT EXISTS backup_schedules (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      type TEXT NOT NULL,
      config TEXT NOT NULL DEFAULT '{}',
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      updated_at INTEGER NOT NULL DEFAULT (unixepoch())
    );

    CREATE TABLE IF NOT EXISTS backup_jobs (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      destination_id TEXT NOT NULL,
      schedule_id TEXT NOT NULL,
      retain_count INTEGER NOT NULL DEFAULT 7,
      source_ids TEXT NOT NULL DEFAULT '[]',
      include_openclaw INTEGER NOT NULL DEFAULT 1,
      enabled INTEGER NOT NULL DEFAULT 1,
      cron_job_id TEXT,
      model TEXT,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      updated_at INTEGER NOT NULL DEFAULT (unixepoch())
    );

    CREATE TABLE IF NOT EXISTS backup_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      started_at INTEGER NOT NULL DEFAULT (unixepoch()),
      completed_at INTEGER,
      file_size INTEGER,
      file_path TEXT,
      destination TEXT,
      notes TEXT,
      error TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_backup_logs_job_id ON backup_logs(job_id);
  `)

  // Migrate backup_jobs: add include_openclaw column
  try {
    sqlite.exec(`ALTER TABLE backup_jobs ADD COLUMN include_openclaw INTEGER NOT NULL DEFAULT 1`)
  } catch (err: any) {
    if (!err.message?.includes('duplicate column') && !err.message?.includes('already exists')) {
      console.warn('Migration warning: backup_jobs include_openclaw', err.message)
    }
  }

  // Migrate backup_logs: add extra_file_paths column
  try {
    sqlite.exec(`ALTER TABLE backup_logs ADD COLUMN extra_file_paths TEXT`)
  } catch (err: any) {
    if (!err.message?.includes('duplicate column') && !err.message?.includes('already exists')) {
      console.warn('Migration warning: backup_logs extra_file_paths', err.message)
    }
  }

  // M7：v0.4.0／0.4.1 的 FTP 上傳失敗會把 `--user 帳:密` 寫進 backup_logs.error 與 backup-run job log；
  // 一次性遮罩（旗標記在 settings；每個行程最多嘗試一次；錯誤只記 log）。測試行程不可改開發者的真實資料。
  const gs = globalThis as unknown as { __mccBackupSecretsCleaned?: boolean }
  if (!gs.__mccBackupSecretsCleaned && !process.env.VITEST) {
    gs.__mccBackupSecretsCleaned = true
    runBackupSecretsCleanup(sqlite)
  }

  // Default upgrade manifest URL — fresh installs poll GitHub raw for the
  // public release-manifest.json. Users can override via the settings UI or
  // the UPGRADE_MANIFEST_URL env var.
  sqlite
    .prepare(`INSERT OR IGNORE INTO settings (key, value) VALUES ('upgrade.manifestUrl', ?)`)
    .run('https://raw.githubusercontent.com/YJ-Software/mission-control-center/main/release-manifest.json')

  // Seed a default local backup destination on first run so the /backup page
  // has something usable immediately. Only runs when the table is completely
  // empty — once the user has ≥1 destination (even after deleting this one),
  // we don't re-create it.
  const destCount = sqlite.prepare('SELECT COUNT(*) AS n FROM backup_destinations').get() as { n: number }
  if (destCount.n === 0) {
    sqlite.prepare(`
      INSERT INTO backup_destinations (id, name, type, config, enabled)
      VALUES ('local-default', ?, 'local', ?, 1)
    `).run('Local (~/backup)', JSON.stringify({ path: '~/backup' }))
  }

  // Seed default morning report topics
  const topicSeeds = [
    { id: 'ai', name: 'AI 科技新聞', emoji: '🤖', sortOrder: 0, cronTime: '0 8', timeout: 600, output: 'morning-report-ai-${TODAY}.md' },
    { id: 'stocks', name: '科技股/產業脈動', emoji: '📈', sortOrder: 1, cronTime: '3 8', timeout: 600, output: 'morning-report-stocks-${TODAY}.md' },
    { id: 'crypto', name: '加密貨幣 + 貴金屬', emoji: '🪙', sortOrder: 2, cronTime: '6 8', timeout: 600, output: 'morning-report-crypto-${TODAY}.md' },
    { id: 'social', name: '社群熱點（X/Reddit/HN）', emoji: '🐦', sortOrder: 3, cronTime: '9 8', timeout: 600, output: 'morning-report-social-${TODAY}.md' },
    { id: 'arxiv', name: '論文 + 新品（arXiv/PH）', emoji: '📄', sortOrder: 4, cronTime: '12 8', timeout: 600, output: 'morning-report-arxiv-${TODAY}.md' },
    { id: 'geo', name: '地緣政治 + 天氣 + 頭條', emoji: '⚔️', sortOrder: 5, cronTime: '15 8', timeout: 600, output: 'morning-report-geo-${TODAY}.md' },
  ]
  const upsertTopic = sqlite.prepare(`
    INSERT OR IGNORE INTO morning_report_topics (id, name, emoji, enabled, sort_order, cron_time, timeout_seconds, output_filename, created_at, updated_at)
    VALUES (?, ?, ?, 1, ?, ?, ?, ?, (unixepoch()), (unixepoch()))
  `)
  for (const t of topicSeeds) {
    upsertTopic.run(t.id, t.name, t.emoji, t.sortOrder, t.cronTime, t.timeout, t.output)
  }
  migrateSocialTemplate()

  // Seed default morning report config
  const defaultConfigs = [
    ['publicDir', path.join(os.homedir(), 'morning-report/public')],
    ['obsidianDir', ''],
    ['reportBaseUrl', 'https://morning.gbox.tw'],
    ['ttsVoice', 'zh-TW-HsiaoChenNeural'],
    ['ttsEngine', 'edge-tts'],
    ['language', '繁體中文'],
    ['cronModel', ''],
    ['podcastModel', ''],
  ]
  const insertConfig = sqlite.prepare('INSERT OR IGNORE INTO morning_report_config (key, value) VALUES (?, ?)')
  for (const [key, value] of defaultConfigs) {
    insertConfig.run(key, value)
  }

  // 每個行程只做一次：此時 pending DB restore 已套用、沒有備份在跑，殘留的 processing 一定是孤兒
  const g = globalThis as unknown as { __mccBackupLogsReconciled?: boolean }
  if (!g.__mccBackupLogsReconciled && !process.env.VITEST) {
    g.__mccBackupLogsReconciled = true
    try {
      reconcileStaleBackupLogs(db)
    } catch (err) {
      console.warn('[Backup] reconcile stale backup_logs failed:', (err as Error).message)
    }
  }
}
