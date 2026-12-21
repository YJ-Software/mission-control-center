import { gatewayMock } from './helpers/offline-owner-mocks'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { runOpenclaw } from '@/lib/openclaw/models-config'
import { realPluginProbe } from '@/lib/openclaw/plugin-consent'
import { restartOpenclawGateway } from '@/lib/openclaw/restart-gateway'

const mocks = vi.hoisted(() => ({
  home: '',
  saveSetting: vi.fn(),
}))

vi.mock('os', async importOriginal => ({
  ...await importOriginal<typeof import('os')>(),
  homedir: () => mocks.home,
}))
vi.mock('@/lib/db', () => ({
  db: {
    insert: () => ({
      values: (value: unknown) => ({
        onConflictDoUpdate: () => ({ run: () => mocks.saveSetting(value) }),
      }),
    }),
  },
}))
vi.mock('@/lib/openclaw/restart-gateway', () => ({
  restartOpenclawGateway: vi.fn(),
}))
vi.mock('@/lib/openclaw/models-config', async importOriginal => ({
  ...await importOriginal<typeof import('@/lib/openclaw/models-config')>(),
  runOpenclaw: vi.fn(),
}))
vi.mock('@/lib/openclaw/plugin-consent', async importOriginal => ({
  ...await importOriginal<typeof import('@/lib/openclaw/plugin-consent')>(),
  realPluginProbe: { listed: vi.fn(), available: vi.fn(), install: vi.fn() },
}))

let configPath: string
let setPurpose: typeof import('@/lib/wiki/purpose').setPurpose
let applyPurposeToConfig: typeof import('@/lib/wiki/purpose').applyPurposeToConfig

beforeAll(async () => {
  mocks.home = mkdtempSync(path.join(tmpdir(), 'mcc-wiki-purpose-'))
  configPath = path.join(mocks.home, '.openclaw', 'openclaw.json')
  mkdirSync(path.dirname(configPath))
  ;({ applyPurposeToConfig, setPurpose } = await import('@/lib/wiki/purpose'))
})

beforeEach(() => {
  writeFileSync(configPath, JSON.stringify({ plugins: { slots: { memory: 'memory-lancedb' } } }))
  gatewayMock.mockReset()
  mocks.saveSetting.mockClear()
  vi.mocked(runOpenclaw).mockReset()
  vi.mocked(runOpenclaw).mockResolvedValue({ code: 0, stdout: '{"valid":true}', stderr: '' })
  vi.mocked(realPluginProbe.listed).mockResolvedValue(true)
  vi.mocked(restartOpenclawGateway).mockReset()
  vi.mocked(restartOpenclawGateway).mockResolvedValue({ stdout: 'restarted\n', stderr: '' })
})

afterEach(() => vi.useRealTimers())
afterAll(() => rmSync(mocks.home, { recursive: true, force: true }))

function snapshot(appliedConfigHash = 'new', memorySlot = 'memory-wiki') {
  const sourceConfig = JSON.parse(readFileSync(configPath, 'utf8'))
  sourceConfig.plugins.slots.memory = memorySlot
  sourceConfig.plugins.entries['memory-lancedb'].config.embedding.apiKey = '__OPENCLAW_REDACTED__'
  return { valid: true, configRevisionHash: 'new', appliedConfigHash, sourceConfig }
}

