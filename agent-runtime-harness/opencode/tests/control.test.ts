import { expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { connect } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { run } from "../src/driver"
import { steerMessageID } from "../src/control"
import type { Rpc } from "../src/protocol"

function send(path: string, request: any): Promise<any> {
  return new Promise((resolve, reject) => {
    const socket = connect(path)
    let buffer = ""
    socket.setEncoding("utf8")
    socket.on("connect", () => socket.write(JSON.stringify(request) + "\n"))
    socket.on("data", chunk => {
      buffer += chunk
      if (buffer.includes("\n")) {
        socket.end()
        resolve(JSON.parse(buffer.slice(0, buffer.indexOf("\n"))))
      }
    })
    socket.on("error", reject)
  })
}

// Connects with a request the driver refuses, so no input reaches the session.
async function waitForSocket(path: string) {
  for (let attempt = 0; attempt < 200; attempt++) {
    try {
      return await send(path, { action: "steer", event_id: "probe", body: "x" })
    } catch {
      await Bun.sleep(25)
    }
  }
  throw Error("control socket did not open")
}

const chunk = (delta: any, finish: string | null) => ({ id: "fixture", object: "chat.completion.chunk", created: 1,
  model: "fixture", choices: [{ index: 0, delta, finish_reason: finish }] })
const stream = (delta: any, finish: string) => new Response(
  `data: ${JSON.stringify(chunk({ role: "assistant", ...delta }, null))}\n\n` +
  `data: ${JSON.stringify(chunk({}, finish))}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
const toolCall = (id: string, name: string, args: any) => stream({ tool_calls: [{ index: 0, id, type: "function",
  function: { name, arguments: JSON.stringify(args) } }] }, "tool_calls")

const schema = { description: "Operate on your public Task", inputSchema: {
  type: "object", properties: { action: { type: "string" } }, required: ["action"], additionalProperties: false } }
const baseRpc = (extra?: (payload: any) => any): Rpc => async (_method, payload) => {
  if (payload.operation === "schema") return schema
  if (payload.operation === "sources") return []
  return extra?.(payload) ?? {}
}

async function withTurn(fetch: (body: any) => Promise<Response> | Response, body: (env: { home: string;
  controlSocket: string; url: string }) => Promise<void>) {
  const home = await mkdtemp(join(tmpdir(), "at-opencode-control-"))
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, async fetch(req) {
    const payload = await req.json() as any
    if (!payload.tools?.length) return stream({ content: "Title" }, "stop")
    return fetch(payload)
  } })
  try {
    await body({ home, controlSocket: join(home, "control.sock"), url: server.url + "v1" })
  } finally {
    server.stop(true)
    await rm(home, { recursive: true, force: true })
  }
}

const turn = (env: { home: string; controlSocket: string; url: string }, rpc: Rpc, extra: Record<string, any> = {}) =>
  run({ home: env.home, directory: env.home, role: "worker", model: "fixture", baseURL: env.url, apiKey: "fixture-only",
    identity: { event_key: "source-1" }, text: "Start the work.", instructions: "Use native tools.",
    controlSocket: env.controlSocket, event: { event_id: "$message", room_id: "!room:test", sender: "@lead:test" },
    sources: [{ key: "source-1", snapshot: { input: { event_id: "$message" } } }], ...extra }, rpc)

test("a supplement is confirmed before the next model request and committed from its User row", async () => {
  const commits: any[] = [], requests: any[] = []
  let release!: () => void, requested!: () => void
  const steered = new Promise<void>(resolve => { release = resolve })
  const modelRequested = new Promise<void>(resolve => { requested = resolve })
  let controlSocket = ""
  const request = { action: "steer", event_id: "$steer", sender: "@lead:test", body: "Also include the appendix.",
    source_key: "supplement-1", snapshot: { input: { event_id: "$steer" } } }
  let stateAtSecondRequest: any
  await withTurn(async body => {
    requests.push(body)
    if (requests.length === 1) {
      requested()
      await steered
      return toolCall("native-glob", "glob", { pattern: "*.none" })
    }
    stateAtSecondRequest = await send(controlSocket, request)
    return stream({ content: "Done with the supplement" }, "stop")
  }, async env => {
    controlSocket = env.controlSocket
    const result = turn(env, baseRpc(payload => {
      if (payload.action === "matrix.native.commit") commits.push(payload)
    }))
    expect(await waitForSocket(env.controlSocket)).toEqual({ error: "InvalidSteer" })
    await modelRequested
    expect(await send(env.controlSocket, request)).toEqual({ state: "queued" })
    release()
    const done = await result
    expect(stateAtSecondRequest).toEqual({ state: "delivered" })
    expect(done.stopped).toBe(false)
    expect(done.steers).toEqual({ "$steer": "delivered" })
    const messages = JSON.stringify(requests[1].messages)
    expect(messages).toContain(JSON.stringify(JSON.stringify({ event_id: "$steer", sender: "@lead:test",
      body: "Also include the appendix." })).slice(1, -1))
    expect(messages.split("Also include the appendix.").length).toBe(2)
    const supplement = commits.find(commit => commit.event_key === "supplement-1")
    expect(supplement.native_ref).toBe(done.session_id + ":" + steerMessageID(done.session_id, "$steer"))
  })
}, 60000)

test("a stop while waiting on the model ends the turn as stopped", async () => {
  let requested!: () => void
  const modelRequested = new Promise<void>(resolve => { requested = resolve })
  await withTurn(() => { requested(); return new Promise<Response>(() => {}) }, async env => {
    const result = turn(env, baseRpc())
    await modelRequested
    expect(await send(env.controlSocket, { action: "stop" })).toEqual({ state: "stopping" })
    const done = await result
    expect(done.stopped).toBe(true)
    expect(done.steers).toEqual({})
  })
}, 60000)

test("a stop during startup ends the turn before its input or any model request", async () => {
  let models = 0
  await withTurn(() => { models++; return stream({ content: "should not run" }, "stop") }, async env => {
    let release!: () => void
    const preparing = new Promise<void>(resolve => { release = resolve })
    const actions: string[] = []
    const result = turn(env, async (_method, payload) => {
      actions.push(payload.action || payload.operation)
      if (payload.operation === "sources") return []
      if (payload.operation === "schema") return preparing.then(() => schema)
      return {}
    })
    expect(await waitForSocket(env.controlSocket)).toEqual({ error: "InvalidSteer" })
    expect(await send(env.controlSocket, { action: "steer", event_id: "$early", body: "x" })).toEqual({ state: null })
    expect(await send(env.controlSocket, { action: "stop" })).toEqual({ state: "stopping" })
    release()
    expect(await result).toMatchObject({ stopped: true, phaseComplete: false, answer: "", steers: {} })
    expect(models).toBe(0)
    expect(actions).not.toContain("matrix.native.commit")
    expect(actions.some(action => action?.endsWith("begin_tools"))).toBe(false)
  })
}, 60000)

test("a stop during MCP discovery ends the turn promptly before any model request", async () => {
  let models = 0, discovering!: () => void
  const discovery = new Promise<void>(resolve => { discovering = resolve })
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, async fetch(req) {
    if (new URL(req.url).pathname.startsWith("/mcp")) {
      discovering()
      return new Promise<Response>(() => {})
    }
    models++
    return stream({ content: "should not run" }, "stop")
  } })
  const home = await mkdtemp(join(tmpdir(), "at-opencode-control-"))
  try {
    const env = { home, controlSocket: join(home, "control.sock"), url: server.url + "v1" }
    const result = turn(env, baseRpc(), { mcpServers: [{ name: "slow", url: server.url + "mcp" }] })
    await discovery
    const stopped = Date.now()
    expect(await send(env.controlSocket, { action: "stop" })).toEqual({ state: "stopping" })
    expect(await result).toMatchObject({ stopped: true, phaseComplete: false, answer: "" })
    expect(Date.now() - stopped).toBeLessThan(10_000)
    expect(models).toBe(0)
  } finally {
    server.stop(true)
    await rm(home, { recursive: true, force: true })
  }
}, 60000)

test("a stop during a running shell is reported as stopped and records the shell as interrupted", async () => {
  let started!: () => void
  const shellStarted = new Promise<void>(resolve => { started = resolve })
  let primary = 0
  await withTurn(async () => {
    if (primary++ === 0) {
      setTimeout(started, 500)
      return toolCall("native-shell", "shell", { command: "sleep 30", timeout: 60 })
    }
    return stream({ content: "should not run" }, "stop")
  }, async env => {
    const finishes: any[] = []
    const result = turn(env, baseRpc(payload => { if (payload.action?.endsWith("finish_tools")) finishes.push(payload) }),
      { allowShell: true })
    await waitForSocket(env.controlSocket)
    await shellStarted
    await Bun.sleep(1500)
    expect(await send(env.controlSocket, { action: "stop" })).toEqual({ state: "stopping" })
    const done = await result
    expect(done.stopped).toBe(true)
    expect(primary).toBe(1)
    // The removed shell is a known, possibly partial outcome: no verification fence.
    expect(finishes.map(finish => finish.results[0])).toMatchObject([{ id: "native-shell", status: "error" }])
    expect(finishes[0].results[0].effect).toBeUndefined()
  })
}, 60000)

test("a stop during a foreground shell records the stopped shell as interrupted", async () => {
  let started!: () => void
  const shellStarted = new Promise<void>(resolve => { started = resolve })
  let primary = 0
  await withTurn(async () => {
    if (primary++ === 0) {
      setTimeout(started, 500)
      return toolCall("native-shell", "shell", { command: "sleep 30" })
    }
    return stream({ content: "should not run" }, "stop")
  }, async env => {
    const finishes: any[] = []
    const result = turn(env, baseRpc(payload => { if (payload.action?.endsWith("finish_tools")) finishes.push(payload) }),
      { allowShell: true })
    await waitForSocket(env.controlSocket)
    await shellStarted
    await Bun.sleep(1500)
    expect(await send(env.controlSocket, { action: "stop" })).toEqual({ state: "stopping" })
    expect((await result).stopped).toBe(true)
    expect(finishes.map(finish => finish.results[0])).toMatchObject([{ id: "native-shell", status: "error",
      content: { command: "sleep 30", background: "false" } }])
  })
}, 60000)

test("shutdown records the running shell and starts no further model request or tool", async () => {
  let started!: () => void
  const shellStarted = new Promise<void>(resolve => { started = resolve })
  let primary = 0
  await withTurn(async () => {
    if (primary++ === 0) {
      setTimeout(started, 500)
      return toolCall("native-shell", "shell", { command: "sleep 30", background: true })
    }
    return toolCall("native-shell-2", "shell", { command: "ps" })
  }, async env => {
    const finishes: any[] = []
    const result = turn(env, baseRpc(payload => { if (payload.action?.endsWith("finish_tools")) finishes.push(payload) }),
      { allowShell: true, controlSocket: "" }).catch(error => error)
    await shellStarted
    await Bun.sleep(1500)
    process.emit("SIGTERM")
    await result
    expect(primary).toBe(1)
    expect(finishes.map(finish => finish.results[0].id)).toEqual(["native-shell"])
  })
}, 60000)

test("an inactive coordination phase ends without a native session", async () => {
  const rpc: Rpc = async (_method, payload) => {
    if (payload.operation === "admit_event") return { active: false, settled: true }
    throw Error("no further preparation")
  }
  const result = await run({ home: "/nonexistent", directory: "/nonexistent", role: "team_leader", model: "fixture",
    baseURL: "http://127.0.0.1:9/v1", apiKey: "fixture-only", identity: { event_key: "source-1" }, text: "",
    instructions: "", event: { event_id: "$handoff", meta: { teamharness_coordination: { id: "a".repeat(32), kind: "handoff" } } },
  }, rpc)
  expect(result).toEqual({ answer: "", session_id: "", phaseComplete: false, inactive: true,
    stats: { modelCalls: 0, toolCalls: 0 } })
})

test("a stop during Task tool admission prevents the Task operation", async () => {
  const operations: string[] = []
  let inTool = false
  let admitting!: () => void
  const admitted = new Promise<void>(resolve => { admitting = resolve })
  let primary = 0
  await withTurn(async () => {
    if (primary++ === 0) {
      inTool = true
      return toolCall("native-task", "agentteams_task", { action: "submit" })
    }
    return stream({ content: "should not run" }, "stop")
  }, async env => {
    const result = turn(env, baseRpc(payload => {
      if (payload.operation) operations.push(payload.operation)
      if (payload.action === "matrix.message.current" && inTool) {
        admitting()
        return Bun.sleep(800).then(() => ({}))
      }
    }))
    await waitForSocket(env.controlSocket)
    await admitted
    expect(await send(env.controlSocket, { action: "stop" })).toEqual({ state: "stopping" })
    const done = await result
    expect(done.stopped).toBe(true)
    expect(operations).not.toContain("task")
  })
}, 60000)

test("a stop during an accepted submit keeps the completed phase", async () => {
  let release!: () => void
  const submitting = new Promise<void>(resolve => { release = resolve })
  let primary = 0
  await withTurn(async () => primary++ === 0
    ? toolCall("native-task", "agentteams_task", { action: "submit" })
    : stream({ content: "should not run" }, "stop"), async env => {
    const result = turn(env, baseRpc(payload => {
      if (payload.operation === "task") {
        release()
        return Bun.sleep(800).then(() => ({ phaseComplete: true, displayText: "Submitted" }))
      }
    }))
    await waitForSocket(env.controlSocket)
    await submitting
    expect(await send(env.controlSocket, { action: "stop" })).toEqual({ state: "stopping" })
    const done = await result
    expect(done).toMatchObject({ phaseComplete: true, stopped: false, displayText: "Submitted" })
  })
}, 60000)

test("turns with the same text in one native database get distinct input IDs", async () => {
  await withTurn(() => stream({ content: "Done" }, "stop"), async env => {
    const rpc = baseRpc()
    for (let attempt = 0; attempt < 2; attempt++) {
      expect((await turn({ ...env, controlSocket: "" }, rpc, { sources: [], identity: {} })).answer).toContain("Done")
    }
  })
}, 60000)
