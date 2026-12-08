import { OpenCode } from "@opencode/sdk"
import { createHash } from "node:crypto"
import { lstat, mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createPlugin, type Binding } from "./plugin"
import { TurnControls, type SteerState } from "./control"
import { McpServers, type McpServer } from "./mcp"
import { prepare, type Rpc, type Frame } from "./protocol"
import { telemetry } from "./telemetry"

export const nativeRpc: Rpc = async (method, payload) => {
  const child = Bun.spawn([process.env.TEAMHARNESS_PYTHON || "python3", "-m", "agentteams_opencode.rpc"], {
    stdin: new Blob([JSON.stringify({ method, payload })]), stdout: "pipe", stderr: "inherit",
  })
  const [text, code] = await Promise.all([new Response(child.stdout).text(), child.exited])
  const result = JSON.parse(text)
  // The error type, and Core's model-facing message when the bridge supplies one.
  if (code !== 0 || result.error) throw Error(typeof result.message === "string" && result.message
    ? `${result.error}: ${result.message.slice(0, 2000)}` : result.error || "Native bridge failed")
  return result.value
}

// A typed native failure. Retryable: transport errors, HTTP 429 and 5xx.
// shutdown: the turn ended because this process was asked to exit.
export class NativeTurnError extends Error {
  constructor(readonly failure: { type: string; status?: number; retryable: boolean }, readonly shutdown = false) {
    super("Native turn failed: " + failure.type)
    this.name = "NativeTurnError"
  }

  static from(error: { type?: string; status?: number } | undefined, outcome: string, shutdown = false) {
    const type = error?.type || outcome
    const status = error?.status
    const retryable = status === 429 || (status !== undefined && status >= 500)
      || (status === undefined && /^provider\.(rate-limit|internal)$|transport|timeout|network|connect|socket|stream|fetch/i.test(type))
    return new NativeTurnError({ type, ...(status !== undefined ? { status } : {}), retryable }, shutdown)
  }
}

export type Request = Frame & {
  home: string; directory: string; model: string; baseURL: string; apiKey: string
  identity: Record<string, any>; text: string; instructions: string
  sources?: Array<{ key: string; snapshot: any }>
  allowShell?: boolean
  controlSocket?: string
  mcpServers?: McpServer[]
  member?: Record<string, string>
}

export type RunResult = {
  answer: string; session_id: string; phaseComplete: boolean
  inactive?: boolean; stopped?: boolean; displayText?: string; steers?: Record<string, SteerState>
  // Refreshed Human inputs this session confirmed as user messages.
  refreshedInputs?: Array<{ eventId: string; roomId: string }>
  stats?: { modelCalls: number; toolCalls: number }
}

// File tools use the session directory. Outside it they read skills, Core assets, the team shared
// directory and staged MCP files, and write only the Task scratch directory. Last match wins; external
// paths match "<dir>/*".
export function fileScope(request: Pick<Request, "home">, context: Record<string, any>, mcpFiles?: string) {
  return [
    { action: "external_directory", resource: "*", effect: "deny" },
    ...fileRoots(request, context, mcpFiles).flatMap(root => [
      { action: "external_directory", resource: join(root.path, "*"), effect: "allow" },
      { action: "edit", resource: join(root.path, "*"), effect: root.write ? "allow" : "deny" }]),
  ]
}

// Directories file tools may use outside the session directory; write: false is read-only.
export function fileRoots(request: Pick<Request, "home">, context: Record<string, any>, mcpFiles?: string) {
  return [
    { path: join(request.home, "skills"), write: false },
    { path: process.env.AGENTTEAMS_PLUGIN_DIR, write: false },
    { path: process.env.TEAMHARNESS_SHARED_DIR, write: false },
    { path: mcpFiles, write: false },
    ...(context.execution ? [{ path: context.context?.scratchDirectory, write: true }] : []),
  ].filter((root): root is { path: string; write: boolean } => Boolean(root.path))
}

// Outside a Task, MCP files are staged in <workspace>/.agentteams/mcp-files (a Task uses its scratch
// directory). Undefined, so nothing is staged, unless both components are real directories, not links.
export async function mcpScratch(request: Pick<Request, "directory">) {
  let directory = request.directory
  for (const name of [".agentteams", "mcp-files"]) {
    directory = join(directory, name)
    const stat = await lstat(directory).catch(() => undefined)
    if (!stat) await mkdir(directory).catch(() => {})
    const current = await lstat(directory).catch(() => undefined)
    if (!current?.isDirectory()) return undefined
  }
  // Core stages only into an absolute, resolved directory.
  return realpath(directory)
}

