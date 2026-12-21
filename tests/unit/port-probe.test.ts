import { createServer, connect, type AddressInfo, type Server } from 'net'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { probeBindError } from '@/lib/port-probe'

const open: Server[] = []
const listen = (port: number) => new Promise<number>((resolve, reject) => {
  const s = createServer()
  open.push(s)
  s.on('error', reject)
  s.listen(port, '127.0.0.1', () => resolve((s.address() as AddressInfo).port))
})
const closeAll = () => Promise.all(open.splice(0).map((s) => new Promise((r) => s.close(r))))
afterEach(async () => { vi.restoreAllMocks(); await closeAll() })

describe('probeBindError', () => {
  it('埠被佔用：回傳錯誤碼', async () => {
    const port = await listen(0)
    expect(await probeBindError('127.0.0.1', port)).toBe('EADDRINUSE')
  })

  it('埠可用：回傳 null，且探測後立刻能再監聽', async () => {
    const port = await listen(0)
    await closeAll()
    expect(await probeBindError('127.0.0.1', port)).toBeNull()
    await expect(listen(port)).resolves.toBe(port)
  })

  it('探測期間有人連進來也會釋放埠，不會卡住', async () => {
    const port = await listen(0)
    await closeAll()
    const done = probeBindError('127.0.0.1', port)
    const client = connect(port, '127.0.0.1')
    client.on('error', () => {})
    expect(await done).toBeNull()
    await expect(listen(port)).resolves.toBe(port)
    client.destroy()
  })

  it('探測本身出問題（同步丟錯或遲遲沒有結果）視為可用，不擋啟動', async () => {
    expect(await probeBindError('127.0.0.1', NaN)).toBeNull()
    const { Server } = await import('net')
    vi.spyOn(Server.prototype, 'listen').mockImplementation(function (this: Server) { return this })
    expect(await probeBindError('127.0.0.1', 1, 20)).toBeNull()
  })
})
