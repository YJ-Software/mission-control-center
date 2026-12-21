import { createServer } from 'http'
import {
  createHmac,
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomBytes,
  sign as cryptoSign,
  timingSafeEqual,
  type KeyObject,
} from 'crypto'
import type { UrlWithParsedQuery } from 'url'
import { existsSync, readFileSync, writeFileSync } from 'fs'
import { basename, join } from 'path'
import { homedir } from 'os'
import next from 'next'
import { loadEnvConfig } from '@next/env'
import { WebSocketServer, WebSocket } from 'ws'
import { resolveSecretRef } from './src/lib/openclaw/secret-ref'
import { GatewayReconnectBackoff } from './src/lib/gateway-reconnect-backoff'
import { gatewayRpcTimeoutMs } from './src/lib/gateway-rpc'
import { PairingRetry, type PairingSnapshot } from './src/lib/gateway/pairing-retry'
import {
  gatewayStatusFrame,
  withGatewayStop,
  type GatewayLinkState,
  type GatewayLinkStatus,
  type GatewayStopStatus,
} from './src/lib/gateway/link-status'
import { monitorGatewayStop } from './src/lib/openclaw/gateway-stopping'
import { gatewayUnitCandidates } from './src/lib/openclaw/gateway-systemd'
import { classifyGatewayClose, routeBrowserFrameToGateway } from './src/lib/gateway/routing'
import { describeCliError, openclawCliEnv } from './src/lib/gateway/openclaw-cli'
import { withOpenclawCli } from './src/lib/openclaw/cli-limiter'
import { initDb, db, closeDb } from './src/lib/db'
import { createGracefulShutdown, exitOnListenError, trackConnections } from './src/lib/shutdown'
import { probeBindError } from './src/lib/port-probe'
import { morningReportConfig } from './src/lib/schema'
import { eq } from 'drizzle-orm'
import { startTunnel, stopTunnel } from './src/lib/morning-report/tunnel'
import { TerminalSessionManager } from './src/lib/terminal/session-manager'
import { bootstrapEnvLocal } from './src/lib/agent-runtime/bootstrap'
import { agentRuntimeKind, unsupportedGatewayRpc } from './src/lib/agent-runtime/selection'
import { capabilitiesFor } from './src/lib/agent-runtime/capabilities'
import { hermesBaseUrl, resolveHermesConfig } from './src/lib/agent-runtime/hermes-config'
import { cleanupHermesDbImportSidecars } from './src/lib/agent-runtime/hermes-dbimport-cleanup'

// Load backend selection before first-run configuration and any gateway work.
loadEnvConfig(process.cwd())
const backend = agentRuntimeKind()
const capabilities = capabilitiesFor(backend)
if (bootstrapEnvLocal(process.cwd(), capabilities)) {
  loadEnvConfig(process.cwd(), undefined, console, true)
}

// Ensure ~/.local/bin is in PATH (common for user-installed tools like openclaw)
const localBin = join(homedir(), '.local', 'bin')
if (!process.env.PATH?.includes(localBin)) {
  process.env.PATH = `${localBin}:${process.env.PATH}`
}

const dev = process.env.NODE_ENV !== 'production'
const port = parseInt(process.env.PORT || '3737', 10)
const host = process.env.HOST || '127.0.0.1'

// In production (standalone release), Next.js ships a pre-serialized config
// in `.next/required-server-files.json`. Inject it via the private env var
// Next.js's own standalone server uses, so `next()` skips re-reading the TS
// config file (which would pull in webpack, not shipped in standalone).
if (!dev && !process.env.__NEXT_PRIVATE_STANDALONE_CONFIG) {
  try {
    const rsfPath = join(process.cwd(), '.next', 'required-server-files.json')
    const raw = readFileSync(rsfPath, 'utf8')
    const parsed = JSON.parse(raw) as { config?: Record<string, unknown> }
    if (parsed.config) {
      process.env.__NEXT_PRIVATE_STANDALONE_CONFIG = JSON.stringify(parsed.config)
    }
  } catch {}
}

const app = next({ dev, dir: process.cwd() })
const handle = app.getRequestHandler()

// Auto-detect gateway token from ~/.openclaw/openclaw.json if not in env
function resolveGatewayToken(): string {
  const envToken = process.env.OPENCLAW_TOKEN
  if (envToken) return envToken

  try {
    const configPath = join(homedir(), '.openclaw', 'openclaw.json')
    const config = JSON.parse(readFileSync(configPath, 'utf8'))
    // The field may be a plain string or a SecretRef object. Resolving it keeps
    // an object from being handed on as if it were the token.
    const { value, reason } = resolveSecretRef(config?.gateway?.auth?.token, {
      secrets: config?.secrets,
    })
    if (value) {
      console.log('[Gateway] Token auto-detected from ~/.openclaw/openclaw.json')
      return value
    }
    if (reason) console.warn(`[Gateway] gateway.auth.token unusable: ${reason}`)
  } catch {}

  console.warn('[Gateway] No token found in env or ~/.openclaw/openclaw.json')
  return ''
}