const CONFIG_PREFIX = "agentteams-opencode-config-"

// Removes config directories left by a killed driver: this user's real directories with the prefix.
export async function removeStaleConfigs(current?: string) {
  const parent = tmpdir()
  for (const name of await readdir(parent).catch(() => [] as string[])) {
    const path = join(parent, name)
    if (!name.startsWith(CONFIG_PREFIX) || path === current) continue
    const stat = await lstat(path).catch(() => undefined)
    if (!stat?.isDirectory() || stat.uid !== process.getuid?.()) continue
    await rm(path, { recursive: true, force: true }).catch(() => {})
  }
}

export async function run(request: Request, rpc: Rpc = nativeRpc, check = false): Promise<RunResult> {
  const stats = { modelCalls: 0, toolCalls: 0 }
  const binding: Binding = { sessionID: "", host: undefined, phaseComplete: false, receipts: [], stats }
  const controls = new TurnControls(() => binding.host, () => binding.sessionID, rpc, () => binding.phaseComplete)
  // Human inputs Core added during a Task create, by event ID: room ID.
  const refreshed = new Map<string, string>()
  const state = { shuttingDown: false }
  // Shutdown, at any point: no new step starts; a running one is recorded, then the turn ends.
  const interrupt = () => {
    state.shuttingDown = true
    controls.halt.abort()
    if (binding.sessionID) void binding.host.sessions.interrupt({ sessionID: binding.sessionID, resume: false }).catch(() => {})
  }
  process.on("SIGTERM", interrupt)
  process.on("SIGINT", interrupt)
  // Listen before preparation, so a stop claimed during startup is applied.
  // Without a control channel the turn still runs; the parent forces a claimed stop.
  if (request.controlSocket) {
    await controls.listen(request.controlSocket).catch(() => console.error("OpenCode control channel unavailable"))
  }
  try {
    return { ...await turn(request, rpc, check, binding, controls, refreshed, state), stats: { ...stats } }
  } catch (error) {
    // During shutdown, any failure is reported as the shutdown.
    const failure = state.shuttingDown && !(error instanceof NativeTurnError)
      ? new NativeTurnError({ type: "interrupted", retryable: false }, true) : error
    const confirmed = confirmedInputs(controls, refreshed)
    throw failure instanceof Error
      ? Object.assign(failure, { stats: { ...stats }, ...(confirmed ? { refreshedInputs: confirmed } : {}) }) : failure
  } finally {
    await controls.close(request.controlSocket)
    process.removeListener("SIGTERM", interrupt)
    process.removeListener("SIGINT", interrupt)
  }
}

function confirmedInputs(controls: TurnControls, refreshed: Map<string, string>) {
  const delivered = [...refreshed].filter(([id]) => controls.steers.get(id)?.state === "delivered")
  return delivered.length ? delivered.map(([eventId, roomId]) => ({ eventId, roomId })) : undefined
}

