/**
 * Single source of truth for "what is the wiki for".
 *
 * The OpenClaw memory-wiki plugin is global: one vault, one memory slot, one
 * embedding config per machine. Two features want it for different things —
 * the Second Brain (Agent knowledge base) and Customer Service (support agent
 * knowledge base). They can't both own the global config, so the user picks
 * ONE purpose and we apply a single coherent openclaw.json shape for it.
 *
 * `wiki.purpose` (SQLite settings) is the authoritative choice. Both the
 * second-brain setup flow and the customer-service flow resolve their config
 * through `applyPurposeToConfig` so they can never write contradictory values.
 *
 * Slot/plugin layout per purpose (validated on a live OpenClaw 2026.6.8):
 *   agent            → slot=memory-lancedb, lancedb ON (semantic recall + wiki
 *                      semantic search via backend "shared").
 *   customer-service → slot=memory-wiki (knowledge digest injected in prompt),
 *                      lancedb OFF — a non-slot memory plugin is disabled by
 *                      OpenClaw anyway, so there's no semantic-search benefit to
 *                      keeping it on. Wiki search is local/text; customer
 *                      profiles go through mem0. Semantic retrieval for a large
 *                      CS knowledge base would need slot=memory-lancedb, a
 *                      separate regime we don't default to.
 */

