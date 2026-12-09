/** Translate native Hermes REST and SSE into the browser's existing Gateway protocol. */
import { setTimeout as delay } from 'node:timers/promises'
import { randomUUID } from 'node:crypto'
import type { ApprovalDecision } from '../openclaw/interactions'
import { HermesApprovals } from './hermes-approvals'
import type { HermesRuntime } from './hermes'
import { HERMES_ADMISSION_TIMEOUT_MS } from './hermes-contract'

export type Frame = Record<string, unknown>
export type EmitFrame = (frame: Frame) => void

export interface ChatBridgeOptions {
  baseUrl: string
  apiKey: string
  runtime: HermesRuntime
  emit: EmitFrame
  /** Bounds every non-streaming request. */
  timeoutMs?: number
  streamTimeoutMs?: number
  reconcileTimeoutMs?: number
  pollIntervalMs?: number
  approvalTimeoutMs?: number
  admissionTimeoutMs?: number
  fetchImpl?: typeof fetch
}

const DEFAULT_TIMEOUT_MS = 15_000
const APPROVAL_TIMEOUT_MS = 10 * 60_000
const STREAM_TIMEOUT_MS = 15 * 60_000
const RECONCILE_TIMEOUT_MS = 12 * 60_000
const MAX_ACKNOWLEDGED_RUNS = 256
function isPermanentRunError(err: unknown): err is Error {
  const status = (err as { status?: number } | null)?.status
  // A missing or consumed stream and a run conflict can be checked with GET.
  return typeof status === 'number' && status >= 400 && status < 500
    && ![404, 408, 409, 429].includes(status)
}

const TERMINAL_RUN_STATES = new Set(['completed', 'failed', 'cancelled', 'interrupted'])
const ACTIVE_RUN_STATES = new Set(['queued', 'running', 'stopping', 'waiting_for_approval'])

class HermesHttpError extends Error {
  constructor(readonly status: number, path: string, readonly code?: string, readonly retryAfter?: string | null) {
    const authError = status === 401 || status === 403 ? ' authentication failed' : ''
    super(`Hermes${authError}: HTTP ${status} (${path})`)
  }
}

function retryAfterMs(header?: string | null): number {
  if (!header) return 0
  if (/^\d+$/.test(header)) return Number(header) * 1_000
  const date = Date.parse(header)
  return Number.isNaN(date) ? 0 : Math.max(0, date - Date.now())
}

function unknownIdentity(run: Record<string, unknown>) {
  if (run.status !== 'unknown' || typeof run.admission_id !== 'string' || !run.admission_id
    || typeof run.execution_generation !== 'number' || !Number.isSafeInteger(run.execution_generation)) return
  return { admission_id: run.admission_id, execution_generation: run.execution_generation }
}

interface RunState {
  sessionKey: string
  text: string
  notice?: string
  acknowledged?: boolean
  controller: AbortController
}

/** Methods the browser sends that Hermes must answer instead of the Gateway. */
const HANDLED = new Set([
  'chat.send',
  'chat.abort',
  'chat.history',
  'sessions.list',
  'models.list',
  'agents.list',
  'sessions.patch',
  'sessions.usage.logs',
  'question.list',
  'exec.approval.list',
  'exec.approval.resolve',
  'plugin.approval.list',
])

export class UnsupportedOnHermes extends Error {
  constructor(what: string) {
    super(`${what} is not supported by the Hermes backend`)
    this.name = 'UnsupportedOnHermes'
  }
}

export class HermesChatBridge {
  private seq = 0
  private activeRuns = new Map<string, RunState>()
  private unknownRuns = new Map<string, { state: RunState; identity: NonNullable<ReturnType<typeof unknownIdentity>> }>()
  private readonly abortRequests = new Map<string, Promise<unknown>>()
  private readonly acknowledgedRuns = new Set<string>()
  private readonly fetchImpl: typeof fetch
  private readonly approvals: HermesApprovals

