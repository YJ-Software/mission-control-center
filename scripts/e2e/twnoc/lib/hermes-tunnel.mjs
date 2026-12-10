import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { buildSshArgs } from './ssh.mjs'

export async function runHermesSpecs() {
  const {
    E2E_SSH_HOST: host, E2E_SSH_USER: user, E2E_SSH_KEY: keyPath, E2E_SSH_PORT: sshPort, AUTH_PASSWORD,
    E2E_SSH_KNOWN_HOSTS: knownHostsPath, HERMES_E2E_TUNNEL_PORT: port = '43737',
  } = process.env
  if (!host || !user || !keyPath || !AUTH_PASSWORD) {
    throw new Error('Set E2E_SSH_HOST, E2E_SSH_USER, E2E_SSH_KEY, and the deployed MCC AUTH_PASSWORD')
  }
  if (/^(localhost\.?$|127\.|::1$|\[::1\]$)/i.test(host)) {
    throw new Error('Set E2E_SSH_HOST to the remote Hermes throwaway')
  }
  if (!/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535 || port === '3737') {
    throw new Error('HERMES_E2E_TUNNEL_PORT must be a TCP port from 1 to 65535 other than 3737')
  }

  const tunnel = spawn('ssh', buildSshArgs({
    host, user, keyPath, port: sshPort, knownHostsPath,
    extraOpts: [
      '-N', '-T', '-S', 'none',
      '-o', 'ForkAfterAuthentication=no',
      '-o', 'ExitOnForwardFailure=yes',
      // OpenSSH runs LocalCommand after it binds the local forward.
      '-o', 'PermitLocalCommand=yes',
      '-o', 'LocalCommand=echo Hermes E2E tunnel ready',
      '-L', `127.0.0.1:${port}:127.0.0.1:3737`,
    ],
  }), { stdio: ['ignore', 'pipe', 'inherit'] })

  const controller = new AbortController()
  let playwright
  function stop(error) {
    controller.abort(error)
    playwright?.kill()
  }
  const closed = new Promise(resolve => tunnel.once('close', (code, signal) => {
    stop(new Error(`Hermes SSH tunnel exited (${signal ?? `exit=${code}`})`))
    resolve()
  }))
  tunnel.once('error', error => stop(new Error(`Could not start Hermes SSH tunnel (${error.code})`)))

  const interrupt = signal => stop(new Error(`Hermes E2E interrupted (${signal})`))
  process.on('SIGINT', interrupt)
  process.on('SIGTERM', interrupt)

  const timeout = setTimeout(() => stop(new Error('Timed out opening Hermes SSH tunnel')), 30_000)
  try {
    const [output] = await once(tunnel.stdout, 'data', { signal: controller.signal })
    if (output.toString().trim() !== 'Hermes E2E tunnel ready') {
      throw new Error('Unexpected output while opening Hermes SSH tunnel')
    }
    clearTimeout(timeout)
    controller.signal.throwIfAborted()
    playwright = spawn('npx', ['playwright', 'test', '--project=hermes'], {
      stdio: 'inherit',
      env: {
        ...process.env,
        HERMES_E2E_TUNNEL_PORT: port,
        PLAYWRIGHT_BASE_URL: `http://127.0.0.1:${port}`,
      },
    })
    const [code] = await once(playwright, 'close')
    controller.signal.throwIfAborted()
    if (code !== 0) throw new Error(`npx exit=${code}`)
  } catch (error) {
    throw controller.signal.reason ?? error
  } finally {
    clearTimeout(timeout)
    tunnel.kill()
    await closed
    process.off('SIGINT', interrupt)
    process.off('SIGTERM', interrupt)
  }
}