import { restartOpenclawGateway } from '@/lib/openclaw/restart-gateway'
import {
  chmodSync, chownSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync,
  readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from 'fs'
import { join, dirname } from 'path'
import { homedir } from 'os'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { db } from '@/lib/db'
import { settings } from '@/lib/schema'
import { eq } from 'drizzle-orm'
import { getServerEnv } from '@/lib/server-env'
import { gatewayRequest } from '@/lib/gateway-rpc'
import { allowPlugins } from '@/lib/plugins/allowlist'
import { extractJson, runOpenclaw } from '@/lib/openclaw/models-config'
import {
  ensurePluginConsented,
  realPluginProbe,
  type ConsentLog,
  type PluginProbe,
} from '@/lib/openclaw/plugin-consent'

const OPENCLAW_JSON = join(homedir(), '.openclaw', 'openclaw.json')
const WIKI_VAULT_PATH = '~/.openclaw/wiki/main'

export const PURPOSE_KEY = 'wiki.purpose'

export type WikiPurpose = 'agent' | 'customer-service'

export function isWikiPurpose(v: unknown): v is WikiPurpose {
  return v === 'agent' || v === 'customer-service'
}

// --- SQLite settings helpers ---

function getSetting(key: string): string | undefined {
  return db.select().from(settings).where(eq(settings.key, key)).all()[0]?.value
}

function setSetting(key: string, value: string): void {
  db.insert(settings)
    .values({ key, value })
    .onConflictDoUpdate({ target: settings.key, set: { value } })
    .run()
}

function readOpenclawJson(): Record<string, any> {
  if (!existsSync(OPENCLAW_JSON)) return {}
  return JSON.parse(readFileSync(OPENCLAW_JSON, 'utf-8'))
}

function stripRetiredWikiSettings(cfg: Record<string, any>): void {
  const wiki = cfg.plugins?.entries?.['memory-wiki']?.config
  if (wiki?.obsidian) delete wiki.obsidian.openAfterWrites
  if (wiki?.ingest) {
    delete wiki.ingest.maxConcurrentJobs
    delete wiki.ingest.allowUrlIngest
  }
  if (wiki?.render) delete wiki.render.preserveHumanBlocks
}

async function validateWikiConfig(path: string): Promise<void> {
  const { code, stdout, stderr } = await runOpenclaw(['config', 'validate', '--json'], undefined, {
    OPENCLAW_CONFIG_PATH: path,
    OPENCLAW_CONFIG_READONLY: '1',
  })
  let result: { valid?: boolean; issues?: { path?: string }[] }
  try {
    result = extractJson(stdout || stderr) as typeof result
  } catch {
    // An absent CLI, an unsupported subcommand or a timed-out check is unavailable.
    if ([124, 127, 128].includes(code) || /unknown (?:command|option)|too many arguments/i.test(stdout + stderr)) return
    throw new Error('無法取得 OpenClaw 設定驗證結果，請重試。')
  }
  if (result?.valid === true && code === 0) return
  const fields = result?.issues?.slice(0, 8).map(issue => issue.path).filter(Boolean).join(', ')
  throw new Error(`OpenClaw 拒絕知識庫設定${fields ? `（${fields}）` : ''}。請檢查 openclaw.json 的設定後重試。`)
}

/** Stage beside the configured path, where OpenClaw resolves relative includes. */
export async function updateWikiConfig(
  edit: (cfg: Record<string, any>) => void,
  { backupTag = 'wiki', ensurePlugins }: {
    backupTag?: string
    ensurePlugins?: (probe: PluginProbe) => Promise<void>
  } = {},
): Promise<{ config: Record<string, any>; configWrittenAt?: number }> {
  const dir = dirname(OPENCLAW_JSON)
  const resolveTarget = () => lstatSync(OPENCLAW_JSON, { throwIfNoEntry: false })
    ? realpathSync(OPENCLAW_JSON) : undefined
  const target = resolveTarget()
  const original = target === undefined ? undefined : readFileSync(target, 'utf8')
  let config = original === undefined ? {} : JSON.parse(original)
  const name = `.mcc-wiki-${randomUUID()}.json`
  const candidate = join(dir, name)
  let replacement = candidate
  const stage = () => writeFileSync(candidate, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 })
  const discard = (file: string) => {
    try { rmSync(file, { force: true }) } catch { /* Preserve the update result. */ }
  }
  mkdirSync(dir, { recursive: true })
  try {
    stripRetiredWikiSettings(config)
    await ensurePlugins?.({
      ...realPluginProbe,
      install: async (pkg) => {
        stage()
        await validateWikiConfig(candidate)
        const code = await realPluginProbe.install(pkg, candidate)
        if (code === 0) config = JSON.parse(readFileSync(candidate, 'utf8'))
        return code
      },
    })
    edit(config)
    stage()
    await validateWikiConfig(candidate)
    if (resolveTarget() !== target || (target !== undefined && readFileSync(target, 'utf8') !== original)) {
      throw new Error('openclaw.json 在檢查期間已變更，請重試。')
    }
    if (target !== undefined) {
      if (isDeepStrictEqual(config, JSON.parse(original!))) return { config }
      // Keep the rename on the target's filesystem even if the link crosses directories.
      if (dirname(target) !== realpathSync(dir)) {
        replacement = join(dirname(target), name)
        writeFileSync(replacement, readFileSync(candidate), { mode: 0o600, flag: 'wx' })
      }
      const { uid, gid, mode } = statSync(target)
      const staged = statSync(replacement)
      try {
        if (staged.uid !== uid || staged.gid !== gid) chownSync(replacement, uid, gid)
        chmodSync(replacement, mode & 0o7777)
        if ((statSync(replacement).mode & 0o7777) !== (mode & 0o7777)) throw new Error('chmod changed the requested mode')
      } catch (cause) {
        throw new Error('無法保留 openclaw.json 的擁有者或權限，設定未變更。', { cause })
      }
      const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
      copyFileSync(target, `${OPENCLAW_JSON}.bak.mcc-${backupTag}-${ts}`)
    } else {
      chmodSync(replacement, 0o600)
    }
    const configWrittenAt = Date.now()
    renameSync(replacement, target ?? OPENCLAW_JSON)
    return { config, configWrittenAt }
  } finally {
    discard(candidate)
    if (replacement !== candidate) discard(replacement)
    try {
      for (const file of readdirSync(dir)) {
        if (file.startsWith(`${name}.`)) discard(join(dir, file))
      }
    } catch { /* Candidate cleanup is best-effort. */ }
  }
}

/**
 * Apply the plugin config for a given purpose, in place, and return the config.
 *
 * Shared by setup.ts (Agent purpose) and the customer-service flow so the two
 * can never disagree on slot / lancedb / search settings. Preserves unrelated
 * keys (vault path, obsidian, ingest, render, embedding) so it's safe to call
 * over an existing config.
 */