  constructor(private readonly opts: ChatBridgeOptions) {
    this.fetchImpl = opts.fetchImpl ?? fetch
    this.approvals = new HermesApprovals({
      timeoutMs: opts.approvalTimeoutMs ?? APPROVAL_TIMEOUT_MS,
      emit: (event, payload) => opts.emit({ type: 'event', event, payload }),
      respond: async (runId, body) => {
        try {
          await this.http(`/v1/runs/${encodeURIComponent(runId)}/approval`, {
            method: 'POST',
            body: JSON.stringify(body),
          })
          return true
        } catch (err) {
          if (err instanceof HermesHttpError && err.status === 409
            && (err.code === 'approval_not_pending' || err.code === 'approval_not_active'
              || (err.code === 'stale_generation' && body.execution_generation !== undefined))) return false
          throw err
        }
      },
    })
  }

  static handles(method: string): boolean {
    return HANDLED.has(method)
  }

  async call(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    switch (method) {
      case 'chat.send':
        return this.chatSend(params)
      case 'chat.abort':
        return this.chatAbort(params)
      case 'chat.history':
        return this.chatHistory(params)
      case 'sessions.list':
        return { sessions: await this.opts.runtime.listSessions({ limit: 200 }) }
      case 'models.list':
        return this.modelsList()
      case 'agents.list':
        return { agents: await this.opts.runtime.listAgents() }
      case 'sessions.patch':
        return this.sessionsPatch(params)
      case 'sessions.usage.logs':
        return { entries: [] }
      case 'question.list':
        return { questions: [] }
      case 'exec.approval.list':
        return { approvals: this.approvals.list() }
      case 'exec.approval.resolve':
        return this.approvals.resolve(String(params.id ?? ''), params.decision as ApprovalDecision)
      case 'plugin.approval.list':
        return { approvals: [] }
      default:
        throw new UnsupportedOnHermes(method)
    }
  }

  private async http(path: string, init?: RequestInit): Promise<Response> {
    const res = await this.fetchImpl(`${this.opts.baseUrl}${path}`, {
      ...init,
      signal: init?.signal ?? AbortSignal.timeout(this.opts.timeoutMs ?? DEFAULT_TIMEOUT_MS),
      headers: {
        Authorization: `Bearer ${this.opts.apiKey}`,
        'Content-Type': 'application/json',
        ...init?.headers,
      },
    })
    if (!res.ok) {
      let code: string | undefined
      if (res.status === 409 || res.status === 503) {
        const body = await res.json().catch(() => null) as { code?: string; error?: { code?: string } } | null
        code = body?.error?.code ?? body?.code
      } else {
        void res.body?.cancel().catch(() => {})
      }
      throw new HermesHttpError(res.status, path, code, res.headers.get('Retry-After'))
    }
    return res
  }

  private async modelsList(): Promise<unknown> {
    const res = await this.http('/v1/models')
    const body = (await res.json()) as { data?: Array<{ id?: string; owned_by?: string }> }
    return {
      models: (body.data ?? []).map((m) => ({
        id: m.id ?? '',
        name: m.id ?? '',
        provider: m.owned_by ?? 'hermes',
      })),
    }
  }

  /** Only the title is writable on a Hermes session; anything else must say so. */
  private async sessionsPatch(params: Record<string, unknown>): Promise<unknown> {
    const key = String(params.key ?? params.sessionKey ?? '')
    const unsupported = Object.keys(params).filter((k) => !['key', 'sessionKey', 'title'].includes(k))
    if (unsupported.length) throw new UnsupportedOnHermes(`sessions.patch ${unsupported.join(', ')}`)
    if (!key) throw new Error('sessions.patch requires a session key')
    await this.http(`/api/sessions/${encodeURIComponent(key)}`, {
      method: 'PATCH',
      body: JSON.stringify({ title: params.title }),
    })
    return { ok: true }
  }

