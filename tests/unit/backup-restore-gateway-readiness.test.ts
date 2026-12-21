import { afterEach, expect, it, vi } from 'vitest'
import { waitForAgentDatabases } from '@/lib/backup/restore-gateway-readiness'

const url = 'http://127.0.0.1:18789'

afterEach(() => vi.unstubAllGlobals())

it('回報已故障的 agent，保留其名稱', async () => {
  const fetch = vi.fn(async () => Response.json({ ready: false, failing: ['agent-database:main'] }, { status: 503 }))
  vi.stubGlobal('fetch', fetch)
  await expect(waitForAgentDatabases(url, 1000, vi.fn())).resolves.toEqual(['agent-database:main'])
  expect(fetch.mock.calls[0]).toEqual([new URL('/readyz', url), expect.anything()])
})

it.each([
  { ready: false, coreReady: false, failing: ['agent-database-inspection'] },
  { ready: false, failing: ['agent-database:main'], agentDatabases: [{ agentId: 'main', code: 'agent-database-inspection-pending' }] },
])('資料庫仍在啟動時等到逾時並留下警告（$failing）', async (body) => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json(body, { status: 503 })))
  const log = vi.fn()
  await expect(waitForAgentDatabases(url, 40, log)).resolves.toEqual([])
  expect(log).toHaveBeenCalledWith('stderr', expect.stringContaining('尚未確認 agent 資料庫可用'))
})

it.each([true, undefined])('僅有 channel 故障時記錄並放行（coreReady=$0）', async (coreReady) => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ready: false, coreReady, failing: ['telegram'] }, { status: 503 })))
  const log = vi.fn()
  await expect(waitForAgentDatabases(url, 1000, log)).resolves.toEqual([])
  expect(log.mock.calls).toEqual([['system', expect.stringContaining('telegram')]])
})

it.each([new Response('not found', { status: 404 }), Response.json({ ready: false }, { status: 503 })])(
  '舊版未提供 readiness 明細時沿用原檢查結果（$status）', async (response) => {
    vi.stubGlobal('fetch', vi.fn(async () => response))
    const log = vi.fn()
    await expect(waitForAgentDatabases(url, 1000, log)).resolves.toEqual([])
    expect(log).not.toHaveBeenCalled()
  },
)
