import { Plugin } from "@opencode/plugin"
import { lstat, realpath } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, dirname, join, resolve, sep } from "node:path"
import { McpSessionExpired, McpUnavailable, answered, contentOf, errorText, toolName, toolResult, type McpServers, type McpTool } from "./mcp"
import { ConfirmedToolError, Guard, type Rpc } from "./protocol"
import type { Telemetry } from "./telemetry"

export const TASK = "agentteams_task"
const FILE_TOOLS = new Set(["read", "write", "edit", "glob", "grep", "shell", "skill"])
const READ_ONLY = new Set(["read", "glob", "grep", "skill"])
// Pre-effect errors: the MCP request was never sent.
const MCP_DENIED = "mcp_approval_denied"
const MCP_UNAVAILABLE = "mcp_server_unavailable"
const MCP_EXPIRED = "mcp_session_expired"

export type RefreshedInput = { eventId: string; roomId: string; userId: string; body: string }

export type Binding = {
  sessionID: string
  host: any
  phaseComplete: boolean
  receipts: string[]
  displayText?: string
  // Inference ended by this adapter after phaseComplete.
  concluded?: boolean
  guard?: Guard
  // Model requests issued and tool calls started in this turn; reported, never enforced.
  stats?: { modelCalls: number; toolCalls: number }
}

const SHELL_INTERRUPTED = "Shell interrupted before it finished; it may have partially run"
// Pre-effect: a path tool whose real target is outside its allowed directories does not run.
const PATH_DENIED = "path_denied"
// Path tools and whether they write. OpenCode's file rules match names; symlinks are resolved here.
const PATH_TOOLS: Record<string, boolean> = { read: false, glob: false, grep: false, write: true, edit: true }

// The real path a tool reaches: symlinks resolved, a missing tail kept as written. Undefined for a dangling link.
export async function realTarget(path: string) {
  const rest: string[] = []
  for (let current = path; ; current = dirname(current)) {
    try {
      await lstat(current)
    } catch {
      if (dirname(current) === current) return undefined
      rest.unshift(basename(current))
      continue
    }
    return realpath(current).then(real => join(real, ...rest), () => undefined)
  }
}

// Resolves a tool path as OpenCode does (relative to the session directory, "~" is home), then checks that the
// most specific allowed directory containing its real target permits the access.
export async function pathAllowed(directory: string, roots: Array<{ path: string; write: boolean }>,
  input: string | undefined, write: boolean) {
  const written = input ?? "."
  const expanded = written === "~" ? homedir() : written.startsWith("~/") ? join(homedir(), written.slice(2)) : written
  const target = await realTarget(resolve(directory, expanded))
  if (!target) return false
  let match: { path: string; write: boolean } | undefined
  for (const root of [{ path: directory, write: true }, ...roots]) {
    const real = await realpath(root.path).catch(() => undefined)
    if (!real || (target !== real && !target.startsWith(real + sep))) continue
    if (!match || real.length > match.path.length) match = { path: real, write: root.write }
  }
  return Boolean(match && (match.write || !write))
}
// Saved with an interrupted shell's error result; the receipt only hashes the arguments.
const shellCall = (input: any) => ({ command: String(input?.command ?? "").slice(0, 500), background: String(input?.background === true) })

