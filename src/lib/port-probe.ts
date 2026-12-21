import { createServer } from 'net'

/**
 * 短暫監聽 host:port 再關掉，確認等一下綁不綁得到。綁不到回傳錯誤碼，綁得到回傳 null。
 * 只有監聽真的失敗才算綁不到；探測本身出問題（同步丟錯、逾時）一律回 null，不擋啟動。
 */
export function probeBindError(host: string, port: number, timeoutMs = 1000): Promise<string | null> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(null), timeoutMs)
    const done = (code: string | null) => { clearTimeout(timer); resolve(code) }
    try {
      // 探測期間連進來的連線立刻切斷，否則 close() 會一直等它
      const probe = createServer((socket) => socket.destroy())
      probe.on('error', (err: NodeJS.ErrnoException) => done(err.code ?? err.message))
      probe.listen(port, host, () => probe.close(() => done(null)))
    } catch {
      done(null)
    }
  })
}