async function turn(request: Request, rpc: Rpc, check: boolean, binding: Binding, controls: TurnControls,
  refreshed: Map<string, string>, state: { shuttingDown: boolean }): Promise<RunResult> {
  // A halted startup ends before its turn begins: stopped, or a shutdown failure.
  const halted = (session_id = ""): RunResult => {
    if (state.shuttingDown) throw new NativeTurnError({ type: "interrupted", retryable: false }, true)
    return { session_id, answer: "", phaseComplete: false, stopped: true, steers: controls.states() }
  }
  const prepared = check ? { context: { role: request.role }, schema: {
    description: "AgentTeams Task", inputSchema: { type: "object", properties: {} },
  }, inactive: false } : await prepare(request, rpc)
  if (prepared.inactive) return { answer: "", session_id: "", phaseComplete: false, inactive: true }
  if (controls.halt.signal.aborted) return halted()
  const context: Record<string, any> = prepared.context
  // Only a Task execution owns a file checkpoint; a Task-room follow-up does not.
  const restored = context.execution && request.identity.task_id ? await rpc("recovery", { action: "restore_outputs",
    identity: request.identity, output: context.context.outputDirectory, scratch: context.context.scratchDirectory }) : undefined
  const directory = context.execution ? context.context.outputDirectory : request.directory
  await mkdir(directory, { recursive: true })
  const nativeRoot = join(request.home, ".opencode")
  await mkdir(nativeRoot, { recursive: true })
  // Set per session: the native database rejects a message ID reused across sessions.
  let inputID = ""
  const text = [request.text, ...(restored?.notice ? [restored.notice] : []), ...(request.sources || []).map(source =>
    "Trusted Matrix input:\n" + JSON.stringify(source.snapshot.input))].join("\n\n")
  let committed = false
  const spans = check ? undefined : telemetry({ "agentteams.worker.name": process.env.AGENTTEAMS_WORKER_NAME || "",
    "agentteams.runtime": "opencode", "agentteams.role": request.role,
    "agentteams.task.id": request.identity.task_id || context.execution || context.completion || context.review?.[0] || context.planning?.[0] || "",
    "agentteams.team.id": request.identity.team_id || request.team || "",
    "agentteams.room.id": request.event?.room_id || "", "agentteams.event.id": request.event?.event_id || "",
    "agentteams.input.event_ids": (request.sources || []).map(source => source.snapshot?.input?.event_id).filter(Boolean).join(","),
    "agentteams.coordination.id": request.event?.meta?.teamharness_coordination?.id || "",
    "agentteams.coordination.kind": request.event?.meta?.teamharness_coordination?.kind || "",
    "agentteams.execution.generation": String(request.identity.generation ?? "") })
  if (spans) {
    const bridge = rpc
    rpc = (method, payload) => spans.step("opencode.rpc." + method,
      { "agentteams.rpc.operation": String(payload.action || payload.operation || "") }, () => bridge(method, payload))
  }
  // Coordination phases use only the public Task tool.
  const coordinator = Boolean(context.planning || context.review || context.completion)
  const servers = !check && !coordinator && request.mcpServers?.length
    ? new McpServers(request.mcpServers, request.baseURL, { Authorization: "Bearer " + request.apiKey }) : undefined
  let failed: unknown, configRoot: string | undefined
  // Every exit closes the MCP transports and telemetry; an open stream would keep this process alive.
  try {
    const mcpFiles = servers && !context.execution ? await mcpScratch(request) : undefined
    const mcp = servers ? { servers, tools: await servers.discover(controls.halt.signal), member: request.member,
      ...(mcpFiles ? { scratch: mcpFiles } : {}) } : undefined
    if (controls.halt.signal.aborted) return halted()
    const plugin = createPlugin({ rpc, context, schema: prepared.schema, identity: request.identity,
      telemetry: spans, mcp,
      instructions: request.instructions, directory, binding, fileRoots: fileRoots(request, context, mcpFiles),
      async beforeModel(sessionID) {
        if (committed) return
        const row = await binding.host.session.message.get({ sessionID, messageID: inputID })
        if (row.type !== "user" || row.text !== text) throw Error("Native User input was not durably admitted")
        const digest = createHash("sha256").update(JSON.stringify(row)).digest("hex")
        for (const source of request.sources || []) {
          await rpc("recovery", { action: "matrix.native.commit", event_key: source.key,
            snapshot: source.snapshot, native_ref: sessionID + ":" + inputID, native_digest: digest })
        }
        committed = true
      },
      afterModelInput: () => controls.deliver(),
      async refreshInputs(inputs) {
        for (const input of inputs) {
          refreshed.set(input.eventId, input.roomId)
          if (!controls.steers.has(input.eventId)) {
            await controls.handle({ action: "steer", event_id: input.eventId, sender: input.userId, body: input.body })
          }
        }
      },
      inputsDelivered: eventIDs => eventIDs.every(id => controls.steers.get(id)?.state === "delivered"),
      stopped: () => controls.stopped || state.shuttingDown,
      async onPhaseComplete() {
        await controls.cancelQueued()
        void binding.host.sessions.interrupt({ sessionID: binding.sessionID, resume: false }).catch(() => {})
      },
    })
    // Disable project-level configuration so a task checkout cannot replace
    // the trusted AT plugin or install untracked execution paths.
    const config = {
      providers: { "agentteams-gateway": { name: "AgentTeams gateway",
        package: "@opencode/ai/providers/openai-compatible", activation: "enabled",
        settings: { baseURL: request.baseURL, apiKey: request.apiKey },
        models: { [request.model]: { name: request.model } },
      } },
      skills: [join(request.home, "skills")],
      permissions: [
        { action: "read", resource: "*", effect: "allow" },
        { action: "edit", resource: "*", effect: "allow" },
        { action: "skill", resource: "*", effect: "allow" },
        { action: "shell", resource: "*", effect: request.allowShell ? "allow" : "deny" },
        { action: "execute", resource: "*", effect: "deny" },
        { action: "subagent", resource: "*", effect: "deny" },
        ...fileScope(request, context, mcpFiles),
      ],
    }
    // OpenCode loads plugins, instructions and config from its config directory; a fresh, empty one per
    // turn keeps files a tool wrote under the Worker home out of the native host. The database stays.
    configRoot = await mkdtemp(join(tmpdir(), CONFIG_PREFIX))
    await removeStaleConfigs(configRoot)
    const host = await OpenCode.create({ database: { path: join(nativeRoot, "sessions.sqlite") },
      config: { directory: configRoot, project: false, claude: false, content: JSON.stringify(config) },
      instructions: { claude: false },
      models: { fetch: false }, fs: { filewatcher: false }, plugins: [plugin] })
    binding.host = host
    try {
      const session = await host.sessions.create({ location: { directory }, agent: "build",
        model: { providerID: "agentteams-gateway", id: request.model } })
      binding.sessionID = session.id
      inputID = "msg_" + createHash("sha256").update(session.id + "\0" + request.text).digest("hex")
      spans?.session(session.id)
      if (check) return { session_id: session.id, answer: "", phaseComplete: false }
      try {
        const started = await controls.begin(() => host.sessions.prompt({ sessionID: session.id, id: inputID, text,
          metadata: { "agentteams.event_id": request.event?.event_id || "task-recovery" } }))
        // Halted before the turn began: no input was admitted and no model request made.
        if (!started) return halted(session.id)
        await host.experimental.session.wait({ sessionID: session.id })
        await controls.discard()
        // Report only after every started operation recorded its result.
        await binding.guard?.idle()
        const messages = await host.sessions.context({ sessionID: session.id })
        const idles = messages.filter(message => message.type === "idle")
        // A persisted phase result wins over a stop. Otherwise any unsuccessful idle after
        // the stop is its evidence; a post-stop wake can append a later idle.
        const stopped = controls.stopped && !binding.phaseComplete
          && idles.some(idle => idle.type === "idle" && idle.outcome !== "succeeded")
        const confirmed = confirmedInputs(controls, refreshed)
        const result = { session_id: session.id, phaseComplete: binding.phaseComplete, stopped,
          ...(binding.displayText ? { displayText: binding.displayText } : {}), steers: controls.states(),
          ...(confirmed ? { refreshedInputs: confirmed } : {}) }
        const answer = messages.filter(message => message.type === "assistant").flatMap(message =>
          message.content.filter(part => part.type === "text").map(part => part.text)).join("\n")
        if (stopped) return { ...result, answer }
        const idle = idles.at(-1)
        if (idle?.type === "idle" && idle.outcome !== "succeeded" && !binding.phaseComplete) {
          throw NativeTurnError.from(idle.error, idle.outcome, state.shuttingDown)
        }
        if (!committed) throw Error("The native turn did not admit its input")
        return { ...result, answer }
      } finally {
        controls.active = false
      }
    } finally {
      await host.close()
    }
  } catch (error) {
    failed = error
    throw error
  } finally {
    await servers?.close()
    if (configRoot) await rm(configRoot, { recursive: true, force: true })
    await spans?.close(failed)
  }
}