  private async chatHistory(params: Record<string, unknown>): Promise<unknown> {
    const key = String(params.sessionKey ?? '')
    if (!key) return { messages: [] }
    const limit = typeof params.limit === 'number' ? params.limit : 200
    const withUnknown = (messages: unknown[]) => {
      const unknownRunId = [...this.unknownRuns].find(([, run]) => run.state.sessionKey === key)?.[0]
      return { messages, ...(unknownRunId ? { unknownRunId } : {}) }
    }
    // A session that does not exist yet is an empty transcript (the chat panel
    // opens on a key before the first turn creates it) — but ONLY a 404 means
    // that. Swallowing every error would render a dead backend as "no messages",
    // the same failure the cron contract exists to prevent.
    try {
      const messages = await this.opts.runtime.getHistory(key, { limit })
      return withUnknown(messages)
    } catch (err) {
      if ((err as { status?: number }).status === 404) return withUnknown([])
      throw err
    }
  }

  private async chatAbort(params: Record<string, unknown>): Promise<unknown> {
    // Stop can arrive before the first chat event identifies the run.
    // Fall back to this session's active run when the browser has no runId.
    const sessionKey = String(params.sessionKey ?? '')
    const runId = String(params.runId ?? '') || this.activeRunFor(sessionKey)
    if (!runId) return { ok: false }
    if (this.acknowledgedRuns.has(runId)) return { ok: true }
    const pending = this.abortRequests.get(runId)
    if (pending) return pending

    // Share the request until settlement, including the Stop-to-acknowledge fallback.
    const request = this.abortRun(runId, sessionKey)
    this.abortRequests.set(runId, request)
    try {
      return await request
    } finally {
      this.abortRequests.delete(runId)
    }
  }

  private async abortRun(runId: string, sessionKey: string): Promise<unknown> {
    const path = `/v1/runs/${encodeURIComponent(runId)}`
    let identity = this.unknownRuns.get(runId)?.identity
    if (!identity) {
      try {
        await this.http(`${path}/stop`, { method: 'POST', body: '{}' })
        return { ok: true }
      } catch (err) {
        if (!(err instanceof HermesHttpError) || err.status !== 409 || err.code !== 'unknown_execution') throw err
        const res = await this.http(path)
        identity = unknownIdentity(await res.json() as Record<string, unknown>)
        if (!identity) throw err
      }
    }
    await this.http(`${path}/resolve-unknown`, { method: 'POST', body: JSON.stringify(identity) })
    const state = this.unknownRuns.get(runId)?.state ?? this.activeRuns.get(runId)
    this.unknownRuns.delete(runId)
    this.acknowledgedRuns.add(runId)
    if (this.acknowledgedRuns.size > MAX_ACKNOWLEDGED_RUNS) {
      const oldest = this.acknowledgedRuns.values().next()
      if (!oldest.done) this.acknowledgedRuns.delete(oldest.value)
    }
    if (state) {
      // The pump can still hold a snapshot taken before resolve-unknown committed.
      state.acknowledged = true
      state.controller.abort()
    }
    this.emitChat(this.chatPayload(runId, state?.sessionKey ?? sessionKey, 'aborted', state ? this.withNotice(state) : ''))
    return { ok: true }
  }

  /** Newest still-running run for a session, if any. */
  private activeRunFor(sessionKey: string): string {
    for (const [runId, run] of this.unknownRuns) {
      if (run.state.sessionKey === sessionKey) return runId
    }
    for (const [runId, state] of [...this.activeRuns].reverse()) {
      if (state.sessionKey === sessionKey && !state.acknowledged) return runId
    }
    return ''
  }

  /**
   * Start a turn. Returns as soon as Hermes accepts it — the reply arrives as
   * `chat` event frames, exactly as the Gateway's own `chat.send` behaves.
   */
  private async chatSend(params: Record<string, unknown>): Promise<unknown> {
    const sessionKey = String(params.sessionKey ?? '')
    const message = String(params.message ?? '')
    // The composer can attach images. `/v1/runs` takes text only, so accepting
    // them silently would drop the attachment with no error and leave the user
    // wondering why the agent ignored their screenshot.
    if (Array.isArray(params.attachments) && params.attachments.length > 0) {
      throw new UnsupportedOnHermes('chat.send attachments')
    }
    const res = await this.submitRun({
      method: 'POST',
      headers: { 'Idempotency-Key': typeof params.idempotencyKey === 'string' && params.idempotencyKey
        ? params.idempotencyKey : randomUUID() },
      body: JSON.stringify({ input: message, ...(sessionKey ? { session_id: sessionKey } : {}) }),
    })
    const body = (await res.json()) as { run_id?: string }
    const runId = body.run_id ?? ''
    if (!runId) throw new Error('Hermes did not return a run_id')
    // Hermes has a single subscriber queue per run. Retries must share the pump.
    void this.pump(runId, sessionKey)
    return { ok: true, runId }
  }

