export function couchdbRequest(
  url: string,
  endpoint: string,
  user: string,
  password: string,
  options: Pick<RequestInit, 'method' | 'body'> = {},
): Promise<Response> {
  const credentials = Buffer.from(`${user}:${password}`).toString('base64')
  return fetch(`${url.replace(/\/+$/, '')}${endpoint}`, {
    ...options,
    headers: { Authorization: `Basic ${credentials}`, 'Content-Type': 'application/json' },
    signal: AbortSignal.timeout(5000),
    redirect: 'error',
    cache: 'no-store',
  })
}
