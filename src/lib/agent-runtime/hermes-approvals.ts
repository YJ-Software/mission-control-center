import type { ApprovalDecision } from '../openclaw/interactions'

const choices = { 'allow-once': 'once', 'allow-always': 'always', deny: 'deny' } as const

interface Approval {
  id: string
  runId: string
  requestId: string
  generation?: number
  sourceSessionKey: string
  createdAtMs: number
  expiresAtMs: number
  presentation: { commandText?: string; warningText?: string; allowedDecisions: ApprovalDecision[] }
  timer: ReturnType<typeof setTimeout>
  response?: Promise<boolean>
  expiring?: boolean
}

export class HermesApprovals {
  private pending = new Map<string, Approval>()
  private expirations = new Map<string, Set<Promise<void>>>()
  private settledControls = new Map<string, Set<string>>()

  constructor(private readonly opts: {
    timeoutMs: number
    emit: (event: string, payload: unknown) => void
    respond: (runId: string, body: { request_id: string; execution_generation?: number; choice: string }) => Promise<boolean>
  }) {}

  list() {
    return [...this.pending.values()].map(({ id, sourceSessionKey, createdAtMs, expiresAtMs, presentation }) => ({
      id, sourceSessionKey, createdAtMs, expiresAtMs, presentation,
    }))
  }

  request(runId: string, sessionKey: string, event: Record<string, unknown>, onTimeout: (accepted: boolean) => void) {
    const generation = event.execution_generation
    const canonical = typeof event.prompt_id === 'string' && typeof generation === 'number' && Number.isSafeInteger(generation)
    const requestId = canonical ? event.prompt_id : event.request_id
    if (typeof requestId !== 'string' || !requestId) return
    const id = JSON.stringify(canonical ? [runId, requestId, generation] : [runId, requestId])
    if (this.pending.has(id) || this.settledControls.get(runId)?.has(id)) return

    const offered = Array.isArray(event.choices) ? event.choices : ['once', 'always', 'deny']
    const allowedDecisions: ApprovalDecision[] = ['deny']
    if (offered.includes('once')) allowedDecisions.unshift('allow-once')
    if (offered.includes('always') && event.allow_permanent !== false) allowedDecisions.splice(-1, 0, 'allow-always')
    const createdAtMs = Date.now()
    const expiresAtMs = createdAtMs + this.opts.timeoutMs
    const presentation = {
      commandText: typeof event.command === 'string' ? event.command : undefined,
      warningText: typeof event.description === 'string' ? event.description : undefined,
      allowedDecisions,
    }
    const timer = setTimeout(() => {
      const expirations = this.expirations.get(runId) ?? new Set<Promise<void>>()
      const expiry = this.expire(id, onTimeout).finally(() => {
        expirations.delete(expiry)
        if (!expirations.size) this.expirations.delete(runId)
      })
      expirations.add(expiry)
      this.expirations.set(runId, expirations)
    }, this.opts.timeoutMs)
    timer.unref?.()
    this.pending.set(id, {
      id, runId, requestId, generation: canonical ? generation : undefined,
      sourceSessionKey: sessionKey, createdAtMs, expiresAtMs, presentation, timer,
    })
    this.opts.emit('exec.approval.requested', { id, sourceSessionKey: sessionKey, createdAtMs, expiresAtMs, presentation })
  }

  async resolve(id: string, decision: ApprovalDecision): Promise<{ ok: true }> {
    const approval = this.pending.get(id)
    if (!approval || approval.expiring || Date.now() >= approval.expiresAtMs) throw new Error('Hermes approval is no longer pending')
    if (!approval.presentation.allowedDecisions.includes(decision)) throw new Error('Unsupported Hermes approval decision')
    if (approval.response) throw new Error('Hermes approval is already being resolved')
    const accepted = await this.respond(approval, decision)
    if (!accepted && approval.generation === undefined) throw new Error('Hermes approval is no longer pending (HTTP 409)')
    return { ok: true }
  }

  private async respond(approval: Approval, decision: ApprovalDecision): Promise<boolean> {
    const send = (async () => {
      const accepted = await this.opts.respond(approval.runId, {
        request_id: approval.requestId,
        execution_generation: approval.generation,
        choice: choices[decision],
      })
      this.remove(approval.id)
      return accepted
    })()
    approval.response = send
    try {
      return await send
    } finally {
      approval.response = undefined
    }
  }

  private async expire(id: string, onTimeout: (accepted: boolean) => void): Promise<void> {
    const approval = this.pending.get(id)
    if (!approval) return
    approval.expiring = true
    await approval.response?.catch(() => {})
    if (this.pending.get(id) !== approval) return

    try {
      if (await this.respond(approval, 'deny')) onTimeout(true)
    } catch {
      if (this.pending.has(id)) {
        this.remove(id)
        onTimeout(false)
      }
    }
  }

  responded(runId: string, requestId: unknown) {
    const matching = [...this.pending.values()].filter((a) => a.runId === runId && a.generation === undefined)
    if (typeof requestId === 'string') this.remove(JSON.stringify([runId, requestId]))
    else if (matching.length === 1) this.remove(matching[0].id)
  }

  settled(runId: string, event: Record<string, unknown>) {
    if (typeof event.prompt_id !== 'string' || typeof event.execution_generation !== 'number') return
    this.remove(JSON.stringify([runId, event.prompt_id, event.execution_generation]))
  }

  recover(runId: string, sessionKey: string, controls: unknown[], onTimeout: (accepted: boolean) => void) {
    const ids = new Set<string>()
    for (const control of controls) {
      if (!control || typeof control !== 'object') continue
      const prompt = control as Record<string, unknown>
      if (prompt.kind !== 'approval' || typeof prompt.prompt_id !== 'string'
        || typeof prompt.execution_generation !== 'number') continue
      ids.add(JSON.stringify([runId, prompt.prompt_id, prompt.execution_generation]))
      this.request(runId, sessionKey, prompt, onTimeout)
    }
    for (const approval of this.pending.values()) {
      if (approval.runId === runId && approval.generation !== undefined && !ids.has(approval.id)) this.remove(approval.id)
    }
  }

  hasPending(runId: string) {
    return [...this.pending.values()].some((a) => a.runId === runId)
  }

  async waitForExpiry(runId: string) {
    await Promise.all(this.expirations.get(runId) ?? [])
  }

  clearRun(runId: string) {
    for (const approval of this.pending.values()) {
      if (approval.runId === runId) this.remove(approval.id)
    }
    this.settledControls.delete(runId)
  }

  private remove(id: string) {
    const approval = this.pending.get(id)
    if (!approval) return
    clearTimeout(approval.timer)
    this.pending.delete(id)
    if (approval.generation !== undefined) {
      const settled = this.settledControls.get(approval.runId) ?? new Set<string>()
      settled.add(id)
      this.settledControls.set(approval.runId, settled)
    }
    this.opts.emit('exec.approval.resolved', { id })
  }
}
