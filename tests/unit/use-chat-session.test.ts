import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { useChatSession as renderChatSession } from '@/hooks/use-chat-session'
import type { ChatEventPayload, ToolStreamPayload } from '@/store/websocket'

type Effect = () => void | (() => void)

let hookSlots: unknown[]
let hookIndex: number
let effects: Effect[] | undefined

vi.mock('react', () => ({
  useState: <T>(initial: T) => {
    const index = hookIndex++
    if (index === hookSlots.length) hookSlots.push(initial)
    return [hookSlots[index], (next: T | ((previous: T) => T)) => {
      hookSlots[index] = typeof next === 'function'
        ? (next as (previous: T) => T)(hookSlots[index] as T)
        : next
    }]
  },
  useRef: <T>(initial: T) => {
    const index = hookIndex++
    if (index === hookSlots.length) hookSlots.push({ current: initial })
    return hookSlots[index]
  },
  useCallback: (callback: unknown) => callback,
  useEffect: (effect: Effect) => effects?.push(effect),
}))

let gateway: ReturnType<typeof mockGateway>
vi.mock('@/store/websocket', () => ({ useWebSocket: () => gateway }))

const sessionKey = 'agent:main:main'

function mockGateway() {
  let onChat: (frame: ChatEventPayload) => void
  let onTool: (frame: ToolStreamPayload) => void
  return {
    connected: true,
    gatewayReady: false,
    sendRpc: vi.fn(async (_method: string, _params: Record<string, unknown>) => ({ ok: true })),
    addChatListener: (listener: typeof onChat) => { onChat = listener; return () => {} },
    addToolStreamListener: (listener: typeof onTool) => { onTool = listener; return () => {} },
    chat: (frame: Omit<ChatEventPayload, 'sessionKey' | 'seq'>) => onChat({ ...frame, sessionKey, seq: 1 }),
    tool: (frame: ToolStreamPayload) => onTool(frame),
  }
}

function mountChatSession() {
  gateway = mockGateway()
  hookSlots = []
  effects = []
  const render = () => {
    hookIndex = 0
    return renderChatSession(sessionKey)
  }
  render()
  const mountEffects = effects
  effects = undefined
  mountEffects.forEach(effect => effect())
  return render
}

function assistantMessage(text: string): NonNullable<ChatEventPayload['message']> {
  return { role: 'assistant', content: [{ type: 'text', text }], timestamp: 1 }
}

describe('chat session terminal frames', () => {
  beforeEach(() => vi.stubGlobal('localStorage', { getItem: () => null }))
  afterEach(() => vi.unstubAllGlobals())

  it.each([
    { state: 'aborted', partialText: 'New partial text' },
    { state: 'aborted', partialText: '' },
    { state: 'final', partialText: 'New partial text' },
    { state: 'error', partialText: 'New partial text' },
  ] as const)('keeps the new stream intact after a stale $state (text: "$partialText")', async ({ state, partialText }) => {
    const render = mountChatSession()
    gateway.chat({ state: 'unknown', runId: 'old-run' })
    gateway.chat({ state: 'aborted', runId: 'old-run' })
    await render().sendMessage('Continue')
    if (partialText) gateway.chat({ state: 'delta', runId: 'new-run', message: assistantMessage(partialText) })
    gateway.tool({
      stream: 'tool', runId: 'new-run', sessionKey,
      data: { phase: 'start', toolCallId: 'tool-1', name: 'terminal' },
    })

    gateway.chat({ state, runId: 'old-run' })

    expect(render()).toMatchObject({
      isStreaming: true,
      streamingText: partialText,
      activeToolCalls: [{ toolCallId: 'tool-1', status: 'running' }],
      messages: [{ role: 'user', content: 'Continue' }],
    })
    await render().abortResponse()
    expect(gateway.sendRpc).toHaveBeenLastCalledWith('chat.abort', { sessionKey, runId: 'new-run' })

    gateway.chat({ state: 'final', runId: 'new-run', message: assistantMessage('Done') })
    expect(render()).toMatchObject({ isStreaming: false, streamingText: '', activeToolCalls: [] })
    expect(render().messages.at(-1)).toMatchObject({ content: 'Done', toolCalls: [{ toolCallId: 'tool-1' }] })
  })

  it.each(['aborted', 'final', 'error'] as const)('handles an OpenClaw %s without a run ID', async (state) => {
    const render = mountChatSession()
    await render().sendMessage('Hello')
    gateway.chat({ state: 'delta', runId: 'openclaw-run', message: assistantMessage('Partial text') })
    gateway.chat({ state, message: assistantMessage('Done'), errorMessage: 'Chat failed' })

    expect(render()).toMatchObject({ isStreaming: false, streamingText: '', activeToolCalls: [] })
    expect(render().messages.at(-1)).toMatchObject({
      state: state === 'final' ? 'complete' : state,
      content: { final: 'Done', error: 'Chat failed', aborted: 'Partial text' }[state],
    })
    await render().abortResponse()
    expect(gateway.sendRpc).toHaveBeenLastCalledWith('chat.abort', { sessionKey, runId: undefined })
  })

  it('handles a tagged OpenClaw final without a preceding delta', async () => {
    const render = mountChatSession()
    await render().sendMessage('Hello')
    const idempotencyKey = String(gateway.sendRpc.mock.calls[0][1].idempotencyKey)
    gateway.chat({ state: 'final', runId: idempotencyKey, message: assistantMessage('Done') })

    expect(render().isStreaming).toBe(false)
    expect(render().messages.at(-1)).toMatchObject({ state: 'complete', content: 'Done', runId: idempotencyKey })
  })

  it('shows an OpenClaw inject final from another producer during streaming', async () => {
    const render = mountChatSession()
    await render().sendMessage('Hello')
    const runId = String(gateway.sendRpc.mock.calls[0][1].idempotencyKey)
    gateway.chat({ state: 'delta', runId, message: assistantMessage('Partial text') })
    gateway.chat({ state: 'final', runId: 'inject-note-1', message: assistantMessage('Injected note') })

    expect(render()).toMatchObject({
      isStreaming: false,
      streamingText: '',
      messages: [
        { role: 'user', content: 'Hello' },
        { role: 'assistant', content: 'Injected note', state: 'complete', runId: 'inject-note-1' },
      ],
    })
  })

  it('ends the spinner when the active reply finishes after another client queues a run', async () => {
    const render = mountChatSession()
    await render().sendMessage('Hello')
    const runId = String(gateway.sendRpc.mock.calls[0][1].idempotencyKey)
    gateway.chat({ state: 'delta', runId, message: assistantMessage('Partial answer A') })
    gateway.chat({ state: 'delta', runId: 'queued-run-b', message: assistantMessage('Queued') })
    expect(render()).toMatchObject({ isStreaming: true, streamingText: 'Queued' })

    gateway.chat({ state: 'final', runId, message: assistantMessage('Answer A') })

    expect(render()).toMatchObject({
      isStreaming: false,
      streamingText: '',
      messages: [
        { role: 'user', content: 'Hello' },
        { role: 'assistant', content: 'Answer A', state: 'complete', runId },
      ],
    })
  })
})
