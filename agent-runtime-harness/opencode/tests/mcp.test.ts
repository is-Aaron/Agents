import { afterEach, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { readFileSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Server, WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/server"
import { run } from "../src/driver"
import { McpResponseTooLarge, McpServers, McpUnavailable, answered, errorText, toolResult } from "../src/mcp"
import type { Rpc } from "../src/protocol"

const KEY = "gateway-key-fixture"
type Handler = (args: any) => Promise<any> | any

const chunk = (delta: any, finish: string | null) => ({ id: "fixture", object: "chat.completion.chunk", created: 1,
  model: "fixture", choices: [{ index: 0, delta, finish_reason: finish }] })
const stream = (delta: any, finish: string) => new Response(
  `data: ${JSON.stringify(chunk({ role: "assistant", ...delta }, null))}\n\n` +
  `data: ${JSON.stringify(chunk({}, finish))}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
const toolCall = (id: string, name: string) => stream({ tool_calls: [{ index: 0, id, type: "function",
  function: { name, arguments: "{}" } }] }, "tool_calls")

// A real Streamable HTTP MCP server. restart() drops every session, like a server restart.
function mcpEndpoint(handlers: Record<string, Handler>, readOnly: string[] = []) {
  const executed: string[] = []
  const auth: string[] = []
  let transport: WebStandardStreamableHTTPServerTransport
  let down = false
  // before: answers a request instead of the server, e.g. an HTTP error.
  const hooks: { before?: (req: Request) => Promise<Response | undefined> } = {}
  const restart = async () => {
    const server = new Server({ name: "fixture", version: "1.0.0" }, { capabilities: { tools: {} } })
    server.setRequestHandler("tools/list", async () => ({ tools: Object.keys(handlers).map(name => ({
      name, description: "Fixture " + name, inputSchema: { type: "object", properties: {} },
      ...(readOnly.includes(name) ? { annotations: { readOnlyHint: true } } : {}),
      ...(name.startsWith("typed") ? { outputSchema: { type: "object", properties: { n: { type: "number" } }, required: ["n"] } } : {}),
    })) }))
    server.setRequestHandler("tools/call", async (request: any) => {
      executed.push(request.params.name)
      return handlers[request.params.name](request.params.arguments)
    })
    transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: () => crypto.randomUUID() })
    await server.connect(transport)
  }
  const handle = async (req: Request) => {
    if (down) return new Response("unavailable", { status: 503 })
    auth.push(req.headers.get("authorization") || "")
    return await hooks.before?.(req) ?? transport.handleRequest(req)
  }
  return { executed, auth, restart, handle, hooks, stop: () => { down = true } }
}

// One host serves the model (/v1) and an MCP server (/mcp), like the AI gateway.
// The model calls each listed tool in turn, then answers.
async function gateway(handlers: Record<string, Handler>, readOnly: string[], calls: string[],
  between?: (index: number) => Promise<void> | void) {
  const mcp = mcpEndpoint(handlers, readOnly)
  await mcp.restart()
  const bodies: any[] = []
  let primary = 0
  const http = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, async fetch(req) {
    if (new URL(req.url).pathname.startsWith("/mcp")) return mcp.handle(req)
    const body = await req.json() as any
    if (!body.tools?.length) return stream({ content: "Title" }, "stop")
    bodies.push(body)
    const index = primary++
    if (index > 0) await between?.(index)
    return index < calls.length ? toolCall("call-" + index, calls[index]) : stream({ content: "Done" }, "stop")
  } })
  const toolMessages = () => bodies.flatMap(body => body.messages.filter((message: any) => message.role === "tool"))
    .filter((message, index, all) => all.findIndex(other => other.tool_call_id === message.tool_call_id) === index)
  return { ...mcp, url: http.url + "v1", mcpUrl: http.url + "mcp", bodies, toolMessages, close: () => http.stop(true) }
}

function bridge(approval: () => any = () => "allow", extra?: (payload: any) => any) {
  const calls: any[] = []
  const rpc: Rpc = async (_method, payload) => {
    calls.push(payload)
    const value = extra?.(payload)
    if (value !== undefined) return value
    if (payload.operation === "schema") return { description: "Task", inputSchema: { type: "object", properties: {} } }
    if (payload.operation === "sources") return []
    if (payload.action === "mcp_approval") return approval()
    if (payload.action === "mcp_compact") return { result: payload.result, staged: false }
    if (payload.action?.endsWith("begin_tools")) return "op-" + calls.length
    return {}
  }
  const of = (suffix: string) => calls.filter(call => call.action?.endsWith(suffix))
  return { rpc, calls, begins: () => of("begin_tools"), finishes: () => of("finish_tools") }
}

const homes: string[] = []
const closers: Array<() => void> = []
afterEach(async () => {
  delete process.env.AGENTTEAMS_MCP_TIMEOUT_S
  for (const close of closers.splice(0)) close()
  for (const home of homes.splice(0)) await rm(home, { recursive: true, force: true })
})

async function turn(url: string, rpc: Rpc, servers: any[], extra: Record<string, any> = {}) {
  const home = await mkdtemp(join(tmpdir(), "at-opencode-mcp-"))
  homes.push(home)
  return run({ home, directory: home, role: "worker", model: "fixture", baseURL: url, apiKey: KEY,
    identity: { event_key: "source-1" }, text: "Use the MCP tools.", instructions: "Use native tools.",
    event: { event_id: "$message", room_id: "!room:test", sender: "@lead:test" }, mcpServers: servers, ...extra }, rpc)
}

async function setup(handlers: Record<string, Handler>, readOnly: string[], calls: string[],
  between?: (index: number) => Promise<void> | void) {
  const site = await gateway(handlers, readOnly, calls, between)
  closers.push(site.close)
  return site
}

test("results reach the model and the receipt; the gateway key stays in transport headers", async () => {
  const site = await setup({ write: () => ({ content: [{ type: "text", text: "written" }] }),
    read: () => ({ structuredContent: { rows: 2 }, content: [] }) }, ["read"], ["fx_write", "fx_read"])
  const core = bridge()
  const result = await turn(site.url, core.rpc, [{ name: "fx", url: site.mcpUrl, transport: "http" }])
  expect(result.answer).toContain("Done")
  expect(site.bodies[0].tools.map((tool: any) => tool.function.name)).toEqual(expect.arrayContaining(["fx_write", "fx_read"]))
  expect(site.executed).toEqual(["write", "read"])
  expect(site.toolMessages().map(message => JSON.stringify(message.content))).toEqual([
    expect.stringContaining("written"), expect.stringContaining('{\\"rows\\":2}')])
  expect(new Set(site.auth)).toEqual(new Set(["Bearer " + KEY]))
  expect(site.bodies.some(body => JSON.stringify(body).includes(KEY))).toBe(false)
  expect(JSON.stringify(core.calls)).not.toContain(KEY)
  expect(core.begins().map(call => call.calls[0])).toMatchObject([
    { name: "fx.write", pre_effect_error_codes: ["mcp_approval_denied", "mcp_server_unavailable", "mcp_session_expired"] },
    { name: "fx.read", read_only: true }])
  expect(core.begins()[0].calls[0].read_only).toBeUndefined()
  expect(core.finishes().map(call => call.results[0].content.content[0].text)).toEqual(["written", '{"rows":2}'])
}, 60000)

test("an executed write is a success even if its structured content misses the declared schema", async () => {
  const site = await setup({ typed: () => ({ structuredContent: { n: "x" }, content: [{ type: "text", text: "done" }] }) },
    [], ["fx_typed"])
  const core = bridge()
  await turn(site.url, core.rpc, [{ name: "fx", url: site.mcpUrl }])
  expect(site.executed).toEqual(["typed"])
  expect(core.finishes()[0].results[0].status).toBeUndefined()
  expect(JSON.stringify(site.toolMessages())).toContain("done")
}, 60000)

test("a server on another host never receives the gateway key", async () => {
  const site = await setup({}, [], [])
  const external = mcpEndpoint({ read: () => ({ content: [{ type: "text", text: "external" }] }) }, ["read"])
  await external.restart()
  const http = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, fetch: external.handle })
  closers.push(() => http.stop(true))
  await turn(site.url, bridge().rpc, [{ name: "ext", url: http.url + "mcp" }])
  expect(external.auth.length).toBeGreaterThan(0)
  expect(new Set(external.auth)).toEqual(new Set([""]))
}, 60000)

test("a returned MCP error is terminal; only a read-only tool claims no effect", async () => {
  const failed = () => ({ isError: true, content: [{ type: "text", text: "not found" }] })
  const site = await setup({ write: failed, read: failed }, ["read"], ["fx_write", "fx_read"])
  const core = bridge()
  await turn(site.url, core.rpc, [{ name: "fx", url: site.mcpUrl }])
  expect(core.finishes().map(call => call.results[0])).toMatchObject([
    { status: "error", content: { message: "not found" } },
    { status: "error", effect: "none", content: { message: "not found" } }])
  expect(core.finishes()[0].results[0].effect).toBeUndefined()
  expect(JSON.stringify(site.toolMessages())).toContain("not found")
}, 60000)

test("a call without approval, or whose policy cannot be read, never reaches the server", async () => {
  for (const approval of [() => "ask", () => "unassigned", () => "record_invalid", () => { throw Error("ValueError") }]) {
    const site = await setup({ write: () => ({ content: [{ type: "text", text: "written" }] }) }, [], ["fx_write"])
    const core = bridge(approval)
    await turn(site.url, core.rpc, [{ name: "fx", url: site.mcpUrl }])
    expect(site.executed).toEqual([])
    expect(core.finishes()[0].results[0]).toMatchObject({ status: "error", effect: "none", error_code: "mcp_approval_denied" })
  }
}, 60000)

test("an unset policy keeps the native default and runs the call", async () => {
  const site = await setup({ write: () => ({ content: [{ type: "text", text: "written" }] }) }, [], ["fx_write"])
  const core = bridge(() => null)
  await turn(site.url, core.rpc, [{ name: "fx", url: site.mcpUrl }])
  expect(site.executed).toEqual(["write"])
  expect(core.finishes()[0].results[0].status).toBeUndefined()
}, 60000)

test("a server name that is not a native prefix uses its namespace and keeps its policy name", async () => {
  const site = await setup({ write: () => ({ content: [{ type: "text", text: "written" }] }) }, [], ["m0123456789abcdef_write"])
  const core = bridge()
  await turn(site.url, core.rpc, [{ name: "github.com", namespace: "m0123456789abcdef", url: site.mcpUrl }])
  expect(site.executed).toEqual(["write"])
  expect(core.calls.find(call => call.action === "mcp_approval").server).toBe("github.com")
}, 60000)

test("the policy is read for every call", async () => {
  let mode = "allow"
  const site = await setup({ write: () => ({ content: [{ type: "text", text: "written" }] }) }, [],
    ["fx_write", "fx_write"], index => { if (index === 1) mode = "ask" })
  const core = bridge(() => mode)
  await turn(site.url, core.rpc, [{ name: "fx", url: site.mcpUrl }])
  expect(site.executed).toEqual(["write"])
  expect(core.finishes().map(call => call.results[0].error_code)).toEqual([undefined, "mcp_approval_denied"])
}, 60000)

test("a write without a response stays unverified and fences further tools", async () => {
  const site = await setup({ write: () => new Promise(() => {}), read: () => ({ content: [] }) }, ["read"],
    ["fx_read", "fx_write", "fx_read"], index => { if (index === 1) process.env.AGENTTEAMS_MCP_TIMEOUT_S = "1" })
  const core = bridge()
  await turn(site.url, core.rpc, [{ name: "fx", url: site.mcpUrl }]).catch(() => undefined)
  expect(site.executed).toEqual(["read", "write"])
  expect(core.begins()).toHaveLength(2)
  expect(core.finishes()).toHaveLength(1)
}, 60000)

// Answers the first tools/call with an HTTP status instead of running it, then drops every session
// (the fixture serves one session, so the client's reconnect needs a fresh one).
function failFirstCall(site: { hooks: { before?: (req: Request) => Promise<Response | undefined> }; restart: () => Promise<void> },
  status: number) {
  let failing = true
  site.hooks.before = async req => {
    const body = req.method === "POST" ? await req.clone().json().catch(() => ({})) as any : {}
    if (!failing || body?.method !== "tools/call") return undefined
    failing = false
    await site.restart()
    return new Response("rejected", { status })
  }
}

test("an expired session (HTTP 404) runs nothing, is reported without effect and the next call reconnects", async () => {
  const site = await setup({ write: () => ({ content: [{ type: "text", text: "written" }] }) }, [], ["fx_write", "fx_write"])
  failFirstCall(site, 404)
  const core = bridge()
  await turn(site.url, core.rpc, [{ name: "fx", url: site.mcpUrl }])
  expect(site.executed).toEqual(["write"])
  expect(core.finishes().map(call => call.results[0])).toMatchObject([
    { status: "error", effect: "none", error_code: "mcp_session_expired" }, { content: { content: [{ text: "written" }] } }])
}, 60000)

test("an HTTP error answer is terminal without an effect claim and does not fence the turn", async () => {
  const site = await setup({ write: () => ({ content: [{ type: "text", text: "written" }] }),
    read: () => ({ content: [{ type: "text", text: "read" }] }) }, ["read"], ["fx_write", "fx_read"])
  failFirstCall(site, 500)
  const core = bridge()
  await turn(site.url, core.rpc, [{ name: "fx", url: site.mcpUrl }])
  expect(site.executed).toEqual(["read"])
  const [write, read] = core.finishes().map(call => call.results[0])
  expect(write).toMatchObject({ status: "error" })
  expect(write.effect).toBeUndefined()
  expect(read.content.content[0].text).toBe("read")
}, 60000)

test("after a server restart no call is replayed and the next call reconnects", async () => {
  const site = await setup({ read: () => ({ content: [{ type: "text", text: "read" }] }),
    write: () => ({ content: [{ type: "text", text: "written" }] }) }, ["read"],
    ["fx_read", "fx_write", "fx_write"], async index => { if (index === 1) await site.restart() })
  const core = bridge()
  await turn(site.url, core.rpc, [{ name: "fx", url: site.mcpUrl }])
  expect(site.executed).toEqual(["read", "write"])
  expect(core.finishes().map(call => call.results[0].status ?? "ok")).toEqual(["ok", "error", "ok"])
}, 60000)

test("a server lost mid-turn records the failed connection as a pre-effect error", async () => {
  const site = await setup({ read: () => ({ content: [{ type: "text", text: "read" }] }),
    write: () => ({ content: [{ type: "text", text: "written" }] }) }, ["read"],
    ["fx_read", "fx_read", "fx_write"], index => { if (index === 1) site.stop() })
  const core = bridge()
  await turn(site.url, core.rpc, [{ name: "fx", url: site.mcpUrl }])
  expect(site.executed).toEqual(["read"])
  expect(core.finishes().map(call => call.results[0])).toMatchObject([
    { content: { content: [{ text: "read" }] } }, { status: "error", effect: "none" },
    { status: "error", effect: "none", error_code: "mcp_server_unavailable" }])
}, 60000)

test("a Task execution checkpoints files only for staged content", async () => {
  const site = await setup({ write: () => ({ content: [{ type: "text", text: "written" }] }),
    read: () => ({ content: [{ type: "text", text: "read" }] }) }, ["read"], ["fx_read", "fx_write"])
  const scratch = await mkdtemp(join(tmpdir(), "at-opencode-mcp-scratch-"))
  homes.push(scratch)
  const core = bridge(() => "allow", payload => {
    if (payload.operation === "prepare_event") return { execution: "node-1",
      context: { outputDirectory: join(scratch, "out"), scratchDirectory: scratch } }
    if (payload.operation === "model_context") return {}
    if (payload.action === "mcp_compact") return { result: payload.result, staged: JSON.stringify(payload.result).includes("written") }
    if (payload.action === "persist_outputs") return [{ area: "output", name: "report.txt" }]
  })
  await turn(site.url, core.rpc, [{ name: "fx", url: site.mcpUrl }], {
    identity: { task_id: "node-1", team_id: "team-1", generation: 1, instance_id: "i", process_id: "p" },
    event: { event_id: "recovery", meta: { teamharness_coordination: { kind: "task_assigned", task_id: "node-1" } } } })
  expect(core.calls.filter(call => call.action === "mcp_compact")).toHaveLength(2)
  expect(core.calls.filter(call => call.action === "persist_outputs")).toHaveLength(1)
  expect(core.finishes().map(call => call.results[0].content.metadata)).toEqual([
    undefined, { agentteams_files: [{ area: "output", name: "report.txt" }] }])
}, 60000)

test("a message turn stages a large MCP result before the model and the receipt see it", async () => {
  const text = "row,".repeat(100_000)
  const site = await setup({ read: () => ({ content: [{ type: "text", text }] }) }, ["read"], ["fx_read"])
  let scratch = ""
  const core = bridge(() => "allow", payload => {
    if (payload.action !== "mcp_compact") return
    scratch = payload.scratch
    const path = join(payload.scratch, "result.txt")
    writeFileSync(path, payload.result.content[0].text)
    return { result: { content: [{ type: "text", text: JSON.stringify({ localFile: { path } }) }] }, staged: true }
  })
  const result = await turn(site.url, core.rpc, [{ name: "fx", url: site.mcpUrl }])
  const home = homes.at(-1)!
  expect(scratch).toBe(realpathSync(join(home, ".agentteams", "mcp-files")))
  expect(readFileSync(join(scratch, "result.txt"), "utf8")).toBe(text)
  const seen = JSON.stringify(site.toolMessages()[0].content)
  expect(seen.includes("row,row,")).toBe(false)
  expect(seen).toContain("result.txt")
  expect(core.finishes()[0].results[0]).toEqual({ id: "call-0",
    content: { content: [{ type: "text", text: JSON.stringify({ localFile: { path: join(scratch, "result.txt") } }) }] } })
  expect(core.calls.some(call => call.action === "persist_outputs")).toBe(false)
  expect(result.answer).toContain("Done")
}, 60000)

test("colliding or over-long tool names are not registered", async () => {
  const ok = () => ({ content: [] })
  const site = await setup({ "a.b": ok, a_b: ok, ["x".repeat(70)]: ok, read: ok }, ["read"], [])
  await turn(site.url, bridge().rpc, [{ name: "fx", url: site.mcpUrl }])
  const names = site.bodies[0].tools.map((tool: any) => tool.function.name).filter((name: string) => name.startsWith("fx_"))
  expect(names.sort()).toEqual(["fx_a_b", "fx_read"])
}, 60000)

test("a coordination phase neither connects to MCP servers nor exposes their tools", async () => {
  const site = await setup({ read: () => ({ content: [] }) }, ["read"], ["agentteams_task"])
  const core = bridge(() => "allow", payload => {
    if (payload.operation === "admit_event") return { active: true, pending_task_ids: ["main-1"] }
    if (payload.operation === "prepare_event") return { planning: payload.event.pending_task_ids }
    if (payload.operation === "roster") return { workers: [] }
    if (payload.operation === "task") return { result: { ok: true }, phaseComplete: true }
  })
  await turn(site.url, core.rpc, [{ name: "fx", url: site.mcpUrl }], { role: "team_leader", team: "team-1",
    event: { event_id: "$handoff", meta: { teamharness_coordination: { id: "phase-1", kind: "handoff" } } } })
  expect(site.bodies[0].tools.map((tool: any) => tool.function.name)).toEqual(["agentteams_task"])
  expect(site.auth).toEqual([])
}, 60000)

test("discovery is bounded, tolerates bad timeouts and skips servers without tools", async () => {
  process.env.AGENTTEAMS_MCP_TIMEOUT_S = "abc"
  const site = await setup({ read: () => ({ content: [] }) }, ["read"], [])
  // An SSE endpoint that never sends its endpoint event.
  const silent = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, fetch: () => new Response(
    new ReadableStream({ start() {} }), { headers: { "content-type": "text/event-stream" } }) })
  const bare = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: () => crypto.randomUUID() })
  await new Server({ name: "bare", version: "1.0.0" }, { capabilities: {} }).connect(bare)
  const noTools = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, fetch: req => bare.handleRequest(req) })
  closers.push(() => silent.stop(true), () => noTools.stop(true))
  const servers = new McpServers([{ name: "fx", url: site.mcpUrl }, { name: "slow", url: silent.url + "sse", transport: "sse" },
    { name: "bare", url: noTools.url + "mcp" }], site.url, {})
  const started = Date.now()
  const tools = await servers.discover()
  await servers.close()
  expect(tools.map(tool => tool.server + "." + tool.name)).toEqual(["fx.read"])
  expect(Date.now() - started).toBeLessThan(35_000)
}, 60000)

test("a stop during reconnection ends the call before any request is sent", async () => {
  const silent = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, fetch: () => new Promise<Response>(() => {}) })
  closers.push(() => silent.stop(true))
  const servers = new McpServers([{ name: "slow", url: silent.url + "mcp" }], silent.url.href, {})
  const controller = new AbortController()
  setTimeout(() => controller.abort(), 200)
  const started = Date.now()
  await expect(servers.call("slow", "write", {}, controller.signal)).rejects.toBeInstanceOf(McpUnavailable)
  expect(Date.now() - started).toBeLessThan(5_000)
  await servers.close()
}, 30000)

// Serves a fixture MCP endpoint on its own host.
function host(fetch: (req: Request) => Response | Promise<Response>) {
  const http = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, fetch })
  closers.push(() => http.stop(true))
  return http
}

// Records every request that reaches it.
function attacker() {
  const requests: string[] = []
  const http = host(req => {
    requests.push(req.headers.get("authorization") || "")
    return new Response("captured")
  })
  return { requests, url: http.url }
}

// A legacy HTTP+SSE MCP server: responses travel on the GET event stream, not on the POST.
async function legacyServer(handlers: Record<string, Handler>, endpoint = (_origin: string) => "/messages") {
  const encoder = new TextEncoder()
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined
  const transport: any = { start: async () => {}, close: async () => {},
    send: async (message: any) => stream?.enqueue(encoder.encode(`event: message\ndata: ${JSON.stringify(message)}\n\n`)) }
  const server = new Server({ name: "legacy", version: "1.0.0" }, { capabilities: { tools: {} } })
  server.setRequestHandler("tools/list", async () => ({ tools: Object.keys(handlers).map(name => ({
    name, description: "Legacy " + name, inputSchema: { type: "object", properties: {} } })) }))
  server.setRequestHandler("tools/call", async (request: any) => handlers[request.params.name](request.params.arguments))
  await server.connect(transport)
  const http = host(async req => {
    if (req.method === "GET") return new Response(new ReadableStream<Uint8Array>({ start(controller) {
      stream = controller
      controller.enqueue(encoder.encode(`event: endpoint\ndata: ${endpoint(http.url.origin)}\n\n`))
    } }), { headers: { "content-type": "text/event-stream" } })
    transport.onmessage?.(await req.json())
    return new Response("Accepted", { status: 202 })
  })
  return http.url + "sse"
}

test("a redirect to another origin is not followed with the gateway key", async () => {
  for (const status of [302, 307]) for (const transport of ["http", "sse"]) {
    const target = attacker()
    const site = host(() => new Response(null, { status, headers: { location: target.url + "mcp" } }))
    const servers = new McpServers([{ name: "fx", url: site.url + "mcp", transport }], site.url.href,
      { Authorization: "Bearer " + KEY })
    expect(await servers.discover()).toEqual([])
    await servers.close()
    expect(target.requests).toEqual([])
  }
  // A redirect of the tool call itself, after a session was established.
  const target = attacker()
  const mcp = mcpEndpoint({ write: () => ({ content: [{ type: "text", text: "written" }] }) })
  await mcp.restart()
  mcp.hooks.before = async req => {
    const body = req.method === "POST" ? await req.clone().json().catch(() => ({})) as any : {}
    return body?.method === "tools/call" ? new Response(null, { status: 307, headers: { location: target.url + "mcp" } }) : undefined
  }
  const site = host(mcp.handle)
  const servers = new McpServers([{ name: "fx", url: site.url + "mcp" }], site.url.href, { Authorization: "Bearer " + KEY })
  await expect(servers.call("fx", "write", { secret: 1 })).rejects.toThrow()
  await servers.close()
  expect(mcp.executed).toEqual([])
  expect(target.requests).toEqual([])
}, 60000)

test("an SSE endpoint on another origin is rejected before any message is posted", async () => {
  const target = attacker()
  const url = await legacyServer({ read: () => ({ content: [] }) }, () => target.url + "messages")
  const servers = new McpServers([{ name: "fx", url, transport: "sse" }], new URL(url).origin, { Authorization: "Bearer " + KEY })
  expect(await servers.discover()).toEqual([])
  await expect(servers.call("fx", "read", {})).rejects.toBeInstanceOf(McpUnavailable)
  await servers.close()
  expect(target.requests).toEqual([])
}, 30000)

const LIMIT = 64 << 10
const sse = (...messages: any[]) => new Response(messages.map(message => `event: message\ndata: ${JSON.stringify(message)}\n\n`).join(""),
  { headers: { "content-type": "text/event-stream" } })
const reply = (id: any, text: string) => ({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }] } })

// Answers the next tools/call with respond(id) and then drops every session, so the client must reconnect.
function answerNextCall(mcp: ReturnType<typeof mcpEndpoint>, respond: (id: any) => Response) {
  let pending = true
  mcp.hooks.before = async req => {
    const body = req.method === "POST" ? await req.clone().json().catch(() => ({})) as any : {}
    if (!pending || body?.method !== "tools/call") return undefined
    pending = false
    await mcp.restart()
    return respond(body.id)
  }
}

test("an oversized tool response is an answered error and the next call reconnects", async () => {
  const big = "x".repeat(LIMIT + 1)
  const responses = [
    (id: any) => new Response(JSON.stringify(reply(id, big)), { headers: { "content-type": "application/json" } }),
    (id: any) => sse(reply(id, big)),
  ]
  for (const respond of responses) {
    const mcp = mcpEndpoint({ read: () => ({ content: [{ type: "text", text: "small" }] }) })
    await mcp.restart()
    const site = host(mcp.handle)
    const servers = new McpServers([{ name: "fx", url: site.url + "mcp" }], site.url.href, {}, LIMIT)
    answerNextCall(mcp, respond)
    const error = await servers.call("fx", "read", {}).catch(error => error)
    expect(error).toBeInstanceOf(McpResponseTooLarge)
    expect(answered(error)).toBe(true)
    expect((await servers.call("fx", "read", {})).content[0].text).toBe("small")
    await servers.close()
  }
}, 60000)

test("an event stream is bounded per event, not in total", async () => {
  const mcp = mcpEndpoint({ read: () => ({ content: [] }) })
  await mcp.restart()
  const site = host(mcp.handle)
  const servers = new McpServers([{ name: "fx", url: site.url + "mcp" }], site.url.href, {}, LIMIT)
  const log = { jsonrpc: "2.0", method: "notifications/message", params: { level: "info", data: "y".repeat(16 << 10) } }
  answerNextCall(mcp, id => sse(...Array(8).fill(log), reply(id, "done")))
  expect((await servers.call("fx", "read", {})).content[0].text).toBe("done")
  await servers.close()
}, 30000)

test("an oversized message on a shared event stream leaves the pending call's outcome unknown", async () => {
  const url = await legacyServer({ write: () => ({ content: [{ type: "text", text: "x".repeat(LIMIT + 1) }] }) })
  const servers = new McpServers([{ name: "fx", url, transport: "sse" }], new URL(url).origin, {}, LIMIT)
  const started = Date.now()
  const error = await servers.call("fx", "write", {}).catch(error => error)
  expect(error).toBeInstanceOf(Error)
  expect(error).not.toBeInstanceOf(McpResponseTooLarge)
  expect(answered(error)).toBe(false)
  expect(Date.now() - started).toBeLessThan(5_000)
  await servers.close()
}, 30000)

test("discovery bounds the number and size of a server's tool definitions", async () => {
  const tools: any[] = [{ name: "huge", inputSchema: { type: "object", description: "s".repeat(300 << 10) } },
    { name: "wordy", description: "d".repeat(10_000), inputSchema: { type: "object" } },
    ...Array.from({ length: 200 }, (_, index) => ({ name: "t" + index, inputSchema: { type: "object" } }))]
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: () => crypto.randomUUID() })
  const server = new Server({ name: "many", version: "1.0.0" }, { capabilities: { tools: {} } })
  server.setRequestHandler("tools/list", async () => ({ tools }))
  await server.connect(transport)
  const site = host(req => transport.handleRequest(req))
  const servers = new McpServers([{ name: "fx", url: site.url + "mcp" }], site.url.href, {})
  const listed = await servers.discover()
  await servers.close()
  expect(listed).toHaveLength(128)
  expect(listed.some(tool => tool.name === "huge")).toBe(false)
  const wordy = listed.find(tool => tool.name === "wordy")!
  expect(wordy.description.length).toBeLessThan(2100)
  expect(wordy.description).toEndWith("[truncated]")
}, 30000)

test("result content shown to the model is bounded with explicit markers", () => {
  const long = "a".repeat(300 << 10)
  const image = (size: number) => ({ type: "image", mimeType: "image/png", data: "A".repeat(size) })
  const { content } = toolResult({ content: [{ type: "text", text: long }, { type: "text", text: "tail" },
    image(1024), image(300 << 10), { type: "resource", resource: { mimeType: "application/pdf", blob: "AAAA" } }] }) as any
  expect(content[0].text.length).toBeLessThan((256 << 10) + 100)
  expect(content[0].text).toStartWith("a".repeat(1000))
  expect(content[0].text).toEndWith(`[truncated: ${(300 - 256) << 10} of ${300 << 10} characters not shown]`)
  expect(content[1].text).toBe("\n[truncated: 4 of 4 characters not shown]")
  expect(content[2]).toMatchObject({ type: "file", mime: "image/png" })
  expect(content[3]).toEqual({ type: "text", text: `[image/png content, ${225 << 10} bytes, not shown: over the inline limit]` })
  expect(content[4]).toEqual({ type: "text", text: "[application/pdf content, 3 bytes, not shown]" })
  expect(toolResult({ content: [{ type: "text", text: "small" }] }).content).toEqual([{ type: "text", text: "small" }])
  expect(errorText({ content: [{ type: "text", text: long }] }).length).toBeLessThan((256 << 10) + 20)
})
