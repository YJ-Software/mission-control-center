import { expect, type APIRequestContext } from '@playwright/test'
import { sshExec } from '../../../scripts/e2e/twnoc/lib/ssh.mjs'
import type { SshExecInput } from '../../../scripts/e2e/twnoc/lib/ssh'

const nativeRequest = String.raw`
import json, pathlib, re, sys, urllib.error, urllib.request
method, path, data, headers, approval = json.loads(sys.argv[1])
dotenv = (pathlib.Path.home() / '.hermes/.env').read_text()
key = re.search(r'^API_SERVER_KEY\s*=([^\r\n]+)', dotenv, re.M)[1].strip().strip('"\'')
headers.update({'Authorization': 'Bearer ' + key, 'Content-Type': 'application/json'})

def call(method, path, data=None):
    request = urllib.request.Request('http://127.0.0.1:8642' + path, method=method, headers=headers,
        data=None if data is None else json.dumps(data).encode())
    try:
        return urllib.request.urlopen(request, timeout=100)
    except urllib.error.HTTPError as error:
        return error

with call(method, path, data) as response:
    if response.headers.get_content_type() == 'text/event-stream':
        events = []
        control = None
        for line in response:
            if not line.startswith(b'data: '):
                continue
            event = json.loads(line[6:])
            events.append(event)
            if approval and event.get('event') == 'approval.request' and control is None:
                run_path = path.removesuffix('/events')
                with call('GET', run_path) as waiting:
                    state = json.load(waiting)
                answer_body = {'choice': approval, 'request_id': event.get('prompt_id') or event['request_id']}
                if 'execution_generation' in event:
                    answer_body['execution_generation'] = event['execution_generation']
                with call('POST', run_path + '/approval', answer_body) as answer:
                    control = {'waiting': state, 'status': answer.status, 'body': json.load(answer)}
        body = {'events': events, 'control': control} if approval else events
    else:
        body = json.load(response)
    print(json.dumps({'status': response.status, 'body': body}))
`

export async function requireHermes(request: APIRequestContext, baseURL: string | undefined) {
  const { E2E_SSH_HOST, HERMES_E2E_TUNNEL_PORT } = process.env
  const url = baseURL ? new URL(baseURL) : undefined
  const isLoopback = url?.hostname === 'localhost' || url?.hostname === '127.0.0.1' || url?.hostname === '[::1]'
  const isTunnel = url?.protocol === 'http:' && isLoopback &&
    !!HERMES_E2E_TUNNEL_PORT && url.port === HERMES_E2E_TUNNEL_PORT && url.port !== '3737'
  if (!E2E_SSH_HOST || (isLoopback ? !isTunnel : url?.hostname !== E2E_SSH_HOST)) {
    throw new Error('Set PLAYWRIGHT_BASE_URL to the Hermes throwaway or its explicit localhost SSH tunnel port')
  }
  const health = await request.get('/api/health')
  expect(health.status()).toBe(200)
  expect((await health.json()).backend?.kind).toBe('hermes')
}