// OpenClaw gateway connection
const GATEWAY_WS = process.env.OPENCLAW_GATEWAY_WS || 'ws://127.0.0.1:18789'
// Note: the token is resolved per-reconnect inside connectGateway(), so a
// token rotation on the Gateway (e.g. after an OpenClaw upgrade) heals
// automatically once ~/.openclaw/openclaw.json is updated.
const AUTH_PASSWORD = process.env.AUTH_PASSWORD || ''
const AUTH_SECRET = process.env.AUTH_SECRET || ''

// -----------------------------------------------------------------------------
// OpenClaw device identity (Ed25519)
// Newer Gateways (2026.4+) clear requested scopes for token-only connections
// without a device identity, leaving every RPC with "missing scope: operator.read".
// Generate a persistent Ed25519 keypair and sign the connect.challenge payload;
// localhost connections are auto-paired by the Gateway so no manual approval is
// needed.
// -----------------------------------------------------------------------------

function base64UrlEncode(buf: Buffer): string {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

interface DeviceIdentity {
  privateKey: KeyObject
  publicKeyB64Url: string
  deviceId: string
}

function loadOrCreateDeviceIdentity(): DeviceIdentity {
  const dir = join(homedir(), '.mission-control')
  const keyPath = join(dir, 'gateway-device-key.pem')
  let privateKey: KeyObject
  try {
    if (existsSync(keyPath)) {
      privateKey = createPrivateKey({ key: readFileSync(keyPath, 'utf8'), format: 'pem' })
    } else {
      const { privateKey: pk } = generateKeyPairSync('ed25519')
      const pem = pk.export({ type: 'pkcs8', format: 'pem' }) as string
      try { writeFileSync(keyPath, pem, { mode: 0o600 }) } catch { /* best-effort persist */ }
      privateKey = pk
    }
  } catch (err) {
    console.warn('[Gateway] device key persist failed, using in-memory only:', (err as Error).message)
    privateKey = generateKeyPairSync('ed25519').privateKey
  }
  const publicKey = createPublicKey(privateKey)
  const jwk = publicKey.export({ format: 'jwk' }) as { x?: string }
  if (!jwk.x) throw new Error('Failed to extract Ed25519 public key')
  // JWK `x` already is base64url of the raw 32-byte key.
  const publicKeyB64Url = jwk.x
  const rawPub = Buffer.from(publicKeyB64Url.replace(/-/g, '+').replace(/_/g, '/')
    + '='.repeat((4 - publicKeyB64Url.length % 4) % 4), 'base64')
  const deviceId = createHash('sha256').update(rawPub).digest('hex')
  return { privateKey, publicKeyB64Url, deviceId }
}

let deviceIdentity: DeviceIdentity | undefined

function gatewayDeviceIdentity(): DeviceIdentity {
  if (!deviceIdentity) {
    deviceIdentity = loadOrCreateDeviceIdentity()
    console.log(`[Gateway] Device identity ready (id=${deviceIdentity.deviceId.slice(0, 12)}...)`)
  }
  return deviceIdentity
}

/** Find our pending pairing request via `openclaw devices list --json`
 *  and approve it. Resolves true if approved, false if no pending request
 *  of ours showed up; rejects when the CLI fails (e.g. "Couldn't connect to
 *  OpenClaw" while the Gateway restarts) or `signal` aborts. Retries are the
 *  caller's job (PairingRetry) — this is one attempt.
 *
 *  Gateway writes the pending request asynchronously after sending the
 *  1008 close, so the first query right after disconnect can race ahead
 *  of the persist. Poll a few times with a short pause. */
async function tryAutoApproveDevice(signal: AbortSignal): Promise<boolean> {
  const { execFile } = await import('child_process')
  const { promisify } = await import('util')
  const execFileAsync = promisify(execFile)
  // Candidate-list lookup (npm-global, nvm, brew, …) plus an extended PATH:
  // the unit's PATH is not guaranteed to contain openclaw.
  const { findOpenclawBin } = await import('./src/lib/morning-report/openclaw')
  const { getServerEnv } = await import('./src/lib/server-env')
  const bin = findOpenclawBin()
  const env = openclawCliEnv(getServerEnv(), process.execPath)
  const throwIfAborted = () => {
    if (signal.aborted) throw new Error('approval aborted')
  }

  // openclaw 2026.6.1+ may prefix --json output with a clack "Doctor warnings"
  // box on stdout. Strip anything before the first '{' before parsing.
  const parseJsonLoose = (s: string): unknown => {
    const i = s.search(/[{[]/)
    return JSON.parse(i < 0 ? s : s.slice(i))
  }

  // One-line error with exit code / signal / truncated stderr for the retry log.
  const run = async (step: string, args: string[]) => {
    try {
      return await execFileAsync(bin, args, { timeout: 10000, env, signal })
    } catch (err) {
      throw new Error(describeCliError(step, err))
    }
  }

  const findRequestId = async (): Promise<string | null> => {
    const { stdout } = await withOpenclawCli(() => run('devices list', ['--log-level', 'silent', '--no-color', 'devices', 'list', '--json']))
    const data = parseJsonLoose(stdout) as { pending?: Array<{ requestId?: string; deviceId?: string }> }
    const pending = Array.isArray(data?.pending) ? data.pending : []
    const deviceId = gatewayDeviceIdentity().deviceId
    const req = pending.find((r) => r.deviceId === deviceId)
    return req?.requestId ?? null
  }

  let requestId: string | null = null
  for (let attempt = 0; attempt < 5; attempt++) {
    throwIfAborted()
    requestId = await findRequestId()
    if (requestId) break
    await new Promise((r) => setTimeout(r, 500))
  }
  if (!requestId) {
    console.warn('[Gateway] No pending pairing request matching our device id after 5 attempts')
    return false
  }
  throwIfAborted()
  console.log(`[Gateway] Approving pairing request ${requestId}...`)
  await run('devices approve', ['--log-level', 'silent', '--no-color', 'devices', 'approve', requestId])
  return true
}

// Terminal session manager
let terminalManager: TerminalSessionManager | null = null
try {
  terminalManager = new TerminalSessionManager()
  console.log('[Terminal] Session manager initialized')
} catch (e) {
  console.warn('[Terminal] node-pty not available, terminal feature disabled:', (e as Error).message)
}

// Wiki watcher — polls capture vault for new raw/transcripts files and
// pushes them into the memory-wiki sources/ layer. No-op if openclaw isn't
// configured yet (ingest call will fail silently and we'll retry next tick).
if (capabilities.wiki) void (async () => {
  try {
    const { startWikiWatcher } = await import('./src/lib/second-brain/wiki/watcher')
    startWikiWatcher()
  } catch (err) {
    console.warn('[Wiki] watcher init skipped:', (err as Error).message)
  }
})()

// Broadcast to all connected clients
function broadcast(wss: WebSocketServer, message: string) {
  wss.clients.forEach(client => {
    if (client.readyState === WebSocket.OPEN) {
      client.send(message)
    }
  })
}

// Connect to OpenClaw gateway and relay events
let gatewayWs: WebSocket | null = null
let reconnectTimer: ReturnType<typeof setTimeout> | null = null
// Plain-disconnect backoff (5s→60s), reset only on hello-ok; plus the short
// fixed retry for `1013 gateway starting`, which bypasses it. Pairing and auth failures
// have their own schedules and do not go through this.
const reconnectBackoff = new GatewayReconnectBackoff()

// RPC pending requests for gateway JSON-RPC calls
const pendingRequests = new Map<string, { resolve: (value: unknown) => void; reject: (reason: unknown) => void; timer: ReturnType<typeof setTimeout> }>()

;(globalThis as any).__gatewayRpc = backend === 'hermes' ? unsupportedGatewayRpc : (method: string, params?: unknown): Promise<unknown> => {
  return new Promise((resolve, reject) => {
    // Before hello-ok a non-connect request makes OpenClaw close our socket
    // ("invalid handshake"), so only send once linked.
    if (!gatewayWs || gatewayWs.readyState !== WebSocket.OPEN || gatewayLink.state !== 'linked') {
      return reject(new Error('Gateway WebSocket not connected'))
    }
    const id = Math.random().toString(36).substring(2) + Date.now().toString(36)
    const timer = setTimeout(() => {
      pendingRequests.delete(id)
      reject(new Error(`RPC timeout for ${method}`))
    }, gatewayRpcTimeoutMs(method))
    pendingRequests.set(id, { resolve, reject, timer })
    gatewayWs.send(JSON.stringify({ type: 'req', id, method, params: params ?? {} }))
  })
}

// -----------------------------------------------------------------------------
// MCC → Gateway link status, pushed to every browser tab (sidebar indicator).
// "linked" only after hello-ok; see src/lib/gateway/link-status.ts.
// -----------------------------------------------------------------------------
let gatewayWss: WebSocketServer | null = null
let gatewayLink: GatewayLinkStatus = { state: 'connecting', since: Date.now(), runtime: 'openclaw' }
let gatewayStop: GatewayStopStatus | null = null

function currentGatewayStatusFrame() {
  return gatewayStatusFrame(withGatewayStop(gatewayLink, gatewayStop))
}

function setGatewayLink(state: GatewayLinkState, extra: Partial<GatewayLinkStatus> = {}) {
  // Same state: keep its details (retry count, …) unless overridden.
  const prev: Partial<GatewayLinkStatus> = state === gatewayLink.state ? gatewayLink : {}
  const next: GatewayLinkStatus = {
    ...prev,
    state,
    since: prev.since ?? Date.now(),
    runtime: gatewayLink.runtime,
    lastClose: state === 'linked' ? null : gatewayLink.lastClose ?? null,
    ...extra,
  }
  const changed = JSON.stringify(next) !== JSON.stringify(gatewayLink)
  gatewayLink = next
  if (changed && gatewayWss && !gatewayStop) broadcast(gatewayWss, currentGatewayStatusFrame())
}

// Self-pairing: one approval at a time, backoff retries, reset on hello-ok.
const pairing = new PairingRetry({
  approve: (signal) => tryAutoApproveDevice(signal),
  reconnect: () => {
    if (gatewayWss) connectGateway(gatewayWss)
  },
  log: (level, message) => console[level](message),
  onChange: (snap: PairingSnapshot) => {
    if (snap.phase === 'approving') {
      setGatewayLink('pairing', { pairingFailures: snap.failures, nextRetryAt: null })
    } else if (snap.phase === 'waiting-retry') {
      // After a CLI success we are still pairing (reconnecting in 1s), not failing.
      setGatewayLink(snap.lastOutcome === 'approved' ? 'pairing' : 'pairing-retry', {
        pairingFailures: snap.failures,
        nextRetryAt: snap.nextRetryAt,
      })
    }
    // 'idle' → the reconnect/handshake that follows sets the state.
  },
})

function connectGateway(wss: WebSocketServer) {
  gatewayWss = wss
  try {
    const identity = gatewayDeviceIdentity()
    // Re-read token every reconnect so token rotation (OpenClaw upgrades
    // regenerate it) is picked up without a dashboard restart.
    const token = resolveGatewayToken()

    const ws = new WebSocket(GATEWAY_WS, {
      headers: { Origin: 'http://127.0.0.1:18789' },
    })
    gatewayWs = ws

    ws.on('open', () => {
      console.log('[Gateway] Connected to OpenClaw, waiting for challenge...')
      // While it keeps answering "starting", don't flicker the sidebar to
      // "connecting" on every short retry.
      if (gatewayLink.state !== 'starting') setGatewayLink('connecting')
    })

    ws.on('message', (data) => {
      const raw = data.toString()
      try {
        const msg = JSON.parse(raw)

        // Handle challenge-response auth
        if (msg.type === 'event' && msg.event === 'connect.challenge') {
          const reqId = Math.random().toString(36).substring(2)
          const clientId = 'cli'
          const clientMode = 'backend'
          const role = 'operator'
          const scopes = [
            'operator.admin',
            'operator.read',
            'operator.write',
            'operator.approvals',
            'operator.pairing',
            'operator.talk.secrets',
          ]
          const signedAtMs = Date.now()
          const nonce = typeof msg?.payload?.nonce === 'string' ? msg.payload.nonce : ''

          // Build v2 device-auth payload matching Gateway's buildDeviceAuthPayload().
          const payload = [
            'v2',
            identity.deviceId,
            clientId,
            clientMode,
            role,
            scopes.join(','),
            String(signedAtMs),
            token,
            nonce,
          ].join('|')
          const signatureB64Url = base64UrlEncode(
            cryptoSign(null, Buffer.from(payload, 'utf8'), identity.privateKey),
          )

          ws.send(JSON.stringify({
            type: 'req',
            id: reqId,
            method: 'connect',
            params: {
              // OpenClaw 2026.5.18 raised the gateway WS wire to v4 and
              // rejects v3-only clients with "protocol-mismatch". Advertise
              // 3–4 so we still negotiate cleanly against older gateways.
              minProtocol: 3,
              maxProtocol: 4,
              client: {
                id: clientId,
                version: '1.0.0',
                platform: 'node',
                mode: clientMode,
                instanceId: 'mission-control-server',
              },
              role,
              scopes,
              // Advertise as an approval surface. The Gateway only routes
              // exec/plugin approvals to clients that claim this cap (or are
              // the Control UI / native apps); without it an agent's exec on
              // ask=always is denied at once as a "headless run", and the chat
              // never gets the approval card to answer.
              caps: ['approvals'],
              auth: { token: token },
              device: {
                id: identity.deviceId,
                publicKey: identity.publicKeyB64Url,
                signature: signatureB64Url,
                nonce,
                signedAt: signedAtMs,
              },
              userAgent: 'mission-control/1.0',
              locale: 'zh-TW',
            },
          }))
          return
        }

        // Handle RPC responses
        if (msg.type === 'res' && msg.id && pendingRequests.has(msg.id)) {
          const pending = pendingRequests.get(msg.id)!
          pendingRequests.delete(msg.id)
          clearTimeout(pending.timer)
          if (msg.ok) {
            pending.resolve(msg.payload)
          } else {
            pending.reject(new Error(msg.error?.message || 'RPC error'))
          }
          return
        }

        // Log auth result
        if (msg.type === 'res' && msg.ok && msg.payload?.type === 'hello-ok') {
          ;(globalThis as any).__gatewayVersion = msg.payload.server?.version
          console.log('[Gateway] Authenticated successfully ✓')
          reconnectBackoff.onLinked()
          pairing.onAuthenticated()
          setGatewayLink('linked')
        }
      } catch {}

      // Relay all messages to browser clients
      broadcast(wss, raw)
    })

    ws.on('close', (code, reason) => {
      const reasonStr = reason?.toString() || ''
      if (gatewayWs === ws) {
        gatewayWs = null
        ;(globalThis as any).__gatewayVersion = undefined
      }
      const lastClose = { code, reason: reasonStr }
      // Reject all pending RPC requests
      for (const [, pending] of pendingRequests) {
        clearTimeout(pending.timer)
        pending.reject(new Error('Gateway disconnected'))
      }
      pendingRequests.clear()

      // Pairing required (first run, or an OCD redeploy wiped the pairing
      // records): self-approve via the `openclaw` CLI. PairingRetry owns the
      // reconnect on this path — after success (1s) or failure (2s→30s
      // backoff, unlimited) — so we must NOT also schedule one here, or two
      // reconnect chains would run.
      const closeKind = classifyGatewayClose(code, reasonStr)
      if (closeKind === 'pairing') {
        setGatewayLink(gatewayLink.state, { lastClose })
        const result = pairing.onPairingRequired()
        if (result === 'in-flight' || result === 'scheduled') {
          console.log(`[Gateway] Pairing required — ${result === 'in-flight' ? 'approval already running' : 'retry already scheduled'}`)
        }
        return
      }

      // Auth failure — keep retrying on a slow cadence so token rotations
      // (e.g. OpenClaw upgrades that regenerate ~/.openclaw/openclaw.json)
      // heal on their own. The re-read at the top of connectGateway() picks
      // up the new token. 30s backoff keeps a genuinely bad config from
      // hammering the gateway.
      if (closeKind === 'auth') {
        setGatewayLink('auth-failed', { lastClose })
        console.error(`[Gateway] Auth failed (${code} ${reasonStr}). Retrying in 30s with a fresh token...`)
        console.error('[Gateway] If this persists, check the token in ~/.openclaw/openclaw.json or .env.local')
        reconnectTimer = setTimeout(() => connectGateway(wss), 30000)
        return
      }

      // Gateway up but still booting: short fixed retry, not the growing
      // backoff (that made MCC link 18–60s after the gateway was ready).
      if (closeKind === 'starting') {
        setGatewayLink('starting', { lastClose })
        const delay = reconnectBackoff.next('starting')
        console.log(`[Gateway] Gateway starting (${code} ${reasonStr}), retrying in ${delay / 1000}s...`)
        reconnectTimer = setTimeout(() => connectGateway(wss), delay)
        return
      }

      setGatewayLink('offline', { lastClose })
      const delay = reconnectBackoff.next('disconnect')
      console.log(`[Gateway] Disconnected (${code} ${reasonStr}), reconnecting in ${delay / 1000}s...`)
      reconnectTimer = setTimeout(() => connectGateway(wss), delay)
    })

    ws.on('error', (err) => {
      console.error('[Gateway] Error:', err.message)
    })
  } catch (err) {
    console.error('[Gateway] Connection failed:', err)
    setGatewayLink('offline')
    reconnectTimer = setTimeout(() => connectGateway(wss), reconnectBackoff.next('disconnect'))
  }
}

function verifyWsSession(req: import('http').IncomingMessage): boolean {
  if (!AUTH_PASSWORD) return true
  const cookieHeader = req.headers.cookie || ''
  const match = cookieHeader.match(/mc_session=([^;]+)/)
  if (!match) return false
  const token = match[1]
  const lastDot = token.lastIndexOf('.')
  if (lastDot === -1) return false
  const payload = token.substring(0, lastDot)
  const sig = token.substring(lastDot + 1)
  const expected = createHmac('sha256', AUTH_SECRET).update(payload).digest('hex')
  try {
    const sigBuf = Buffer.from(sig, 'hex')
    const expectedBuf = Buffer.from(expected, 'hex')
    if (sigBuf.length !== expectedBuf.length) return false
    return timingSafeEqual(sigBuf, expectedBuf)
  } catch {
    return false
  }
}

app.prepare().then(async () => {
  // Initialize DB
  initDb()
  console.log('[DB] SQLite initialized')

  // Auto-start tunnel if morning report is enabled
  if (capabilities.morningReport) {
    const getConf = (key: string) =>
      db.select().from(morningReportConfig).where(eq(morningReportConfig.key, key)).get()?.value ?? ''
    const enabled = getConf('enabled') === 'true'
    const publicDir = getConf('publicDir')
    if (enabled && publicDir && existsSync(publicDir)) {
      startTunnel(publicDir)
        .then(({ url }) => console.log(`[Tunnel] Auto-started: ${url}`))
        .catch((err) => console.warn('[Tunnel] Auto-start failed:', (err as Error).message))
    }
  }

  const server = createServer((req, res) => {
    const url = new URL(req.url!, `http://${req.headers.host || 'localhost'}`)
    const parsedUrl: UrlWithParsedQuery = {
      pathname: url.pathname,
      query: Object.fromEntries(url.searchParams),
    } as UrlWithParsedQuery

    // Serve vnc-viewer.html with SAMEORIGIN to allow iframe embedding
    if (url.pathname === '/vnc-viewer.html') {
      const filePath = join(process.cwd(), 'public', 'vnc-viewer.html')
      if (existsSync(filePath)) {
        const content = readFileSync(filePath)
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'X-Frame-Options': 'SAMEORIGIN',
          'X-Content-Type-Options': 'nosniff',
        })
        res.end(content)
        return
      }
    }

    handle(req, res, parsedUrl)
  })

  // 所有 TCP 連線（含升級後的 WebSocket）——關機時切斷，見 gracefulShutdown
  const openSockets = trackConnections(server)

  // WebSocket server for browser clients — noServer mode so we don't
  // intercept Next.js HMR upgrade requests (/_next/webpack-hmr).
  const wss = new WebSocketServer({ noServer: true })

  const terminalWss = new WebSocketServer({ noServer: true })

  // Set up Hermes before accepting browser connections. Resolve credentials per
  // request so native dotenv rotation and restore are visible to the same bridge.
  type ChatBridgeModule = typeof import('./src/lib/agent-runtime/chat-bridge')
  let hermesBridge: InstanceType<ChatBridgeModule['HermesChatBridge']> | null = null
  let hermesRoute: ChatBridgeModule['routeBrowserFrame'] | null = null
  let hermesRes: ChatBridgeModule['rpcResponseFrame'] | null = null
  if (backend === 'hermes') {
    gatewayLink = { ...gatewayLink, runtime: 'hermes' }
    cleanupHermesDbImportSidecars((level, message) => {
      if (level === 'warn') console.warn('[Hermes]', message)
      else console.log('[Hermes]', message)
    })
    // API 設定可能重啟 hermes-gateway。埠綁不到時先結束、由 systemd 重試，不可每一輪都重啟它；
    // 也不能只略過設定：埠若隨後空出來，MCC 會監聽成功但 API 一直沒設定。
    const bindError = await probeBindError(host, port)
    if (bindError) {
      console.error(`[Server] Cannot listen on ${host}:${port} (${bindError}); exiting with code 1`)
      closeDb()
      process.exit(1)
      return
    }
    const { provisionHermesApi } = await import('./src/lib/agent-runtime/hermes-host')
    try {
      await provisionHermesApi()
    } catch (err) {
      console.warn('[Hermes] API setup failed:', (err as Error).message)
    }
    const [{ HermesChatBridge, routeBrowserFrame, rpcResponseFrame }, { HermesRuntime }] = await Promise.all([
      import('./src/lib/agent-runtime/chat-bridge'),
      import('./src/lib/agent-runtime/hermes'),
    ])
    const connection = {
      get baseUrl() { return hermesBaseUrl() },
      get apiKey() { return resolveHermesConfig().apiKey },
    }
    hermesRoute = routeBrowserFrame
    hermesRes = rpcResponseFrame
    hermesBridge = new HermesChatBridge({
      get baseUrl() { return connection.baseUrl },
      get apiKey() { return connection.apiKey },
      runtime: new HermesRuntime(connection),
      emit: (frame) => broadcast(wss, JSON.stringify(frame)),
    })
    console.log('[Hermes] Chat bridge initialized')
  }

  wss.on('connection', (ws, req) => {
    console.log('[WS] Client connected from', req.socket.remoteAddress)
    // Current MCC → Gateway link state; later changes arrive via setGatewayLink().
    ws.send(currentGatewayStatusFrame())

    ws.on('message', (data) => {
      const raw = data.toString()

      // Hermes mode: this process answers the chat RPCs itself and pushes back
      // Gateway-shaped `chat` event frames, so no browser code changes. In
      // OpenClaw mode `bridge` is null and the frame is forwarded byte-for-byte
      // exactly as it always was.
      const bridge = hermesBridge
      const call = hermesRoute?.(raw, bridge)
      if (bridge && call && hermesRes) {
        // Always answer — the browser's sendRpc waits 30s before giving up, so
        // dropping an unsupported method would stall the UI instead of failing it.
        void bridge.call(call.method, call.params)
          .then((payload) => ws.send(JSON.stringify(hermesRes!(call.id, { ok: true, payload }))))
          .catch((error: unknown) => ws.send(JSON.stringify(hermesRes!(call.id, { ok: false, error }))))
        return
      }

      // Forward to the Gateway only once MCC's own handshake is done; before
      // that OpenClaw would close our socket ("invalid handshake"). Requests
      // are answered at once with the reason instead of a 30s browser timeout.
      const route = routeBrowserFrameToGateway(raw, {
        socketOpen: gatewayWs?.readyState === WebSocket.OPEN,
        state: gatewayLink.state,
      })
      if (route.kind === 'forward') gatewayWs!.send(raw)
      else if (route.kind === 'reply') ws.send(route.frame)
    })

    ws.on('close', () => {
      console.log('[WS] Client disconnected')
    })
  })

  // Forward dashboard-wide bus events (cs:*, notification:*) to all
  // connected /ws clients so the UI can update in real time instead of
  // polling. Single subscription point — every producer (cs-store,
  // notifications, future channels) emits onto src/lib/event-bus.
  import('./src/lib/event-bus').then(({ appBus }) => {
    appBus.on('bus', (event) => {
      try {
        broadcast(wss, JSON.stringify(event))
      } catch { /* never crash the bus listener */ }
    })
  }).catch(err => {
    console.error('[app-bus] failed to attach listener:', err)
  })

  // Browser stacks installed before 0.3.82 have no ExecStartPost to re-load the
  // OpenCLI extension, so every opencli browser command dies after the first
  // Chrome restart — silently, taking morning-report sources with it. Repair on
  // boot so an upgrade is enough to fix an old install.
  if (capabilities.morningReport) void import('./src/lib/browser/opencli-autoload-repair').then(({ ensureOpencliAutoload }) => {
    ensureOpencliAutoload()
  }).catch(err => {
    console.error('[opencli-autoload] init failed:', err)
  })

  // Daily customer-service storage retention + threshold check. First tick
  // ~60s after boot so we don't fight DB init; subsequent ticks every 24h.
  if (capabilities.customerService) void import('./src/lib/customer-service/cs-storage-scheduler').then(({ startCsStorageScheduler }) => {
    startCsStorageScheduler()
  }).catch(err => {
    console.error('[cs-storage] scheduler init failed:', err)
  })

  // Built-in backup scheduler (replaces the old AI-agent cron) + legacy cron cleanup.
  import('./src/lib/backup/scheduler').then(({ startBackupScheduler }) => {
    startBackupScheduler({ skipLegacyCron: !capabilities.cron })
  }).catch(err => {
    console.error('[backup-scheduler] init failed:', err)
  })

  // Only handle upgrade for our /ws paths; let Next.js handle HMR upgrades
  server.on('upgrade', (req, socket, head) => {
    const upgradeUrl = new URL(req.url!, `http://${req.headers.host || 'localhost'}`)
    const pathname = upgradeUrl.pathname
    const query = Object.fromEntries(upgradeUrl.searchParams) as Record<string, string>
    if (pathname === '/ws') {
      if (!verifyWsSession(req)) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n')
        socket.destroy()
        return
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req)
      })
    } else if (pathname === '/ws/terminal') {
      if (!verifyWsSession(req)) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n')
        socket.destroy()
        return
      }
      if (!terminalManager) {
        socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n')
        socket.destroy()
        return
      }
      const sessionId = query.sessionId as string
      terminalWss.handleUpgrade(req, socket, head, (ws) => {
        if (!sessionId || !terminalManager!.attachWebSocket(sessionId, ws)) {
          ws.close(1008, 'invalid session')
        }
      })
    } else if (pathname === '/ws/vnc-proxy') {
      // TCP-level proxy to local websockify for VNC access
      // This avoids exposing the websockify port externally
      const vncPort = parseInt(query.port as string)
      if (!vncPort || isNaN(vncPort)) {
        socket.write('HTTP/1.1 400 Bad Request\r\n\r\n')
        socket.destroy()
        return
      }
      const net = require('net') as typeof import('net')
      const upstream = net.createConnection({ host: '127.0.0.1', port: vncPort }, () => {
        // Forward the original HTTP upgrade request to websockify
        const rawReq = `${req.method} / HTTP/1.1\r\n` +
          Object.entries(req.headers)
            .filter(([k]) => k !== 'host')
            .map(([k, v]) => `${k}: ${v}`)
            .join('\r\n') +
          `\r\nHost: 127.0.0.1:${vncPort}\r\n\r\n`
        upstream.write(rawReq)
        // Pipe bidirectionally after sending the request
        upstream.pipe(socket)
        socket.pipe(upstream)
      })
      upstream.on('error', () => {
        socket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n')
        socket.destroy()
      })
      socket.on('close', () => upstream.destroy())
      socket.on('error', () => upstream.destroy())
    }
    // Other paths (/_next/webpack-hmr) are handled by Next.js internally
  })

  // Connect to OpenClaw gateway
  if (backend === 'openclaw') connectGateway(wss)
  const gatewayUnits = capabilities.service.upgrade ? gatewayUnitCandidates() : []
  const monitoredUnitPath = gatewayUnits.find(unit => existsSync(unit)) ?? gatewayUnits[0]
  const stopGatewayMonitor = capabilities.service.upgrade
    ? monitorGatewayStop(monitoredUnitPath ? basename(monitoredUnitPath) : capabilities.service.userUnit, stop => {
      const before = currentGatewayStatusFrame()
      gatewayStop = stop
      const after = currentGatewayStatusFrame()
      if (before !== after) broadcast(wss, after)
    })
    : undefined

  // Export terminal manager for API routes
  ;(globalThis as Record<string, unknown>).__terminalManager = terminalManager

  // SSE/WebSocket 長連線會讓 server.close() 永遠等不到；關機時由 createGracefulShutdown 在寬限期後切斷，
  // 並在 exit 之前關閉 DB（否則資料一直留在 db.sqlite-wal）
  const gracefulShutdown = createGracefulShutdown({
    server,
    sockets: openSockets,
    cleanups: [
      () => stopTunnel(),
      () => terminalManager?.shutdown(),
      () => pairing.dispose(),
      () => stopGatewayMonitor?.(),
    ],
    closeDb,
    exit: (code) => process.exit(code),
  })
  process.on('SIGTERM', gracefulShutdown)
  process.on('SIGINT', gracefulShutdown)

  exitOnListenError(server, { host, port, shutdown: gracefulShutdown })
  server.listen(port, host, () => {
    console.log(`\n🚀 Mission Control running`)
    console.log(`   Local:   http://localhost:${port}`)
    console.log(`   Bind:    http://${host}:${port}`)
    console.log(`   Backend: ${capabilities.service.name}`)
    if (backend === 'openclaw') console.log(`   Gateway: ${GATEWAY_WS}\n`)

    // Install/refresh what THIS version's tarball ships — both upgrade paths
    // run the previous version's code, so a new logrotate timer or unit
    // template only arrives on the new version's first boot. Fire-and-forget;
    // never fatal. The unit change applies on the NEXT restart, not now.
    void (async () => {
      const { getInstallInfo } = await import('./src/lib/upgrade/manager')
      const { ensureLogRotation } = await import('./src/lib/upgrade/ensure-log-rotation')
      const { ensureServiceUnit } = await import('./src/lib/upgrade/ensure-service-unit')
      const info = getInstallInfo()
      if ((await ensureLogRotation(info)) === 'ran') console.log('[LogRotation] timer ensured')
      const unit = await ensureServiceUnit(info)
      if (unit === 'updated') console.log('[ServiceUnit] unit refreshed — applies on next restart')
    })().catch((err) => console.warn('[Startup] post-listen setup skipped:', (err as Error).message))

    // 上一個 MCC 行程在升級 OpenClaw 途中停掉 gateway 之後就結束了（強制重啟、OOM、crash），收尾 phase 沒跑到：
    // 依標記檔把 gateway 啟動回來。KillMode=control-group 保證舊行程底下的 updater 已一起結束。絕不致命。
    if (backend === 'openclaw') void (async () => {
      const { recoverGatewayStoppedForUpgrade } = await import('./src/lib/openclaw/update-memory-guard')
      const { listLongRuns } = await import('./src/lib/long-running')
      await recoverGatewayStoppedForUpgrade({ upgradeRunning: () => listLongRuns().some(r => r.kind === 'upgrade-openclaw') })
      // 被打斷的升級 job 屬於上一個行程，立刻標為失敗（一般的孤兒回收要等 10 分鐘，開機那次又太早，畫面會一直顯示升級中）
      const { reconcileOrphanedJobs } = await import('./src/lib/jobs/recovery')
      reconcileOrphanedJobs(j => j.kind === 'upgrade-openclaw')
    })().catch((err) => console.warn('[OpenClawUpgrade] gateway recovery skipped:', (err as Error).message))

    // 上次 apt/dpkg 被重啟或主機重開打斷時，寫一則通知（含一鍵修復）。延後執行避開開機尖峰；絕不致命。
    setTimeout(() => {
      import('./src/lib/system-update/dpkg-boot-check')
        .then(({ runDpkgBootCheck }) => runDpkgBootCheck())
        .catch((err) => console.warn('[dpkg] boot check skipped:', (err as Error).message))
    }, 15_000).unref()
  })
})