  private async submitRun(init: RequestInit): Promise<Response> {
    const budget = this.opts.admissionTimeoutMs ?? HERMES_ADMISSION_TIMEOUT_MS
    const deadline = performance.now() + budget
    const deadlineSignal = AbortSignal.timeout(budget)
    let backoff = 250
    let draining = false
    while (performance.now() < deadline && !deadlineSignal.aborted) {
      try {
        return await this.http('/v1/runs', {
          ...init,
          signal: AbortSignal.any([deadlineSignal, AbortSignal.timeout(this.opts.timeoutMs ?? DEFAULT_TIMEOUT_MS)]),
        })
      } catch (err) {
        if (draining && deadlineSignal.aborted) break
        if (!(err instanceof HermesHttpError) || err.status !== 503 || err.code !== 'runtime_draining') throw err
        draining = true
        const wait = Math.max(backoff, retryAfterMs(err.retryAfter))
        if (wait >= deadline - performance.now()) break
        await delay(wait)
        backoff = Math.min(4_000, backoff * 2)
      }
    }
    throw new Error(`Hermes is still recovering (runtime_draining). Chat admission was unavailable within ${budget / 1_000}s.`)
  }

  private emitChat(payload: Record<string, unknown>): void {
    this.opts.emit({ type: 'event', event: 'chat', payload })
  }

  /** Consume the single upstream stream, then use run GET to recover from any disconnect. */
  async pump(runId: string, sessionKey: string): Promise<void> {
    if (this.activeRuns.has(runId) || this.unknownRuns.has(runId) || this.acknowledgedRuns.has(runId)) return
    const path = `/v1/runs/${encodeURIComponent(runId)}`
    const state: RunState = { sessionKey, text: '', controller: new AbortController() }
    this.activeRuns.set(runId, state)
    const legacyTools = new Map<string, string[]>()
    try {
      try {
        const signal = AbortSignal.any([
          state.controller.signal,
          AbortSignal.timeout(this.opts.streamTimeoutMs ?? STREAM_TIMEOUT_MS),
        ])
        const res = await this.http(`${path}/events`, { signal })
        for await (const evt of readSse(res)) {
          if (state.acknowledged) return
          if (evt.event === 'message.delta') {
            state.text += String(evt.delta ?? '')
            this.emitChat(this.chatPayload(runId, sessionKey, 'delta', this.withNotice(state)))
          } else if (evt.event === 'tool.started' || evt.event === 'tool.completed') {
            this.emitTool(runId, sessionKey, evt, legacyTools)
          } else if (evt.event === 'approval.request') {
            this.approvals.request(runId, sessionKey, evt, this.approvalTimeout(runId, sessionKey, state))
          } else if (evt.event === 'approval.responded') {
            this.approvals.responded(runId, evt.request_id)
          } else if (evt.event === 'approval.settled') {
            this.approvals.settled(runId, evt)
          } else if (typeof evt.event === 'string' && evt.event.startsWith('run.')) {
            const status = evt.event.slice(4)
            if (TERMINAL_RUN_STATES.has(status)) {
              await this.approvals.waitForExpiry(runId)
              this.emitTerminal(runId, sessionKey, status, evt, state)
              return
            }
          }
        }
      } catch (err) {
        if (state.acknowledged) return
        if (isPermanentRunError(err)) {
          this.emitError(runId, sessionKey, this.withNotice(state, err.message))
          return
        }
      }
      if (!state.acknowledged) await this.reconcile(path, runId, sessionKey, state)
    } finally {
      this.approvals.clearRun(runId)
      this.activeRuns.delete(runId)
    }
  }