export function applyPurposeToConfig(cfg: Record<string, any>, purpose: WikiPurpose): Record<string, any> {
  cfg.plugins ??= {}
  cfg.plugins.entries ??= {}
  cfg.plugins.slots ??= {}

  // Permit both memory plugins — but only extend an ALREADY-active allowlist.
  // Materialising one from an empty list would silently block Telegram and
  // every other unlisted plugin (see allowlist.ts). The plugins are enabled via
  // their entries regardless of the allowlist.
  allowPlugins(cfg, ['memory-lancedb', 'memory-wiki'])
  // If an allowlist is active, memory-lancedb-pro / memory-core must not sit in
  // it (they fight the slot). No-op on an inert (empty/absent) allowlist.
  if (Array.isArray(cfg.plugins.allow) && cfg.plugins.allow.length > 0) {
    cfg.plugins.allow = cfg.plugins.allow.filter(
      (id: string) => id !== 'memory-lancedb-pro' && id !== 'memory-core',
    )
  }

  // --- memory-lancedb: embedding base is identical; only auto-* differs. ---
  const prevLance = cfg.plugins.entries['memory-lancedb'] ?? {}
  const prevLanceCfg = prevLance.config ?? {}
  // memory-lancedb only does anything when it IS the active memory slot —
  // OpenClaw disables a non-slot memory plugin. So lancedb is enabled ONLY in
  // the agent purpose (where it's the slot, providing semantic recall + wiki
  // semantic search). In customer-service the slot is memory-wiki, so lancedb
  // can't contribute and is left disabled; the embedding config is preserved
  // for a clean switch back to agent. Customer memory goes through mem0.
  const lanceActive = purpose === 'agent'
  cfg.plugins.entries['memory-lancedb'] = {
    ...prevLance,
    enabled: lanceActive,
    config: {
      ...prevLanceCfg,
      embedding: {
        apiKey: 'ollama-no-key-needed',
        model: 'bge-m3',
        baseUrl: 'http://127.0.0.1:11434/v1',
        dimensions: 1024,
        ...(prevLanceCfg.embedding ?? {}),
      },
      dbPath: prevLanceCfg.dbPath ?? '~/.openclaw/memory/lancedb',
      autoCapture: lanceActive,
      autoRecall: lanceActive,
    },
  }

  // --- memory-wiki: same vault + render in both; search backend differs. ---
  //   agent            → backend "shared" leans on lancedb (the slot) for
  //                      semantic wiki search across wiki+memory.
  //   customer-service → backend "local", wiki-only text search (no lancedb to
  //                      lean on); the wiki knowledge digest is injected in the
  //                      agent's prompt because memory-wiki is the slot.
  const prevWiki = cfg.plugins.entries['memory-wiki'] ?? {}
  const prevWikiCfg = prevWiki.config ?? {}
  cfg.plugins.entries['memory-wiki'] = {
    ...prevWiki,
    enabled: true,
    config: {
      ...prevWikiCfg,
      vaultMode: prevWikiCfg.vaultMode ?? 'isolated',
      vault: { path: WIKI_VAULT_PATH, renderMode: 'obsidian', ...(prevWikiCfg.vault ?? {}) },
      obsidian: {
        enabled: true,
        useOfficialCli: true,
        vaultName: 'OpenClaw Wiki',
        ...(prevWikiCfg.obsidian ?? {}),
      },
      ingest: { autoCompile: true, ...(prevWikiCfg.ingest ?? {}) },
      search: lanceActive
        ? { backend: 'shared', corpus: 'all' }
        : { backend: 'local', corpus: 'wiki' },
      render: { createBacklinks: true, createDashboards: true, ...(prevWikiCfg.render ?? {}) },
    },
  }

  // The memory slot flips the agent's primary memory:
  //   agent            → lancedb is the live memory (semantic recall of everything)
  //   customer-service → wiki is the in-prompt knowledge supplement; customer
  //                      profiles live in mem0; lancedb is disabled (see above).
  cfg.plugins.slots.memory = purpose === 'agent' ? 'memory-lancedb' : 'memory-wiki'

  // Drop stale entries that fight the slot setting.
  delete cfg.plugins.entries['memory-lancedb-pro']
  delete cfg.plugins.entries['memory-core']

  stripRetiredWikiSettings(cfg)
  return cfg
}

/** Infer the purpose from an existing openclaw.json when no setting is stored. */
function inferPurpose(): WikiPurpose {
  try {
    const c = readOpenclawJson()
    if (c?.plugins?.slots?.memory === 'memory-wiki') return 'customer-service'
  } catch {
    /* fall through to default */
  }
  return 'agent'
}

/**
 * The current purpose. Reads the stored setting; if absent, infers from
 * openclaw.json (memory-wiki slot ⇒ customer-service, else agent) and persists
 * the inference so subsequent reads are stable.
 */
export function getPurpose(persist = true): WikiPurpose {
  const stored = getSetting(PURPOSE_KEY)
  if (isWikiPurpose(stored)) return stored
  const inferred = inferPurpose()
  if (persist) setSetting(PURPOSE_KEY, inferred)
  return inferred
}