function quote(value: string) {
  return "'" + value.replace(/'/g, "'\\''") + "'"
}

export const selectProbePython = `
for python do
  if [ -x "$python" ] && "$python" -c 'import sqlite3, ssl, sys, yaml; sys.exit(sys.version_info < (3, 9))' >/dev/null 2>&1; then
    printf '%s\\n' "$python"
    exit 0
  fi
done
exit 42
`

const discoverProbePython = `
set -- /opt/hermes/.venv/bin/python "$HOME"/.hermes/tools/python-*/bin/python3 "$(command -v python3)"
${selectProbePython}
`

const hermesCommand = 'cd / && sudo -u hermes -H env XDG_RUNTIME_DIR=/run/user/$(id -u hermes) ' +
  'DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$(id -u hermes)/bus '
const probePythons = new Map<string, Promise<string>>()

function getProbePython(target: Omit<SshExecInput, 'command' | 'timeoutMs'>) {
  const key = JSON.stringify(target)
  const cached = probePythons.get(key)
  if (cached) return cached

  const selection = sshExec({ ...target, command: hermesCommand + 'sh -c ' + quote(discoverProbePython), timeoutMs: 25_000 })
    .then(({ code, stdout }) => {
      if (code === 42) {
        throw new Error('No usable Hermes probe Python (checked the legacy venv, PM tools, and system python3 for Python 3.9+, SQLite, SSL, and PyYAML)')
      }
      if (code !== 0) throw new Error(`Hermes probe Python discovery failed over SSH (exit ${code})`)
      return stdout.trim()
    })
    .catch(error => {
      probePythons.delete(key)
      throw error
    })
  probePythons.set(key, selection)
  return selection
}

export async function onHermes<T>(script: string, args: string[] = [], timeoutMs = 25_000): Promise<T> {
  const {
    E2E_SSH_HOST: host, E2E_SSH_USER: user, E2E_SSH_KEY: keyPath, E2E_SSH_PORT: port,
    E2E_SSH_KNOWN_HOSTS: knownHostsPath,
  } = process.env
  if (!host || !user || !keyPath) throw new Error('Set E2E_SSH_HOST, E2E_SSH_USER, and E2E_SSH_KEY')
  const target = { host, user, keyPath, port, knownHostsPath }
  const python = await getProbePython(target)
  const command = hermesCommand + [python, '-c', script, ...args].map(quote).join(' ')
  const { code, stdout, stderr } = await sshExec({ ...target, command, timeoutMs })
  if (code !== 0) {
    // Only include the exception class. Remote diagnostics may contain config values.
    const errorType = stderr.trim().split('\n').at(-1)?.match(/^([\w.]+):/)?.[1]
    throw new Error(`Hermes SSH command failed (exit ${code}${errorType ? `, ${errorType}` : ''})`)
  }
  try {
    return JSON.parse(stdout) as T
  } catch {
    throw new Error('Hermes SSH command returned invalid JSON')
  }
}

export function hermesApi<T>(method: string, path: string, data?: unknown, headers = {}, approval?: 'deny') {
  return onHermes<{ status: number; body: T }>(
    nativeRequest, [JSON.stringify([method, path, data ?? null, headers, approval ?? null])],
    path.endsWith('/events') ? 110_000 : 25_000,
  )
}

export async function native<T>(method: string, path: string, status = 200, data?: unknown, headers = {}) {
  const response = await hermesApi<T>(method, path, data, headers)
  expect(response.status, `${method} ${path}`).toBe(status)
  return response.body
}

export async function submitNativeRun(input: string, session: string) {
  const data = { input, session_id: session }
  const headers = { 'Idempotency-Key': session }
  let response!: { status: number; body: { run_id: string; error?: { code: string } } }
  await expect.poll(async () => {
    response = await hermesApi<typeof response.body>('POST', '/v1/runs', data, headers)
    return response.status === 503 && response.body.error?.code === 'runtime_draining'
  }, { timeout: 60_000, intervals: [1_000, 2_000, 4_000] }).toBe(false)
  expect(response.status, 'POST /v1/runs').toBe(202)
  return response.body
}

export function unitPid(unit: 'hermes-gateway' | 'mission-control') {
  return onHermes<number>(`
import subprocess, sys
print(int(subprocess.check_output(['systemctl', '--user', 'show', '--value', '-p', 'MainPID', sys.argv[1]])))
`, [unit])
}

export async function expectJobSuccess(request: APIRequestContext, id: string, timeout = 90_000) {
  let status: string | undefined
  await expect.poll(async () => {
    try {
      const response = await request.get(`/api/jobs/${id}`, { timeout: 5_000 })
      if (response.ok()) status = (await response.json()).meta.status
    } catch {
      // A restore can restart MCC while the job is being polled.
    }
    return status
  }, { timeout }).toMatch(/^(success|failed|cancelled)$/)
  expect(status, `MCC job ${id}`).toBe('success')
}