  private withNotice(state: RunState, text = state.text): string {
    return [state.notice, text].filter(Boolean).join('\n\n')
  }

  private approvalTimeout(runId: string, sessionKey: string, state: RunState) {
    return (accepted: boolean) => {
      if (state.acknowledged) return
      state.notice = accepted
        ? 'Hermes 審核逾時，已自動拒絕。'
        : 'Hermes 審核逾時，無法送出拒絕，正在停止執行。'
      this.emitChat(this.chatPayload(runId, sessionKey, 'delta', this.withNotice(state)))
      if (!accepted) state.controller.abort()
    }
  }

  private emitTool(runId: string, sessionKey: string, evt: Record<string, unknown>, tools: Map<string, string[]>): void {
    const name = String(evt.tool ?? 'tool')
    const pending = tools.get(name) ?? []
    const started = evt.event === 'tool.started'
    const nativeId = typeof evt.tool_call_id === 'string' && evt.tool_call_id
    const toolCallId = nativeId || (started ? `${runId}:tool:${++this.seq}` : pending.shift())
    if (!toolCallId) return
    if (!nativeId && started) {
      pending.push(toolCallId)
      tools.set(name, pending)
    } else if (!nativeId && !pending.length) {
      tools.delete(name)
    }
    this.emitChat({
      stream: 'tool', runId, sessionKey, ts: Date.now(),
      data: {
        toolCallId, name, phase: started ? 'start' : 'result',
        ...(started ? { args: evt.preview } : { result: evt.error ? 'error' : 'ok' }),
      },
    })
  }

  private emitTerminal(runId: string, sessionKey: string, status: string, run: Record<string, unknown>, state: RunState): void {
    if (state.acknowledged) return
    if (status === 'completed') {
      this.emitChat(this.chatPayload(runId, sessionKey, 'final', this.withNotice(state, String(run.output ?? state.text))))
    } else if (status === 'cancelled' || status === 'interrupted') {
      this.emitChat(this.chatPayload(runId, sessionKey, 'aborted', this.withNotice(state)))
    } else if (status === 'failed') {
      this.emitError(runId, sessionKey, this.withNotice(state, String(run.error ?? 'Hermes run failed')))
    }
  }

  private emitError(runId: string, sessionKey: string, errorMessage: string): void {
    this.emitChat({ ...this.chatPayload(runId, sessionKey, 'error', ''), errorMessage })
  }

  private async reconcile(path: string, runId: string, sessionKey: string, state: RunState): Promise<void> {
    const deadline = Date.now() + (this.opts.reconcileTimeoutMs ?? RECONCILE_TIMEOUT_MS)
    let waitingSince: number | undefined
    let lastStatus: string | undefined
    const pollInterval = this.opts.pollIntervalMs ?? 1_000
    let consecutiveFailures = 0
    while (Date.now() < deadline && !state.controller.signal.aborted) {
      try {
        const timeout = Math.max(1, Math.min(deadline - Date.now(), this.opts.timeoutMs ?? DEFAULT_TIMEOUT_MS))
        const res = await this.http(path, { signal: AbortSignal.any([state.controller.signal, AbortSignal.timeout(timeout)]) })
        const run = await res.json() as Record<string, unknown>
        if (state.acknowledged) return
        const status = String(run.status ?? '')
        lastStatus = status
        consecutiveFailures = 0
        const identity = unknownIdentity(run)
        if (identity) {
          this.unknownRuns.set(runId, { state, identity })
          this.emitChat(this.chatPayload(runId, sessionKey, 'unknown', this.withNotice(state)))
          return
        }
        if (TERMINAL_RUN_STATES.has(status)) {
          await this.approvals.waitForExpiry(runId)
          this.emitTerminal(runId, sessionKey, status, run, state)
          return
        }
        if (Array.isArray(run.pending_controls)) {
          this.approvals.recover(runId, sessionKey, run.pending_controls, this.approvalTimeout(runId, sessionKey, state))
        }
        if (status === 'waiting_for_approval' && !this.approvals.hasPending(runId)) {
          // Run GET has no request ID. A missed prompt can only be stopped.
          waitingSince ??= Date.now()
          if (Date.now() - waitingSince >= (this.opts.approvalTimeoutMs ?? APPROVAL_TIMEOUT_MS)) break
        } else {
          waitingSince = undefined
        }
      } catch (err) {
        if (state.acknowledged) return
        if (isPermanentRunError(err)) {
          this.emitError(runId, sessionKey, this.withNotice(state, err.message))
          return
        }
        if ((err as { status?: number } | null)?.status === 404) break
        consecutiveFailures++
      }
      const remaining = deadline - Date.now()
      if (remaining > 0) {
        const interval = Math.min(pollInterval * 2 ** Math.min(consecutiveFailures, 4), Math.max(pollInterval, 10_000))
        await delay(Math.min(remaining, interval), undefined, { signal: state.controller.signal }).catch(() => {})
      }
    }

    await this.approvals.waitForExpiry(runId)
    if (state.acknowledged) return
    if (state.controller.signal.aborted || lastStatus === 'waiting_for_approval') {
      let message: string
      try {
        await this.http(`${path}/stop`, { method: 'POST', body: '{}' })
        message = 'Hermes 審核逾時，已要求停止執行。'
      } catch {
        message = 'Hermes 審核逾時，無法停止執行。'
      }
      if (!state.acknowledged) this.emitError(runId, sessionKey, this.withNotice(state, message))
      return
    }
    const detail = lastStatus && ACTIVE_RUN_STATES.has(lastStatus) ? ` (last status: ${lastStatus})` : ''
    this.emitError(runId, sessionKey, this.withNotice(state, `Hermes run result could not be confirmed${detail}`))
  }