/** OpenClaw redacts credential strings in config.get, including the embedding API key. */
function matchesPluginConfig(written: unknown, reported: unknown): boolean {
  if (isDeepStrictEqual(written, reported)) return true
  if (reported === '__OPENCLAW_REDACTED__') return typeof written === 'string'
  if (!written || !reported || typeof written !== 'object' || typeof reported !== 'object' ||
    Array.isArray(written) !== Array.isArray(reported)) return false
  const actual = reported as Record<string, unknown>
  const entries = Object.entries(written)
  return entries.length === Object.keys(actual).length &&
    entries.every(([key, value]) => Object.hasOwn(actual, key) && matchesPluginConfig(value, actual[key]))
}

type ConfigSnapshot = {
  valid?: boolean
  configRevisionHash?: string | null
  appliedConfigHash?: string | null
  sourceConfig?: { gateway?: { reload?: { mode?: string } }; plugins?: unknown }
}

async function waitForAppliedPurpose(config: Record<string, any>): Promise<boolean> {
  if (config.gateway?.reload?.mode === 'off') return false
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const snapshot = await Promise.race([
        gatewayRequest('config.get', {}) as Promise<ConfigSnapshot | null>,
        new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), deadline - Date.now()) }),
      ])
      // Older gateways lack the revision fields. A null revision on a supported
      // gateway can be transient, so keep polling while the candidate is valid.
      if (!snapshot || snapshot.valid === false ||
        snapshot.configRevisionHash === undefined || snapshot.appliedConfigHash === undefined ||
        snapshot.sourceConfig?.gateway?.reload?.mode === 'off') return false
      if (typeof snapshot.configRevisionHash === 'string' && snapshot.configRevisionHash &&
        snapshot.configRevisionHash === snapshot.appliedConfigHash &&
        matchesPluginConfig(config.plugins, snapshot.sourceConfig?.plugins)) return true
    } catch {
      return false
    } finally {
      clearTimeout(timer)
    }
    await new Promise<void>(resolve => setTimeout(resolve, Math.max(0, Math.min(500, deadline - Date.now()))))
  }
  return false
}

/** The EXTERNAL plugin a purpose needs before its config can be applied.
 *
 * memory-wiki ships with OpenClaw (stock:memory-wiki/index.js), so only the
 * agent purpose has anything to install. */
export function requiredExternalPlugin(
  purpose: WikiPurpose,
): { id: string; pkg: string } | null {
  return purpose === 'agent' ? { id: 'memory-lancedb', pkg: '@openclaw/memory-lancedb' } : null
}

/** Install + consent to the purpose's external plugin before anything enables
 * it in openclaw.json.
 *
 * Without this, applying the agent purpose writes
 * plugins.entries["memory-lancedb"].enabled = true and points
 * plugins.slots.memory at it, and OpenClaw 2026.8.1 then refuses to report the
 * gateway ready ("requires capability consent") and restart-loops. Returns 0
 * to continue; non-zero means the caller must NOT write the config. */
export async function ensurePurposePlugins(
  purpose: WikiPurpose,
  probe: PluginProbe = realPluginProbe,
  log: ConsentLog = () => {},
): Promise<number> {
  const required = requiredExternalPlugin(purpose)
  if (!required) return 0
  return ensurePluginConsented(required.id, required.pkg, probe, log)
}

export async function setPurpose(purpose: WikiPurpose): Promise<{
  output: string
  application: 'hot-applied' | 'restarted'
}> {
  if (!existsSync(OPENCLAW_JSON)) throw new Error('openclaw.json missing — run the wiki install wizard first')

  // Consent must precede the write so hot reload and a fallback restart can
  // both activate the external plugin.
  const { config, configWrittenAt } = await updateWikiConfig(cfg => {
    applyPurposeToConfig(cfg, purpose)
    // memory.backend is a legacy key.
    if (cfg.memory && typeof cfg.memory === 'object' && 'backend' in cfg.memory) {
      delete cfg.memory.backend
      if (Object.keys(cfg.memory).length === 0) delete cfg.memory
    }
  }, {
    backupTag: 'purpose',
    ensurePlugins: async probe => {
      const notes: string[] = []
      const consent = await ensurePurposePlugins(purpose, probe, (_s, t) => notes.push(t))
      if (consent !== 0) {
        throw new Error(`無法啟用 ${requiredExternalPlugin(purpose)?.id}（capability consent 失敗）。\n${notes.join('\n')}`)
      }
    },
  })
  setSetting(PURPOSE_KEY, purpose)

  const output = `wiki.purpose = ${purpose}; openclaw.json updated\n`
  if (await waitForAppliedPurpose(config)) return { output, application: 'hot-applied' }

  const restart = await restartOpenclawGateway({ timeout: 60_000, env: getServerEnv(), configWrittenAt })
  return { output: output + (restart.stdout || '') + (restart.stderr || ''), application: 'restarted' }
}