describe('setPurpose', () => {
  it('omits retired defaults and strips only the retired keys from existing wiki settings', () => {
    const fresh = applyPurposeToConfig({}, 'agent').plugins.entries['memory-wiki'].config
    expect(fresh.obsidian).not.toHaveProperty('openAfterWrites')
    expect(fresh.ingest).toEqual({ autoCompile: true })
    expect(fresh.render).not.toHaveProperty('preserveHumanBlocks')

    const existing = {
      obsidian: { openAfterWrites: true, enabled: false, vaultName: 'Custom' },
      ingest: { maxConcurrentJobs: 3, allowUrlIngest: false, autoCompile: false },
      render: { preserveHumanBlocks: false, createBacklinks: false, createDashboards: false },
      vault: { path: '~/notes', scope: 'agent' },
    }
    const cfg = { plugins: { entries: { 'memory-wiki': { config: existing } } } }
    const updated = applyPurposeToConfig(cfg, 'customer-service').plugins.entries['memory-wiki'].config
    expect(updated.obsidian).toEqual({ useOfficialCli: true, enabled: false, vaultName: 'Custom' })
    expect(updated.ingest).toEqual({ autoCompile: false })
    expect(updated.render).toEqual({ createBacklinks: false, createDashboards: false })
    expect(updated.vault).toMatchObject({ path: '~/notes', scope: 'agent' })
  })

  it('refuses an invalid candidate before saving the config or purpose or touching the gateway', async () => {
    const old = readFileSync(configPath, 'utf8')
    vi.mocked(runOpenclaw).mockImplementation(async (_args, _timeout, env) => {
      expect(env?.OPENCLAW_CONFIG_PATH).not.toBe(configPath)
      expect(JSON.parse(readFileSync(env!.OPENCLAW_CONFIG_PATH!, 'utf8')).plugins.slots.memory).toBe('memory-wiki')
      expect(readFileSync(configPath, 'utf8')).toBe(old)
      expect(mocks.saveSetting).not.toHaveBeenCalled()
      return { code: 1, stdout: '{"valid":false,"issues":[{"path":"plugins.entries.memory-wiki.config.vault"}]}', stderr: '' }
    })
    await expect(setPurpose('customer-service')).rejects.toThrow('plugins.entries.memory-wiki.config.vault')
    expect(readFileSync(configPath, 'utf8')).toBe(old)
    expect(readdirSync(path.dirname(configPath))).toEqual(['openclaw.json'])
    expect(mocks.saveSetting).not.toHaveBeenCalled()
    expect(gatewayMock).not.toHaveBeenCalled()
    expect(restartOpenclawGateway).not.toHaveBeenCalled()
  })

  it('keeps writes from first-time plugin consent in the candidate until validation succeeds', async () => {
    const old = readFileSync(configPath, 'utf8')
    vi.mocked(realPluginProbe.listed).mockResolvedValueOnce(false)
    vi.mocked(realPluginProbe.available).mockResolvedValueOnce(true)
    vi.mocked(realPluginProbe.install).mockImplementationOnce(async (_pkg, candidate) => {
      expect(candidate).toBeDefined()
      expect(candidate).not.toBe(configPath)
      const cfg = JSON.parse(readFileSync(candidate!, 'utf8'))
      cfg.plugins.installs = { 'memory-lancedb': { source: 'npm' } }
      writeFileSync(candidate!, JSON.stringify(cfg))
      return 0
    })
    vi.mocked(runOpenclaw).mockImplementationOnce(async (_args, _timeout, env) => {
      const cfg = JSON.parse(readFileSync(env!.OPENCLAW_CONFIG_PATH!, 'utf8'))
      expect(cfg.plugins.installs).toHaveProperty('memory-lancedb')
      expect(readFileSync(configPath, 'utf8')).toBe(old)
      return { code: 1, stdout: '{"valid":false}', stderr: '' }
    })
    await expect(setPurpose('agent')).rejects.toThrow('OpenClaw 拒絕知識庫設定')
    expect(readFileSync(configPath, 'utf8')).toBe(old)
    expect(mocks.saveSetting).not.toHaveBeenCalled()
    expect(restartOpenclawGateway).not.toHaveBeenCalled()
  })

  it.each([127, 1])('can switch when config validation is unavailable (exit %s)', async code => {
    vi.mocked(runOpenclaw).mockResolvedValue({ code, stdout: '', stderr: 'unknown command' })
    await expect(setPurpose('customer-service')).resolves.toMatchObject({ application: 'restarted' })
    expect(runOpenclaw).toHaveBeenCalledOnce()
    expect(mocks.saveSetting).toHaveBeenCalledOnce()
  })

  it('reports a failed gateway restart after committing the config', async () => {
    vi.mocked(restartOpenclawGateway).mockRejectedValue(new Error('gateway readiness timed out'))
    await expect(setPurpose('customer-service')).rejects.toThrow('gateway readiness timed out')
    expect(JSON.parse(readFileSync(configPath, 'utf8')).plugins.slots.memory).toBe('memory-wiki')
  })

  it('waits for the desired plugin block and its applied revision before returning without a restart', async () => {
    vi.useFakeTimers()
    gatewayMock
      .mockImplementationOnce(async () => snapshot('new', 'memory-lancedb'))
      .mockImplementationOnce(async () => snapshot('old'))
      .mockImplementationOnce(async () => snapshot())

    const apply = setPurpose('customer-service')
    await vi.advanceTimersByTimeAsync(1_000)
    await expect(apply).resolves.toMatchObject({ application: 'hot-applied' })
    expect(gatewayMock).toHaveBeenCalledTimes(3)
    expect(gatewayMock).toHaveBeenCalledWith('config.get', {})
    expect(mocks.saveSetting).toHaveBeenCalledWith({ key: 'wiki.purpose', value: 'customer-service' })
    expect(restartOpenclawGateway).not.toHaveBeenCalled()
  })

  it('restarts through the barrier on a legacy snapshot without revision fields', async () => {
    vi.useFakeTimers()
    gatewayMock.mockResolvedValue({ valid: true, config: {} })
    await expect(setPurpose('customer-service')).resolves.toMatchObject({ application: 'restarted' })
    expect(gatewayMock).toHaveBeenCalledOnce()
    expect(restartOpenclawGateway).toHaveBeenCalledWith(expect.objectContaining({
      configWrittenAt: Date.now(),
    }))
  })

  it('falls back when reload is off', async () => {
    writeFileSync(configPath, JSON.stringify({ gateway: { reload: { mode: 'off' } } }))
    await expect(setPurpose('customer-service')).resolves.toMatchObject({ application: 'restarted' })
    expect(gatewayMock).not.toHaveBeenCalled()
    expect(restartOpenclawGateway).toHaveBeenCalledOnce()
  })

  it('falls back at the deadline even when the last RPC never resolves', async () => {
    vi.useFakeTimers()
    gatewayMock.mockImplementationOnce(async () => snapshot('old'))
    gatewayMock.mockImplementationOnce(() => new Promise(() => {}))
    const apply = setPurpose('customer-service')
    await vi.advanceTimersByTimeAsync(29_999)
    expect(restartOpenclawGateway).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    await expect(apply).resolves.toMatchObject({ application: 'restarted' })
  })
})