  private chatPayload(runId: string, sessionKey: string, state: string, text: string): Record<string, unknown> {
    return {
      runId,
      sessionKey,
      seq: ++this.seq,
      state,
      message: { role: 'assistant', content: [{ type: 'text', text }], timestamp: Date.now() },
    }
  }
}

/**
 * What `/ws` should do with one browser frame.
 *
 * Extracted from server.ts so the routing decision is testable: a malformed
 * frame must not take the socket down, and an RPC the backend cannot serve must
 * be ANSWERED (the browser's sendRpc waits 30s before giving up, so a dropped
 * frame stalls the UI rather than failing it).
 *
 * `null` means "not ours — forward to the Gateway verbatim", which is the whole
 * of the OpenClaw path.
 */
export function routeBrowserFrame(
  raw: string,
  bridge: HermesChatBridge | null,
): { id: string; method: string; params: Record<string, unknown> } | null {
  if (!bridge) return null
  let frame: unknown
  try {
    frame = JSON.parse(raw)
  } catch {
    return null
  }
  if (typeof frame !== 'object' || frame === null) return null
  const f = frame as { type?: unknown; id?: unknown; method?: unknown; params?: unknown }
  if (f.type !== 'req' || typeof f.method !== 'string') return null
  return {
    id: String(f.id ?? ''),
    method: f.method,
    params: (typeof f.params === 'object' && f.params !== null ? f.params : {}) as Record<string, unknown>,
  }
}

/** The `{type:'res'}` frame the browser's pending-RPC map is waiting for. */
export function rpcResponseFrame(id: string, result: { ok: true; payload: unknown } | { ok: false; error: unknown }): Frame {
  return result.ok
    ? { type: 'res', id, ok: true, payload: result.payload }
    : {
        type: 'res',
        id,
        ok: false,
        error: { message: result.error instanceof Error ? result.error.message : String(result.error) },
      }
}

/** Minimal SSE reader: yields each `data:` payload parsed as JSON. */
export async function* readSse(res: Response): AsyncGenerator<Record<string, unknown>> {
  const body = res.body
  if (!body) return
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      let nl: number
      while ((nl = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nl).trim()
        buffer = buffer.slice(nl + 1)
        if (!line.startsWith('data:')) continue
        const json = line.slice(5).trim()
        if (!json) continue
        try {
          yield JSON.parse(json) as Record<string, unknown>
        } catch {
          // A partial or non-JSON line is not worth killing the stream over.
        }
      }
    }
  } finally {
    void reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}
