import { afterEach, expect, it, vi } from 'vitest'
import { waitForAgentDatabases } from '@/lib/backup/restore-gateway-readiness'

const url = 'http://127.0.0.1:18789'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it('回報已故障的 agent，保留其名稱', async () => {
  const fetch = vi.fn(async () => Response.json({ ready: false, failing: ['agent-database:main'],
    agentDatabases: [{ agentId: 'main', code: 'agent-database-ownership-mismatch' }],
  }, { status: 503 }))
  vi.stubGlobal('fetch', fetch)
  await expect(waitForAgentDatabases(url, 1000, vi.fn())).resolves.toEqual(['agent-database:main'])
  expect(fetch.mock.calls[0]).toEqual([new URL('/readyz', url), expect.anything()])
})

it.each(['agent-database-inspection-failed', undefined])('持續故障滿 30 秒才回報 agent（code=$0）', async (code) => {
  vi.useFakeTimers()
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ready: false, failing: ['agent-database:main'],
    agentDatabases: code ? [{ agentId: 'main', code }] : undefined,
  }, { status: 503 })))
  const done = vi.fn()
  const check = waitForAgentDatabases(url, 40_000, vi.fn()).then(done)
  await vi.advanceTimersByTimeAsync(29_000)
  expect(done).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1000)
  await check
  expect(done).toHaveBeenCalledWith(['agent-database:main'])
})

it('個別 agent 的待檢查狀態會中斷連續故障計時', async () => {
  vi.useFakeTimers()
  let code = 'agent-database-inspection-failed'
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ready: false, failing: ['agent-database:main'],
    agentDatabases: [{ agentId: 'main', code }],
  }, { status: 503 })))
  const log = vi.fn()
  const check = waitForAgentDatabases(url, 45_000, log)
  await vi.advanceTimersByTimeAsync(20_000)
  code = 'agent-database-inspection-pending'
  await vi.advanceTimersByTimeAsync(1000)
  code = 'agent-database-inspection-failed'
  await vi.advanceTimersByTimeAsync(24_000)
  await expect(check).resolves.toEqual([])
  expect(log).toHaveBeenCalledWith('stderr', expect.stringContaining('逾時'))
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
