import { describe, it, expect, vi } from 'vitest'
import { HermesChatBridge, UnsupportedOnHermes, type ChatBridgeOptions } from '@/lib/agent-runtime/chat-bridge'
import { HermesRuntime } from '@/lib/agent-runtime/hermes'
import { applyInteractionEvent, approvalResolveRequest, seedInteractions } from '@/lib/openclaw/interactions'
import native from './fixtures/hermes-0.21.5-runs.json'
import canonical from './fixtures/hermes-0.23.6-runs.json'

/**
 * The bridge exists so no React file has to change. These pin the frame shapes
 * `websocket.tsx` demultiplexes and `use-chat-session.ts` consumes — if they
 * drift, the chat window breaks in ways no type checker would catch.
 */

const BASE = 'http://hermes.test'

function sseResponse(events: Array<Record<string, unknown>>): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const enc = new TextEncoder()
      for (const e of events) controller.enqueue(enc.encode(`data: ${JSON.stringify(e)}\n\n`))
      controller.close()
    },
  })
  return new Response(body, { status: 200 })
}

function liveSse(initial: Record<string, unknown>[] = []) {
  let stream!: ReadableStreamDefaultController<Uint8Array>
  const emit = (event: Record<string, unknown>) =>
    stream.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`))
  const response = new Response(new ReadableStream<Uint8Array>({
    start(controller) {
      stream = controller
      for (const event of initial) emit(event)
    },
  }))
  return { response, emit, close: () => stream.close() }
}

function json(value: unknown): Response {
  return new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } })
}

function makeBridge(routes: Record<string, (init?: RequestInit) => Response | Promise<Response>>, options: Partial<ChatBridgeOptions> = {}) {
  const frames: Record<string, unknown>[] = []
  const fetchImpl = vi.fn(async (url: string | URL, init?: RequestInit) => {
    const path = String(url).replace(BASE, '')
    const key = Object.keys(routes).find((r) => path.startsWith(r))
    return key ? routes[key](init) : new Response('nope', { status: 404 })
  }) as unknown as typeof fetch

  const bridge = new HermesChatBridge({
    baseUrl: BASE,
    apiKey: 'k',
    // The runtime MUST get the same stub. It used to keep the global fetch, so
    // anything delegated to it (chat.history, sessions.list, agents.list) quietly
    // hit the network and the test asserted on a DNS failure instead of on Hermes.
    runtime: new HermesRuntime({ baseUrl: BASE, apiKey: 'k', fetchImpl }),
    emit: (f) => frames.push(f),
    fetchImpl,
    ...options,
  })
  return { bridge, frames, fetchImpl }
}

const chatPayloads = (frames: Record<string, unknown>[]) =>
  frames
    .filter((f) => f.event === 'chat')
    .map((f) => f.payload as Record<string, unknown>)
    .filter((p) => p.stream !== 'tool')

describe('Hermes run admission', () => {
  it.each(['same-key', undefined])('retries runtime_draining after Retry-After with a stable key (%s)', async (idempotencyKey) => {
    const requests: Array<{ key: string | null; body: RequestInit['body']; time: number }> = []
    const { bridge } = makeBridge({
      '/v1/runs/r1/events': () => sseResponse([native.terminal]),
      '/v1/runs': (init) => {
        requests.push({ key: new Headers(init?.headers).get('Idempotency-Key'), body: init?.body, time: Date.now() })
        return requests.length === 1
          ? Response.json(canonical.draining, { status: 503, headers: { 'Retry-After': '1' } })
          : Response.json({ ...native.submitted, run_id: 'r1' }, { status: 202 })
      },
    })
    await expect(bridge.call('chat.send', { sessionKey: 's1', message: 'hello', idempotencyKey })).resolves.toEqual({ ok: true, runId: 'r1' })
    expect(requests).toHaveLength(2)
    expect(requests[0].key).toEqual(idempotencyKey ?? expect.any(String))
    expect(requests[1]).toMatchObject({ key: requests[0].key, body: requests[0].body })
    expect(requests[1].time - requests[0].time).toBeGreaterThanOrEqual(990)
  })

  it('fails clearly when Retry-After exceeds the admission budget', async () => {
    const submit = vi.fn(() => Response.json(canonical.draining, { status: 503, headers: { 'Retry-After': '120' } }))
    const { bridge } = makeBridge({ '/v1/runs': submit }, { admissionTimeoutMs: 500 })
    await expect(bridge.call('chat.send')).rejects.toThrow(/admission.*0.5s/)
    expect(submit).toHaveBeenCalledTimes(1)
  })

  it.each(['admission_queued', 'storage_unavailable', undefined])('does not resubmit a different 503 (%s)', async (code) => {
    const submit = vi.fn(() => Response.json({ error: { code } }, { status: 503 }))
    const { bridge } = makeBridge({ '/v1/runs': submit })
    await expect(bridge.call('chat.send')).rejects.toThrow(/HTTP 503/)
    expect(submit).toHaveBeenCalledTimes(1)
  })
})

describe('HermesChatBridge streaming', () => {
  it('accumulates deltas — the browser expects the full text, not fragments', async () => {
    const { bridge, frames } = makeBridge({
      '/v1/runs/r1/events': () =>
        sseResponse([
          { event: 'message.delta', delta: 'Hel' },
          { event: 'message.delta', delta: 'lo ' },
          { event: 'message.delta', delta: 'world' },
          { event: 'run.completed', output: 'Hello world' },
        ]),
    })

    await bridge.pump('r1', 'sess-1')

    const texts = chatPayloads(frames).map(
      (p) => ((p.message as any).content[0].text as string),
    )
    expect(texts).toEqual(['Hel', 'Hello ', 'Hello world', 'Hello world'])
  })

  it('emits frames in the exact shape websocket.tsx demultiplexes', async () => {
    const { bridge, frames } = makeBridge({
      '/v1/runs/r1/events': () => sseResponse([{ event: 'run.completed', output: 'done' }]),
    })

    await bridge.pump('r1', 'sess-1')

    expect(frames[0]).toMatchObject({ type: 'event', event: 'chat' })
    const p = frames[0].payload as Record<string, unknown>
    expect(p).toMatchObject({ runId: 'r1', sessionKey: 'sess-1', state: 'final' })
    expect(typeof p.seq).toBe('number')
    expect((p.message as any).role).toBe('assistant')
    expect((p.message as any).content[0]).toMatchObject({ type: 'text', text: 'done' })
  })

  it('gives tool events a synthetic id so the UI does not drop them', async () => {
    const { bridge, frames } = makeBridge({
      '/v1/runs/r1/events': () =>
        sseResponse([
          { event: 'tool.started', tool: 'terminal', preview: 'echo hi' },
          { event: 'tool.completed', tool: 'terminal', error: false },
          { event: 'run.completed', output: 'hi' },
        ]),
    })

    await bridge.pump('r1', 'sess-1')

    const tools = frames
      .map((f) => f.payload as Record<string, unknown>)
      .filter((p) => p.stream === 'tool')
      .map((p) => p.data as Record<string, unknown>)

    expect(tools).toHaveLength(2)
    expect(tools[0].toolCallId).toBeTruthy()
    // start and completion must share an id or the UI shows two orphan calls
    expect(tools[1].toolCallId).toBe(tools[0].toolCallId)
    expect(tools.map((t) => t.phase)).toEqual(['start', 'result'])
  })

  it('pairs out-of-order completions by native call ID and preserves the legacy name queue', async () => {
    const { bridge, frames } = makeBridge({
      '/v1/runs/r1/events': () => sseResponse([
        ...canonical.tools.slice(0, 2),
        { ...native.toolStart, preview: 'legacy-first' },
        { ...native.toolStart, preview: 'legacy-second' },
        ...canonical.tools.slice(2),
        { ...native.toolComplete, error: true },
        native.toolComplete,
        native.terminal,
      ]),
    })
    await bridge.pump('r1', 'sess-1')
    const tools = frames.map(frame => frame.payload as { stream?: string; data: { toolCallId: string; result?: string } })
      .filter(payload => payload.stream === 'tool').map(payload => payload.data)
    expect(tools.slice(4)).toMatchObject([
      { toolCallId: tools[1].toolCallId, result: 'error' },
      { toolCallId: tools[0].toolCallId, result: 'ok' },
      { toolCallId: tools[2].toolCallId, result: 'error' },
      { toolCallId: tools[3].toolCallId, result: 'ok' },
    ])
    expect(tools.slice(0, 2)).toMatchObject([{ toolCallId: 'call-a' }, { toolCallId: 'call-b' }])
  })

  it('maps run.failed to an error frame with a message', async () => {
    const { bridge, frames } = makeBridge({
      '/v1/runs/r1/events': () => sseResponse([{ event: 'run.failed', error: 'provider auth failed' }]),
    })

    await bridge.pump('r1', 'sess-1')

    expect(chatPayloads(frames)[0]).toMatchObject({ state: 'error', errorMessage: 'provider auth failed' })
  })

  it('maps run.cancelled to aborted, keeping the partial text', async () => {
    const { bridge, frames } = makeBridge({
      '/v1/runs/r1/events': () =>
        sseResponse([{ event: 'message.delta', delta: 'partial' }, { event: 'run.cancelled' }]),
    })

    await bridge.pump('r1', 'sess-1')

    const last = chatPayloads(frames).at(-1)!
    expect(last.state).toBe('aborted')
    expect((last.message as any).content[0].text).toBe('partial')
  })

  it('turns a stream failure into an error frame rather than a silent hang', async () => {
    const { bridge, frames } = makeBridge({})
    await bridge.pump('r1', 'sess-1')

    expect(chatPayloads(frames)[0]).toMatchObject({ state: 'error' })
  })

  /**
   * The spinner bug: the browser sets isStreaming on send and clears it only on
   * a terminal frame. A stream that just ends — no run.completed, no error —
   * used to emit nothing at all, leaving the chat window turning forever.
   */
  it('closes the turn when the stream ends with no terminal event', async () => {
    const { bridge, frames } = makeBridge({
      '/v1/runs/r1/events': () => sseResponse([{ event: 'message.delta', delta: 'partial' }]),
      '/v1/runs/r1': () => json({ status: 'completed', output: 'partial' }),
    })

    await bridge.pump('r1', 'sess-1')

    const last = chatPayloads(frames).at(-1)!
    expect(last.state).toBe('final')
    expect((last.message as any).content[0].text).toBe('partial')
  })

  it('reports the run as failed when reconciling finds a failure', async () => {
    const { bridge, frames } = makeBridge({
      '/v1/runs/r1/events': () => sseResponse([]),
      '/v1/runs/r1': () => json({ status: 'failed', error: 'provider down' }),
    })

    await bridge.pump('r1', 'sess-1')

    expect(chatPayloads(frames).at(-1)).toMatchObject({ state: 'error', errorMessage: 'provider down' })
  })

  it('still closes the turn when even the reconcile call fails', async () => {
    const { bridge, frames } = makeBridge({
      '/v1/runs/r1/events': () => sseResponse([{ event: 'message.delta', delta: 'half' }]),
      // no route for GET /v1/runs/r1 -> 404
    })

    await bridge.pump('r1', 'sess-1')

    const last = chatPayloads(frames).at(-1)!
    expect(last.state).toBe('error')
    expect(String(last.errorMessage)).toMatch(/run result could not be confirmed/)
  })
})

describe('Hermes canonical run controls', () => {
  const run = '/v1/runs/canonical'
  const session = 'session-canonical'
  const request = { event: 'approval.request', ...canonical.prompt }
  const settled = { event: 'approval.settled', prompt_id: canonical.prompt.prompt_id, execution_generation: canonical.prompt.execution_generation }

  it.each([['allow-once', 'once'], ['deny', 'deny']])('recovers the pending prompt from GET and sends %s with its generation', async (decision, choice) => {
    const respond = vi.fn((_init?: RequestInit) => json({ run_id: 'canonical' }))
    const { bridge, frames } = makeBridge({
      [`${run}/events`]: () => sseResponse([]),
      [`${run}/approval`]: respond,
      [run]: () => json(respond.mock.calls.length
        ? { status: 'completed', pending_controls: [], output: 'done' }
        : { status: 'waiting_for_approval', pending_controls: [canonical.prompt, { kind: 'clarify' }] }),
    }, { pollIntervalMs: 10 })
    const pump = bridge.pump('canonical', session)
    await vi.waitFor(() => expect(frames[0]?.event).toBe('exec.approval.requested'))
    const [item] = seedInteractions({ exec: await bridge.call('exec.approval.list') })
    expect(item).toMatchObject({ command: canonical.prompt.command })
    await expect(bridge.call('exec.approval.resolve', { id: item.id, decision })).resolves.toEqual({ ok: true })
    expect(JSON.parse(respond.mock.calls[0][0]?.body as string)).toEqual({
      request_id: canonical.prompt.prompt_id, execution_generation: canonical.prompt.execution_generation, choice,
    })
    await pump
    expect(chatPayloads(frames).at(-1)).toMatchObject({ state: 'final' })
  })

  it('closes only the matching generation on approval.settled and removes a missed settlement on polling', async () => {
    const stream = liveSse([request, { ...settled, execution_generation: 1 }])
    let controls = [canonical.prompt]
    const { bridge, frames } = makeBridge({
      [`${run}/events`]: () => stream.response,
      [run]: () => json({ status: 'running', pending_controls: controls }),
    }, { pollIntervalMs: 10, reconcileTimeoutMs: 150 })
    const pump = bridge.pump('canonical', session)
    await vi.waitFor(() => expect(frames.map(f => f.event)).toEqual(['exec.approval.requested']))
    stream.emit(settled)
    await vi.waitFor(() => expect(frames.map(f => f.event)).toEqual(['exec.approval.requested', 'exec.approval.resolved']))
    stream.emit({ ...request, prompt_id: 'second-prompt' })
    await vi.waitFor(() => expect(frames.at(-1)?.event).toBe('exec.approval.requested'))
    controls = []
    stream.close()
    await pump
    expect(frames.filter(f => f.event === 'exec.approval.resolved')).toHaveLength(2)
  })

  it('clears a stale approval as already settled on HTTP 409 approval_not_pending', async () => {
    const stream = liveSse([request])
    const { bridge, frames } = makeBridge({
      [`${run}/events`]: () => stream.response,
      [`${run}/approval`]: () => Response.json(canonical.approvalInactive, { status: 409 }),
    })
    const pump = bridge.pump('canonical', session)
    await vi.waitFor(() => expect(frames[0]?.event).toBe('exec.approval.requested'))
    const [item] = seedInteractions({ exec: await bridge.call('exec.approval.list') })
    await expect(bridge.call('exec.approval.resolve', { id: item.id, decision: 'allow-once' })).resolves.toEqual({ ok: true })
    await expect(bridge.call('exec.approval.list')).resolves.toEqual({ approvals: [] })
    stream.emit(native.terminal)
    stream.close()
    await pump
  })

  it('exposes a lost execution after stream loss and acknowledges the exact admission', async () => {
    const respond = vi.fn((_init?: RequestInit) => json({ outcome: 'interrupted' }))
    const stop = vi.fn()
    const { bridge, frames } = makeBridge({
      [`${run}/events`]: () => sseResponse([{ event: 'message.delta', delta: 'partial' }]),
      [`${run}/resolve-unknown`]: respond,
      [`${run}/stop`]: stop,
      [run]: () => json(canonical.unknown),
    })
    await bridge.pump('canonical', session)
    expect(chatPayloads(frames).at(-1)).toMatchObject({ state: 'unknown', runId: 'canonical' })
    await expect(bridge.call('chat.history', { sessionKey: session })).resolves.toMatchObject({ unknownRunId: 'canonical' })
    await expect(bridge.call('chat.abort', { sessionKey: session })).resolves.toEqual({ ok: true })
    expect(JSON.parse(respond.mock.calls[0][0]?.body as string)).toEqual({
      admission_id: canonical.unknown.admission_id, execution_generation: canonical.unknown.execution_generation,
    })
    expect(stop).not.toHaveBeenCalled()
    expect(chatPayloads(frames).at(-1)).toMatchObject({ state: 'aborted', message: { content: [{ text: 'partial' }] } })
    await expect(bridge.call('chat.history', { sessionKey: session })).resolves.toEqual({ messages: [] })
  })

  it('emits one aborted frame for two overlapping acknowledgements after reconciliation', async () => {
    let deliverFirst!: (response: Response) => void
    let deliverSecond!: (response: Response) => void
    const firstResponse = new Promise<Response>((resolve) => { deliverFirst = resolve })
    const secondResponse = new Promise<Response>((resolve) => { deliverSecond = resolve })
    const resolveUnknown = vi.fn(() => secondResponse).mockReturnValueOnce(firstResponse)
    const { bridge, frames } = makeBridge({
      [`${run}/events`]: () => sseResponse([]),
      [`${run}/resolve-unknown`]: resolveUnknown,
      [run]: () => json(canonical.unknown),
    })
    await bridge.pump('canonical', session)

    const params = { sessionKey: session, runId: 'canonical' }
    const firstAck = bridge.call('chat.abort', params)
    const secondAck = bridge.call('chat.abort', params)
    deliverFirst(json({ status: 'cancelled' }))
    const firstResult = await firstAck
    const history = await bridge.call('chat.history', { sessionKey: session })
    deliverSecond(json({ status: 'cancelled' }))

    expect(firstResult).toEqual({ ok: true })
    await expect(secondAck).resolves.toEqual({ ok: true })
    expect(history).toEqual({ messages: [] })
    expect(chatPayloads(frames).map(({ state }) => state)).toEqual(['unknown', 'aborted'])
    await expect(bridge.call('chat.abort', params)).resolves.toEqual({ ok: true })
    expect(resolveUnknown).toHaveBeenCalledTimes(1)
    expect(chatPayloads(frames).map(({ state }) => state)).toEqual(['unknown', 'aborted'])
  })

  it('retries successfully after a shared acknowledgement fails', async () => {
    const resolveUnknown = vi.fn(() => json({ run_id: 'canonical', outcome: 'interrupted' }))
      .mockImplementationOnce(() => new Response(null, { status: 500 }))
    const { bridge, frames } = makeBridge({
      [`${run}/events`]: () => sseResponse([]),
      [`${run}/resolve-unknown`]: resolveUnknown,
      [run]: () => json(canonical.unknown),
    })
    await bridge.pump('canonical', session)

    const params = { sessionKey: session }
    const results = await Promise.allSettled([
      bridge.call('chat.abort', params),
      bridge.call('chat.abort', params),
    ])
    expect(results).toEqual([
      { status: 'rejected', reason: expect.objectContaining({ status: 500 }) },
      { status: 'rejected', reason: expect.objectContaining({ status: 500 }) },
    ])
    expect(resolveUnknown).toHaveBeenCalledTimes(1)
    expect(chatPayloads(frames).map(({ state }) => state)).toEqual(['unknown'])
    await expect(bridge.call('chat.history', params)).resolves.toMatchObject({ unknownRunId: 'canonical' })

    await expect(bridge.call('chat.abort', params)).resolves.toEqual({ ok: true })
    expect(resolveUnknown).toHaveBeenCalledTimes(2)
    expect(chatPayloads(frames).map(({ state }) => state)).toEqual(['unknown', 'aborted'])
    await expect(bridge.call('chat.history', params)).resolves.toEqual({ messages: [] })
  })

  it('retains the 256 newest acknowledged runs and evicts oldest first', async () => {
    const runIds = Array.from({ length: 258 }, (_, index) => `run-${String(index).padStart(3, '0')}`)
    const stop = () => Response.json({ error: { code: 'unknown_execution' } }, { status: 409 })
    const resolveUnknown = vi.fn((runId: string) => json({ run_id: runId, outcome: 'interrupted' }))
    const routes: Record<string, () => Response> = {}
    for (const runId of runIds) {
      const path = `/v1/runs/${runId}`
      routes[`${path}/stop`] = stop
      routes[`${path}/resolve-unknown`] = () => resolveUnknown(runId)
      routes[path] = () => json({ ...canonical.unknown, admission_id: `admission-${runId}` })
    }
    const { bridge, fetchImpl } = makeBridge(routes)
    const acknowledge = (runId: string) => bridge.call('chat.abort', { sessionKey: session, runId })

    for (const runId of runIds.slice(0, 256)) {
      await acknowledge(runId)
    }
    await expect(acknowledge(runIds[0])).resolves.toEqual({ ok: true })
    expect(resolveUnknown).toHaveBeenCalledTimes(256)
    for (const runId of runIds.slice(256)) {
      await acknowledge(runId)
    }
    expect(resolveUnknown).toHaveBeenCalledTimes(258)

    vi.mocked(fetchImpl).mockClear()
    for (const runId of runIds.slice(2)) {
      await expect(acknowledge(runId)).resolves.toEqual({ ok: true })
    }
    expect(fetchImpl).not.toHaveBeenCalled()

    for (const runId of runIds.slice(0, 2)) {
      await expect(acknowledge(runId)).resolves.toEqual({ ok: true })
      expect(fetchImpl).toHaveBeenCalledWith(
        `${BASE}/v1/runs/${runId}/resolve-unknown`, expect.objectContaining({ method: 'POST' }),
      )
    }
  })

  it('acknowledges an explicitly addressed run without a local pump', async () => {
    const respond = vi.fn(() => json({ outcome: 'interrupted' }))
    const { bridge, frames } = makeBridge({
      [`${run}/stop`]: () => Response.json({ error: { code: 'unknown_execution' } }, { status: 409 }),
      [`${run}/resolve-unknown`]: respond,
      [run]: () => json(canonical.unknown),
    })
    await expect(bridge.call('chat.abort', { sessionKey: session, runId: 'canonical' })).resolves.toEqual({ ok: true })
    expect(respond).toHaveBeenCalledTimes(1)
    expect(chatPayloads(frames)).toMatchObject([{ state: 'aborted', runId: 'canonical', sessionKey: session }])
  })

  it('keeps an acknowledged run aborted when an older reconciliation response arrives', async () => {
    let markReconcileStarted!: () => void
    const reconcileStarted = new Promise<void>((resolve) => { markReconcileStarted = resolve })
    let deliverReconcile!: (response: Response) => void
    const delayedReconcile = new Promise<Response>((resolve) => { deliverReconcile = resolve })
    const getRun = vi.fn<() => Response | Promise<Response>>(() => json(canonical.unknown)).mockImplementationOnce(() => {
      markReconcileStarted()
      return delayedReconcile
    })
    const stop = vi.fn(() => Response.json({ error: { code: 'unknown_execution' } }, { status: 409 }))
    const respond = vi.fn((_init?: RequestInit) => json({ outcome: 'interrupted' }))
    const { bridge, frames } = makeBridge({
      [`${run}/events`]: () => sseResponse([]),
      [`${run}/stop`]: stop,
      [`${run}/resolve-unknown`]: respond,
      [run]: getRun,
    })
    const pump = bridge.pump('canonical', session)
    await reconcileStarted
    const staleSnapshot = json(canonical.unknown)
    const ack = await bridge.call('chat.abort', { sessionKey: session })
      .finally(() => deliverReconcile(staleSnapshot))
    await pump

    expect(ack).toEqual({ ok: true })
    expect(stop).toHaveBeenCalledTimes(1)
    expect(getRun).toHaveBeenCalledTimes(2)
    expect(respond).toHaveBeenCalledTimes(1)
    expect(respond.mock.calls[0][0]).toMatchObject({
      method: 'POST', body: JSON.stringify({
        admission_id: canonical.unknown.admission_id, execution_generation: canonical.unknown.execution_generation,
      }),
    })
    expect({
      states: chatPayloads(frames).map(({ state }) => state),
      history: await bridge.call('chat.history', { sessionKey: session }),
    }).toEqual({ states: ['aborted'], history: { messages: [] } })
    expect(chatPayloads(frames)[0]).toMatchObject({ runId: 'canonical', sessionKey: session })
  })
})

describe('HermesChatBridge RPC surface', () => {
  it('claims exactly the methods the chat UI sends', () => {
    for (const m of ['chat.send', 'chat.abort', 'chat.history', 'sessions.list', 'models.list', 'agents.list', 'question.list', 'exec.approval.list', 'exec.approval.resolve', 'plugin.approval.list', 'sessions.patch', 'sessions.usage.logs']) {
      expect(HermesChatBridge.handles(m)).toBe(true)
    }
    expect(HermesChatBridge.handles('cron.list')).toBe(false)
  })

  it('starts with empty approval and unsupported interaction lists', async () => {
    const { bridge } = makeBridge({})
    await expect(bridge.call('question.list')).resolves.toEqual({ questions: [] })
    await expect(bridge.call('exec.approval.list')).resolves.toEqual({ approvals: [] })
    await expect(bridge.call('plugin.approval.list')).resolves.toEqual({ approvals: [] })
  })

  it('shapes models.list the way useModelsList reads it', async () => {
    const { bridge } = makeBridge({ '/v1/models': () => json({ data: [{ id: 'hermes-agent', owned_by: 'hermes' }] }) })
    await expect(bridge.call('models.list')).resolves.toEqual({
      models: [{ id: 'hermes-agent', name: 'hermes-agent', provider: 'hermes' }],
    })
  })

  it('refuses a sessions.patch it cannot honour instead of pretending', async () => {
    const { bridge } = makeBridge({})
    await expect(bridge.call('sessions.patch', { key: 's1', model: 'glm-5' })).rejects.toThrow(UnsupportedOnHermes)
  })

  it('treats an unknown session (404) as an empty transcript', async () => {
    // The stub answers 404 for unrouted paths — the real "no such session" case.
    const { bridge } = makeBridge({})
    await expect(bridge.call('chat.history', { sessionKey: 'nope' })).resolves.toEqual({ messages: [] })
  })

  it('does NOT report a dead backend as an empty transcript', async () => {
    // The bug this replaces: every error became `{messages: []}`, so an outage
    // looked exactly like a fresh chat.
    const { bridge } = makeBridge({
      '/api/sessions': () => new Response('boom', { status: 500 }),
    })
    await expect(bridge.call('chat.history', { sessionKey: 's1' })).rejects.toThrow(/500/)
  })

  it('refuses attachments instead of dropping them silently', async () => {
    const { bridge } = makeBridge({ '/v1/runs': () => json({ run_id: 'r1' }) })
    await expect(
      bridge.call('chat.send', { sessionKey: 's1', message: 'look', attachments: [{ dataUrl: 'data:image/png;base64,AA' }] }),
    ).rejects.toThrow(UnsupportedOnHermes)
  })

  it('stops a run the browser has no runId for yet', async () => {
    const stopped: string[] = []
    const { bridge } = makeBridge({
      '/v1/runs/r7/stop': () => { stopped.push('r7'); return json({ ok: true }) },
      '/v1/runs/r7/events': () => sseResponse([]),
      '/v1/runs/r7': () => json({ status: 'completed', output: '' }),
      '/v1/runs': () => json({ run_id: 'r7' }),
    })

    await bridge.call('chat.send', { sessionKey: 's1', message: 'long one' })
    // Stop pressed before the first delta: no runId, only the session.
    await expect(bridge.call('chat.abort', { sessionKey: 's1' })).resolves.toEqual({ ok: true })
    expect(stopped).toEqual(['r7'])
  })

  it('starts a run and returns immediately with its id', async () => {
    const { bridge } = makeBridge({
      '/v1/runs/': () => sseResponse([{ event: 'run.completed', output: 'ok' }]),
      '/v1/runs': () => json({ run_id: 'r9' }),
    })

    await expect(bridge.call('chat.send', { sessionKey: 's1', message: 'hi' })).resolves.toMatchObject({
      ok: true,
      runId: 'r9',
    })
  })

  it('rejects a method it does not handle', async () => {
    const { bridge } = makeBridge({})
    await expect(bridge.call('cron.add')).rejects.toThrow(UnsupportedOnHermes)
  })
})

describe('native Hermes 0.21.5 run contract', () => {
  const run = '/v1/runs/fixture-run'
  const session = 'fixture-session'
  const request = native.approvalRequest


  it('pairs two same-name starts FIFO and consumes each completion once', async () => {
    const { bridge, frames } = makeBridge({
      [`${run}/events`]: () => sseResponse([
        native.toolStart, native.toolStart, native.toolComplete, native.toolComplete, native.toolComplete, native.terminal,
      ]),
    })
    await bridge.pump('fixture-run', session)
    const tools = frames.flatMap((f) => {
      const p = f.payload as { stream?: string; data?: { toolCallId: string; phase: string } }
      return p.stream === 'tool' ? [p.data!] : []
    })
    expect(tools.map(({ phase }) => phase)).toEqual(['start', 'start', 'result', 'result'])
    const ids = tools.map(({ toolCallId }) => toolCallId)
    expect(ids[0]).not.toBe(ids[1])
    expect(ids.slice(2)).toEqual(ids.slice(0, 2))
  })

  it.each(['body error', 'EOF', '404'])('reconciles after %s and never calls an active run final', async (ending) => {
    const answers = ['queued', 'running', 'stopping', native.waiting.status, 'completed']
    const states: string[] = []
    const sse = vi.fn(() => {
      if (ending === 'EOF') return sseResponse([])
      if (ending === '404') return new Response(null, { status: native.streamReopenStatus })
      return new Response(new ReadableStream({ start(controller) { controller.error(new Error('SSE disconnected')) } }))
    })
    const { bridge, frames } = makeBridge({
      [`${run}/events`]: sse,
      [run]: () => {
        expect(chatPayloads(frames)).toEqual([])
        const status = answers.shift()!
        states.push(status)
        return json({ status, output: native.terminal.output })
      },
    }, { pollIntervalMs: 1, reconcileTimeoutMs: 500 })
    await bridge.pump('fixture-run', session)
    expect(sse).toHaveBeenCalledTimes(1)
    expect(states).toEqual(['queued', 'running', 'stopping', native.waiting.status, 'completed'])
    expect(chatPayloads(frames).map((frame) => frame.state)).toEqual(['final'])
  })

  it('ends reconciliation with a visible error when status stays running', async () => {
    const { bridge, frames } = makeBridge({
      [`${run}/events`]: () => sseResponse([]),
      [run]: () => json({ status: 'running' }),
    }, { pollIntervalMs: 1, reconcileTimeoutMs: 25 })
    await bridge.pump('fixture-run', session)
    expect(chatPayloads(frames)).toEqual([expect.objectContaining({ state: 'error', errorMessage: expect.stringContaining('running') })])
  })

  it('bounds a hanging SSE and reconciles after cancellation', async () => {
    const { bridge, frames } = makeBridge({
      [`${run}/events`]: (init) => Promise.resolve(new Response(new ReadableStream({
        start(controller) {
          init!.signal!.addEventListener('abort', () => controller.error(init!.signal!.reason), { once: true })
        },
      }))),
      [run]: () => json({ status: 'completed', output: native.terminal.output }),
    }, { streamTimeoutMs: 10, reconcileTimeoutMs: 500 })
    await bridge.pump('fixture-run', session)
    expect(chatPayloads(frames)).toEqual([expect.objectContaining({ state: 'final' })])
  })

  it('passes Idempotency-Key and keeps one subscriber on retried submission', async () => {
    const stream = liveSse()
    const open = vi.fn(() => stream.response)
    let submitted = 0
    const post = vi.fn((init?: RequestInit) => {
      expect(init?.method).toBe('POST')
      expect(new Headers(init?.headers).get('Idempotency-Key')).toBe('fixture-browser-key')
      expect(JSON.parse(String(init?.body))).toEqual({ input: 'hello', session_id: session })
      return new Response(JSON.stringify({ ...native.submitted, replayed: submitted++ > 0 }), { status: native.replay.status })
    })
    const { bridge, frames } = makeBridge({ [`${run}/events`]: open, '/v1/runs': post })
    const params = { sessionKey: session, message: 'hello', idempotencyKey: 'fixture-browser-key' }
    await expect(bridge.call('chat.send', params)).resolves.toMatchObject({ runId: 'fixture-run' })
    await expect(bridge.call('chat.send', params)).resolves.toMatchObject({ runId: 'fixture-run' })
    expect(post).toHaveBeenCalledTimes(2)
    expect(open).toHaveBeenCalledTimes(1)
    stream.emit(native.terminal)
    stream.close()
    await vi.waitFor(() => expect(chatPayloads(frames).map((p) => p.state)).toEqual(['final']))
  })

  it('opens SSE and delivers delta and approval when the original POST response was lost', async () => {
    const stream = liveSse([{ event: 'message.delta', delta: 'Before approval' }, request])
    const open = vi.fn(() => stream.response)
    const post = vi.fn().mockRejectedValueOnce(new Error('lost original response'))
      .mockResolvedValueOnce(json({ ...native.submitted, replayed: true }))
    const approve = vi.fn(() => json(native.approvalResponse))
    const { bridge, frames } = makeBridge({
      [`${run}/events`]: open,
      [`${run}/approval`]: approve,
      '/v1/runs': post,
    })
    const params = { sessionKey: session, message: 'hello', idempotencyKey: 'fixture-browser-key' }
    await expect(bridge.call('chat.send', params)).rejects.toThrow('lost original response')
    expect(open).not.toHaveBeenCalled()
    await expect(bridge.call('chat.send', params)).resolves.toMatchObject({ runId: 'fixture-run' })
    await vi.waitFor(() => expect(frames).toContainEqual(expect.objectContaining({ event: 'exec.approval.requested' })))
    expect(chatPayloads(frames)[0]).toMatchObject({ state: 'delta', message: { content: [{ text: 'Before approval' }] } })
    const approvalFrame = frames.find((frame) => frame.event === 'exec.approval.requested')!
    const approval = applyInteractionEvent([], String(approvalFrame.event), approvalFrame.payload)[0]
    await bridge.call('exec.approval.resolve', { id: approval.id, decision: 'allow-once' })
    expect(approve).toHaveBeenCalledOnce()
    stream.emit(native.terminal)
    stream.close()
    await vi.waitFor(() => expect(chatPayloads(frames).map((p) => p.state)).toEqual(['delta', 'final']))
    expect(open).toHaveBeenCalledOnce()
  })

  it('reconciles an idempotent replay if the SSE queue was already consumed', async () => {
    const open = vi.fn(() => new Response(null, { status: native.streamReopenStatus }))
    const status = vi.fn(() => json({ status: 'completed', output: native.terminal.output }))
    const { bridge, frames } = makeBridge({
      [`${run}/events`]: open,
      [run]: status,
      '/v1/runs': () => json({ ...native.submitted, replayed: true }),
    })
    await bridge.call('chat.send', { sessionKey: session, message: 'hello', idempotencyKey: 'fixture-browser-key' })
    await vi.waitFor(() => expect(chatPayloads(frames)).toEqual([expect.objectContaining({ state: 'final' })]))
    expect(open).toHaveBeenCalledOnce()
    expect(status).toHaveBeenCalledOnce()
  })

  it.each([401, 403, 422])('emits the stream HTTP %i error immediately without status polling', async (status) => {
    const { bridge, frames, fetchImpl } = makeBridge({
      [`${run}/events`]: () => new Response(null, { status }),
      [run]: () => json({ status: 'completed' }),
    })
    await bridge.pump('fixture-run', session)
    expect(chatPayloads(frames)).toEqual([expect.objectContaining({
      state: 'error', errorMessage: expect.stringContaining(`HTTP ${status}`),
    })])
    expect(fetchImpl).toHaveBeenCalledOnce()
  })

  it('retries transient status failures and ends immediately on a reconciliation auth failure', async () => {
    const status = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 429 }))
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValue(json({ status: 'completed' }))
    const { bridge, frames } = makeBridge({
      [`${run}/events`]: () => new Response(null, { status: 409 }),
      [run]: status,
    }, { pollIntervalMs: 1, reconcileTimeoutMs: 500 })
    await bridge.pump('fixture-run', session)
    expect(chatPayloads(frames)).toEqual([expect.objectContaining({
      state: 'error', errorMessage: expect.stringContaining('authentication failed: HTTP 403'),
    })])
    expect(status).toHaveBeenCalledTimes(3)
  })

  it.each([['allow-once', 'once'], ['allow-always', 'always'], ['deny', 'deny']] as const)(
    'surfaces pending exec approval in the existing interaction UI and sends %s as %s',
    async (decision, choice) => {
      const stream = liveSse([request])
      const answer = vi.fn((init?: RequestInit) => {
        expect(JSON.parse(String(init?.body))).toEqual({ request_id: request.request_id, choice })
        return json({ ...native.approvalResponse, choice })
      })
      const { bridge, frames } = makeBridge({
        [`${run}/events`]: () => stream.response,
        [`${run}/approval`]: answer,
      })
      const pump = bridge.pump('fixture-run', session)
      await vi.waitFor(() => expect(frames[0]?.event).toBe('exec.approval.requested'))
      const item = applyInteractionEvent([], String(frames[0].event), frames[0].payload)[0]
      expect(item).toMatchObject({
        sessionKey: session, command: request.command, allowedDecisions: ['allow-once', 'allow-always', 'deny'],
      })
      const listed = await bridge.call('exec.approval.list')
      expect(seedInteractions({ exec: listed })).toEqual([item])
      expect(item.expiresAtMs - item.createdAtMs).toBe(600_000)
      if (item.kind !== 'approval') throw new Error('Missing exec approval')
      const rpc = approvalResolveRequest(item, decision)
      await expect(bridge.call(rpc.method, rpc.params)).resolves.toEqual({ ok: true })
      expect(answer).toHaveBeenCalledTimes(1)
      expect(applyInteractionEvent([item], String(frames[1].event), frames[1].payload)).toEqual([])
      await expect(bridge.call('exec.approval.list')).resolves.toEqual({ approvals: [] })
      stream.emit(native.terminal)
      stream.close()
      await pump
      expect(chatPayloads(frames)).toEqual([expect.objectContaining({ state: 'final' })])
    },
  )

  it('removes an approval when the native endpoint reports approval_not_active', async () => {
    const stream = liveSse([{ ...request, allow_permanent: false }])
    const { bridge, frames } = makeBridge({
      [`${run}/events`]: () => stream.response,
      [`${run}/approval`]: () => new Response(JSON.stringify(native.approvalInactive.body), { status: native.approvalInactive.status }),
    })
    const pump = bridge.pump('fixture-run', session)
    await vi.waitFor(() => expect(frames[0]?.event).toBe('exec.approval.requested'))
    const [item] = seedInteractions({ exec: await bridge.call('exec.approval.list') })
    if (item.kind !== 'approval') throw new Error('Missing exec approval')
    expect(item.allowedDecisions).toEqual(['allow-once', 'deny'])
    const rpc = approvalResolveRequest(item, 'deny')
    await expect(bridge.call(rpc.method, rpc.params)).rejects.toThrow(/409/)
    await expect(bridge.call('exec.approval.list')).resolves.toEqual({ approvals: [] })
    stream.emit(native.terminal)
    stream.close()
    await pump
  })

  it('auto-denies after the bound and keeps the notice when completion races the POST response', async () => {
    const stream = liveSse([request])
    const answer = vi.fn((init?: RequestInit) => {
      expect(JSON.parse(String(init?.body))).toEqual({ request_id: request.request_id, choice: 'deny' })
      stream.emit({ event: 'approval.responded', request_id: request.request_id })
      stream.emit(native.terminal)
      stream.close()
      return json(native.approvalResponse)
    })
    const { bridge, frames } = makeBridge({
      [`${run}/events`]: () => stream.response,
      [`${run}/approval`]: answer,
    }, { approvalTimeoutMs: 10 })

    const pump = bridge.pump('fixture-run', session)
    await vi.waitFor(() => expect(answer).toHaveBeenCalledTimes(1))
    await pump
    const last = chatPayloads(frames).at(-1)
    expect(last).toMatchObject({
      state: 'final',
      message: { content: [{ text: expect.stringContaining('審核逾時，已自動拒絕') }] },
    })
  })

  it('stops a run with a missed approval and reports the timeout in chat', async () => {
    const stop = vi.fn(() => json({ status: 'stopping' }))
    const { bridge, frames } = makeBridge({
      [`${run}/events`]: () => sseResponse([]),
      [`${run}/stop`]: stop,
      [run]: () => json(native.waiting),
    }, { approvalTimeoutMs: 12, reconcileTimeoutMs: 500, pollIntervalMs: 1 })
    await bridge.pump('fixture-run', session)
    expect(stop).toHaveBeenCalledTimes(1)
    expect(chatPayloads(frames)).toEqual([expect.objectContaining({ state: 'error', errorMessage: expect.stringContaining('已要求停止執行') })])
  })
})
