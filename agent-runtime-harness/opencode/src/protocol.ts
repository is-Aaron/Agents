export type Rpc = (method: "task" | "recovery", payload: Record<string, any>) => Promise<any>
export type Frame = {
  role: string
  team?: string
  event?: { event_id: string; room_id?: string; sender?: string; meta?: Record<string, any> }
}

export async function prepare(frame: Frame, rpc: Rpc) {
  const role = frame.role === "team_leader" ? "leader" : frame.role
  if (!["leader", "worker"].includes(role)) throw Error("This Harness supports Worker and Leader roles")
  const event = frame.event
  const context: Record<string, any> = { role, sourceEvent: event?.event_id, sourceRoom: event?.room_id, sources: [] }
  const notification = event?.meta?.teamharness_coordination
  if (notification) {
    const current = { ...notification }
    let phase: Record<string, any> | undefined
    if (["handoff", "task_submitted", "main_task_ready"].includes(current.kind)) {
      phase = { eventId: current.id, nativeEventId: event!.event_id }
      const admission = await rpc("task", { operation: "admit_event", ...phase })
      // A settled, reused or replaced phase is final for this input.
      if (admission.active !== true) return { context, schema: undefined, inactive: true }
      if (current.kind === "handoff") current.pending_task_ids = admission.pending_task_ids
    }
    const result = await rpc("task", { operation: "prepare_event", event: current })
    if (result.ok === false) {
      if (phase && result.retryable) await rpc("task", { operation: "admit_event", ...phase, action: "retry" })
      throw Error("Public Task preparation failed")
    }
    Object.assign(context, result)
  } else if (event?.event_id.startsWith("$")) {
    context.sources = await rpc("task", { operation: "sources", meta: {
      event_id: event.event_id, room_id: event.room_id, sender_id: event.sender,
    } })
    // A follow-up in a Task room continues from authoritative Task state.
    if (event.room_id && process.env.AGENTTEAMS_CONTROLLER_URL) {
      Object.assign(context, await rpc("task", { operation: "room_context", room: event.room_id }))
    }
  }
  if (role === "leader") context.roster = await rpc("task", { operation: "roster", role, team: frame.team })
  return { context, schema: await rpc("task", { operation: "schema", role }), inactive: false }
}

// A tool error with a known outcome. `code` marks a declared pre-effect error: the call had no effect.
// `detail` is saved with the error result (e.g. the interrupted command, which the receipt only hashes).
export class ConfirmedToolError extends Error {
  constructor(readonly original: unknown, readonly code?: string, readonly detail?: Record<string, string>) {
    super(original instanceof Error ? original.message : String(original))
    this.name = "ConfirmedToolError"
  }
}

// One native executor at a time, including the canonical Task tool. A lost
// mutating result remains unconfirmed in Core and blocks this native turn.
export class Guard {
  private tail: Promise<unknown> = Promise.resolve()
  private uncertain = false
  // Set by a stop: queued and new operations do not start.
  halted = () => false

  constructor(private rpc: Rpc, private identity: Record<string, any>, private context: Record<string, any>,
    private measure?: <T>(name: string, execute: () => Promise<T>) => Promise<T>) {}

  serial<T>(run: () => Promise<T>): Promise<T> {
    const previous = this.tail
    const ready = this.measure ? this.measure("opencode.tool.queue", () => previous.then(() => {})) : previous
    const result = ready.then(() => {
      if (this.uncertain) throw Error("Native operation requires authoritative verification")
      if (this.halted()) throw Error("Stopped")
      return run()
    })
    this.tail = result.catch(() => {})
    return result
  }

  // Resolves once every started operation has recorded its result.
  idle() {
    return this.tail.then(() => {})
  }

  async admit() {
    if (this.uncertain) throw Error("Native operation requires authoritative verification")
    return this.rpc("recovery", { action: this.identity.event_key ? "matrix.message.current" : "admit_tools", identity: this.identity })
  }

  execute<T>(name: string, id: string, input: any, run: () => Promise<T>, readOnly = false,
    preEffectCodes: string[] = [], signal?: AbortSignal): Promise<T> {
    return this.serial(async () => {
      await this.admit()
      if (this.halted()) throw Error("Stopped")
      // An interrupted call that waited in the queue opens no operation.
      if (signal?.aborted) throw Error("Interrupted")
      if (this.context.planning || this.context.review || this.context.completion) {
        throw Error("This coordination phase permits only the public Task tool")
      }
      if (this.context.execution && ["write", "edit", "patch"].includes(name)) {
        const valid = await this.rpc("recovery", { action: "write_path", path: input.path,
          patch: name === "patch" ? input.patch : undefined,
          output: this.context.context.outputDirectory, scratch: this.context.context.scratchDirectory })
        if (!valid) throw Error("Write target must be inside this Task's outputDirectory or scratchDirectory")
      }
      const prefix = this.identity.event_key ? "matrix.message." : ""
      const operation = await this.rpc("recovery", { action: prefix + "begin_tools", identity: this.identity,
        calls: [{ id, name, arguments: input, ...(readOnly ? { read_only: true } : {}),
          ...(preEffectCodes.length ? { pre_effect_error_codes: preEffectCodes } : {}) }] })
      let result: T
      try {
        result = await run()
      } catch (error) {
        if (!readOnly && !(error instanceof ConfirmedToolError)) {
          this.uncertain = true
          throw error
        }
        // A returned tool error is terminal. Only a read-only tool or a declared pre-effect error claims no effect.
        const code = error instanceof ConfirmedToolError && error.code && preEffectCodes.includes(error.code) ? error.code : undefined
        const outcome = { status: "error", ...(readOnly || code ? { effect: "none" } : {}), ...(code ? { error_code: code } : {}) }
        const failure = { ...outcome, message: String(error instanceof Error ? error.message : error).slice(0, 1000),
          ...(error instanceof ConfirmedToolError ? error.detail : {}) }
        try {
          await this.rpc("recovery", { action: prefix + "finish_tools", identity: this.identity,
            operation_id: operation, results: [{ id, ...outcome, content: failure }] })
        } catch (receipt) {
          this.uncertain = true
          throw receipt
        }
        throw error instanceof ConfirmedToolError ? error.original : error
      }
      try {
        await this.rpc("recovery", { action: prefix + "finish_tools", identity: this.identity,
          operation_id: operation, results: [{ id, content: result }] })
      } catch {
        // Keep the native return; the next admission stops further inference.
        this.uncertain = true
      }
      return result
    })
  }
}