// An interrupted foreground shell is stopped by the SDK. True once no shell of this turn still runs
// (tools are serialized, so it is the interrupted one); any running or unlisted shell stays unknown.
async function shellEnded(host: any, directory: string) {
  for (let attempt = 0; attempt < 20; attempt++) {
    try {
      const { data } = await host.shell.list({ location: { directory } })
      if (Array.isArray(data) && !data.some((shell: any) => shell?.status === "running")) return true
    } catch {
      return false
    }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  return false
}

// The SDK's shell detaches after its first wait. Keep that original native
// invocation open through its terminal shell state before committing a receipt.
export async function settleShell(host: any, result: any, directory: string, signal: AbortSignal,
  interrupted: Record<string, string> = {}) {
  const id = result.output?.shellID || result.metadata?.shellID
  if (!id) return result
  const location = { directory }
  while (true) {
    if (signal.aborted) {
      // A removed shell is terminated: a known, possibly partial, outcome. A failed removal stays unknown.
      await host.shell.remove({ id, location })
      throw new ConfirmedToolError(Error(SHELL_INTERRUPTED), undefined, interrupted)
    }
    const { data: shell } = await host.shell.get({ id, location })
    if (shell.status !== "running") {
      if (shell.status !== "exited") throw Error("Native shell has no confirmed exit")
      const { data: output } = await host.shell.output({ id, location })
      const started = shell.time?.started
      const wallTimeSeconds = typeof started === "number" ? Math.max(0, (shell.time.completed ?? Date.now()) - started) / 1000 : 0
      return { output: { ...output, exitCode: shell.exit, wallTimeSeconds, status: "completed",
        ...(typeof shell.signal === "string" ? { signal: shell.signal } : {}) },
        content: [{ type: "text", text: output.output }], metadata: { status: "completed" } }
    }
    await new Promise(resolve => setTimeout(resolve, 100))
  }
}

export function createPlugin(options: {
  rpc: Rpc; context: Record<string, any>; schema: any; identity: Record<string, any>
  instructions: string; directory: string; binding: Binding
  // Allowed directories outside the session directory (see driver fileRoots).
  fileRoots?: Array<{ path: string; write: boolean }>
  beforeModel?: (sessionID: string) => Promise<void>
  afterModelInput?: () => Promise<void>
  // Adds refreshed Human inputs to the session; inputsDelivered confirms them as durable user messages.
  refreshInputs?: (inputs: RefreshedInput[]) => Promise<void>
  inputsDelivered?: (eventIds: string[]) => boolean
  stopped?: () => boolean
  onPhaseComplete?: () => Promise<void>
  telemetry?: Telemetry
  // scratch: resolved directory for files staged from MCP results outside a Task execution.
  mcp?: { servers: McpServers; tools: McpTool[]; member?: Record<string, string>; scratch?: string }
}) {
  const { rpc, context, schema, identity, instructions, directory, binding } = options
  const measure = <T>(name: string, execute: () => Promise<T>) => options.telemetry
    ? options.telemetry.step(name, {}, execute) : execute()
  const guard = new Guard(rpc, identity, context, options.telemetry ? measure : undefined)
  guard.halted = () => Boolean(options.stopped?.())
  binding.guard = guard
  // Refreshed inputs not yet confirmed in the session; Core's inputRefreshPending stays set until then.
  let refreshing: RefreshedInput[] = []
  const coordinator = Boolean(context.planning || context.review || context.completion)
  // Provider tool names: at most 64 characters, unique after normalization.
  const provided = new Set<string>()
  const mcpTools = (coordinator ? [] : options.mcp?.tools || []).filter(tool => {
    const name = toolName(tool.namespace, tool.name)
    if (name.length > 64 || provided.has(name)) {
      console.error(`MCP tool skipped: ${name.slice(0, 80)}`)
      return false
    }
    provided.add(name)
    return true
  })
  return Plugin.define({
    id: "agentteams.opencode",
    async setup(ctx) {
      // Static title: no title-generation model request.
      await ctx.session.hook("title", event => {
        event.result = "AgentTeams " + (context.execution || context.completion || context.planning?.[0] || context.role)
      })
      await ctx.session.hook("http.request", event => {
        if (binding.stats) binding.stats.modelCalls++
        options.telemetry?.request(event.request, event.model.id, event.kind)
      })
      await ctx.session.hook("http.response", event => {
        if (options.telemetry) event.response = options.telemetry.response(event.request, event.response)
      })
      await ctx.tool.transform(editor => {
        for (const definition of editor.list()) {
          if (coordinator || !FILE_TOOLS.has(definition.id)) {
            editor.remove(definition.id)
            continue
          }
          // Bind the actual SDK executor in this registration, independently
          // of model arguments and names supplied in a tool call.
          const execute = definition.execute
          editor.update(definition.id, tool => {
            tool.options = { ...tool.options, codemode: false }
            tool.execute = async (input, native) => {
              if (binding.stats) binding.stats.toolCalls++
              if (native.sessionID !== binding.sessionID) throw Error("Unbound native session")
              const executeGuarded = () => guard.execute(definition.id, native.id, input, async () => {
                if (definition.id in PATH_TOOLS && !await pathAllowed(directory, options.fileRoots || [],
                  input?.path, PATH_TOOLS[definition.id])) {
                  throw new ConfirmedToolError(Error("Permission denied: the real path is outside the allowed directories"), PATH_DENIED)
                }
                const final = await measure("opencode.native." + definition.id, async () => {
                  let result
                  try {
                    result = await execute(input, native)
                  } catch (error) {
                    // A tool that returned an error has a known outcome; an aborted one does not,
                    // unless it is a shell the SDK stopped and that no longer runs.
                    if (!native.signal?.aborted) throw new ConfirmedToolError(error)
                    if (definition.id === "shell" && await shellEnded(binding.host, directory)) {
                      throw new ConfirmedToolError(Error(SHELL_INTERRUPTED), undefined, shellCall(input))
                    }
                    throw error
                  }
                  return definition.id === "shell"
                    ? measure("opencode.native.shell.wait", () => settleShell(binding.host, result, directory, native.signal,
                      shellCall(input))) : result
                })
                if (context.execution && identity.task_id && !READ_ONLY.has(definition.id)) {
                  const files = await rpc("recovery", { action: "persist_outputs", identity,
                    output: context.context.outputDirectory, scratch: context.context.scratchDirectory })
                  return { ...final, metadata: { ...final.metadata, agentteams_files: files } }
                }
                return final
              }, READ_ONLY.has(definition.id), definition.id in PATH_TOOLS ? [PATH_DENIED] : [], native.signal)
              return options.telemetry ? options.telemetry.tool(definition.id, native.id, executeGuarded) : executeGuarded()
            }
          })
        }
        for (const tool of mcpTools) {
          const name = tool.server + "." + tool.name
          editor.add({
            name: tool.name, description: tool.description, input: tool.inputSchema,
            options: { namespace: tool.namespace, codemode: false },
            execute: async (input, native) => {
              if (binding.stats) binding.stats.toolCalls++
              if (native.sessionID !== binding.sessionID) throw Error("Unbound native session")
              const executeGuarded = () => guard.execute(name, native.id, input, async () => {
                // Policy is read per call: unset (null) or allow runs; ask (no headless approver)
                // and a changed assignment deny.
                const approval = await rpc("recovery", { action: "mcp_approval", server: tool.server, url: tool.url,
                  member: options.mcp!.member }).catch(error => { throw new ConfirmedToolError(error, MCP_DENIED) })
                if (approval !== "allow" && approval !== null) {
                  throw new ConfirmedToolError(Error(`MCP server ${tool.server} is not allowed (${approval})`), MCP_DENIED)
                }
                let result: any
                try {
                  result = await measure("opencode.mcp." + name, () => options.mcp!.servers.call(tool.server, tool.name, input, native.signal))
                } catch (error) {
                  if (error instanceof McpUnavailable) throw new ConfirmedToolError(error, MCP_UNAVAILABLE)
                  if (error instanceof McpSessionExpired) throw new ConfirmedToolError(error, MCP_EXPIRED)
                  if (answered(error) && !native.signal?.aborted) throw new ConfirmedToolError(error)
                  throw error
                }
                if (result.isError) throw new ConfirmedToolError(Error(errorText(contentOf(result))))
                const content = contentOf(result)
                const task = Boolean(context.execution && identity.task_id)
                // Large inline files go to a scratch directory before any receipt and before the model sees them.
                const scratch = task ? context.context.scratchDirectory : options.mcp!.scratch
                if (!scratch) return toolResult(content)
                const compacted = await rpc("recovery", { action: "mcp_compact", result: content, scratch })
                // The call completed but its file could not be saved; Core's text says not to rerun it.
                if (compacted.result.isError) throw new ConfirmedToolError(Error(errorText(compacted.result)))
                const final = toolResult(compacted.result)
                // A remote call changes no local file; only staged Task content needs a checkpoint.
                if (!task || !compacted.staged) return final
                const files = await rpc("recovery", { action: "persist_outputs", identity,
                  output: context.context.outputDirectory, scratch: context.context.scratchDirectory })
                return { ...final, metadata: { agentteams_files: files } }
              }, tool.readOnly, [MCP_DENIED, MCP_UNAVAILABLE, MCP_EXPIRED], native.signal)
              return options.telemetry ? options.telemetry.tool(name, native.id, executeGuarded) : executeGuarded()
            },
          })
        }
        editor.add({
          name: TASK, description: schema.description, input: schema.inputSchema,
          options: { codemode: false },
          execute: async (arguments_, native) => {
            if (binding.stats) binding.stats.toolCalls++
            const executeGuarded = () => guard.serial(async () => {
              if (native.sessionID !== binding.sessionID || binding.phaseComplete) throw Error("Inactive Task phase")
              await guard.admit()
              if (options.stopped?.() || native.signal?.aborted) throw Error("Stopped")
              const response = await rpc("task", { operation: "task", arguments: arguments_, context })
              Object.assign(context, response.contextUpdate || {})
              if (response.fact) binding.receipts.push(response.fact)
              if (response.requiresInputCheckpoint) {
                // No Task was registered: the new Human inputs join the session as user messages,
                // and Core accepts another create once the next model step includes them.
                if (!options.refreshInputs) throw Error("Worker/Leader received an unexpected Human input refresh")
                // Tracked before steering: an input that fails to steer is retried before the next model step.
                refreshing.push(...(response.refreshedInputs || []))
                await options.refreshInputs(refreshing).catch(() => console.error("OpenCode refreshed input deferred"))
                return { content: response.fact }
              }
              for (const receipt of response.extraReceipts || []) if (receipt?.fact) binding.receipts.push(receipt.fact)
              if (response.phaseComplete) {
                binding.phaseComplete = true
                binding.displayText = response.displayText
              }
              return { content: JSON.stringify(await rpc("task", { operation: "model_result", outcome: response })) }
            })
            return options.telemetry ? options.telemetry.tool(TASK, native.id, executeGuarded) : executeGuarded()
          },
        })
      })
      // Model-facing projection of the prepared Task context, cached per snapshot.
      let projected: { key: string; text: string } | undefined
      const modelContext = async () => {
        if (!context.context) return ""
        const key = JSON.stringify(context.context)
        if (projected?.key !== key) {
          projected = { key, text: JSON.stringify(await rpc("task", { operation: "model_context", context: context.context })) }
        }
        return projected.text
      }
      const inject = async (event: any) => {
        if (event.sessionID !== binding.sessionID) throw Error("Unbound native model context")
        await options.beforeModel?.(event.sessionID)
        if (options.stopped?.()) throw Error("Stopped")
        if (binding.phaseComplete) {
          // The phase result is persisted; end inference without another model request.
          if (!binding.concluded) {
            binding.concluded = true
            await options.onPhaseComplete?.()
          }
          throw Error("PhaseComplete")
        }
        if (refreshing.length) await options.refreshInputs?.(refreshing).catch(() => {})
        await options.afterModelInput?.()
        if (refreshing.length && options.inputsDelivered?.(refreshing.map(input => input.eventId))) {
          refreshing = []
          delete context.inputRefreshPending
        }
        const admission = await guard.admit()
        event.system.push({ type: "text", text: [instructions,
          `Use the registered native tool ${TASK} for Task operations.`, context.fact,
          await modelContext(),
          context.roster ? "Registered team identities: " + JSON.stringify(context.roster) : "",
          JSON.stringify(admission.receipts || []), ...binding.receipts,
        ].filter(Boolean).join("\n\n") })
      }
      await ctx.session.hook("context", inject)
      await ctx.session.hook("compaction", inject)
      // No interactive approver: every "ask" becomes "deny".
      await ctx.permission.hook("evaluate", event => {
        if (event.effect === "ask") {
          event.effect = "deny"
          event.message = "This headless Harness requires an explicit launch policy for this action"
        }
      })
    },
  })
}