if (import.meta.main) {
  // stdout carries only the result; library logging goes to stderr.
  console.log = console.info = console.debug = (...args: unknown[]) => console.error(...args)
  try {
    const request = JSON.parse(await Bun.stdin.text())
    process.stdout.write(JSON.stringify(await run(request, nativeRpc, process.argv.includes("--check"))) + "\n")
  } catch (error) {
    // Request bodies and credentials stay out of the managed log stream. A requested shutdown
    // keeps the failed exit and payload: the turn did not finish.
    if (error instanceof NativeTurnError && error.shutdown) console.error("OpenCode native turn interrupted by shutdown")
    else console.error("OpenCode native turn failed:", error instanceof Error ? error.name : "Error")
    // Refreshed Human inputs the session confirmed before the failure, for the bridge to record, and turn counts.
    const { refreshedInputs, stats } = (error ?? {}) as { refreshedInputs?: unknown; stats?: unknown }
    process.stdout.write(JSON.stringify({ ...(error instanceof NativeTurnError ? { failure: error.failure } : {}),
      ...(refreshedInputs ? { refreshedInputs } : {}), stats: stats ?? { modelCalls: 0, toolCalls: 0 } }) + "\n")
    process.exitCode = 1
  }
  // Exit 1 s after stdout is flushed, even if a library keeps a handle open.
  process.stdout.write("", () => setTimeout(() => process.exit(), 1000).unref())
}
