import { expect, test } from "bun:test"
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { NativeTurnError, nativeRpc, run } from "../src/driver"

test("native provider failure must not become a successful empty reply", async () => {
  const home = await mkdtemp(join(tmpdir(), "at-opencode-auth-"))
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch() {
    return Response.json({ error: { message: "Invalid fixture key", type: "invalid_request_error", code: "invalid_api_key" } }, { status: 401 })
  } })
  try {
    const error = await run({ home, directory: home, role: "worker", model: "fixture", baseURL: server.url + "v1",
      apiKey: "fixture-only", identity: {}, text: "Write a file", instructions: "Use native tools" },
    async (_, payload) => payload.operation === "schema" ? { description: "Task", inputSchema: { type: "object", properties: {} } } : {})
      .catch(error => error)
    expect(error).toBeInstanceOf(NativeTurnError)
    expect(error.message).toBe("Native turn failed: provider.auth")
    expect(error.failure).toMatchObject({ status: 401, retryable: false })
  } finally {
    server.stop(true)
    await rm(home, { recursive: true, force: true })
  }
}, 60000)

test("a failed turn carries its counts for the failure line", async () => {
  const home = await mkdtemp(join(tmpdir(), "at-opencode-auth-"))
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch() {
    return Response.json({ error: { message: "Invalid fixture key", type: "invalid_request_error" } }, { status: 401 })
  } })
  try {
    const error = await run({ home, directory: home, role: "worker", model: "fixture", baseURL: server.url + "v1",
      apiKey: "fixture-only", identity: {}, text: "Write a file", instructions: "Use native tools" },
    async (_, payload) => payload.operation === "schema" ? { description: "Task", inputSchema: { type: "object", properties: {} } } : {})
      .catch(error => error)
    expect(error.stats).toEqual({ modelCalls: 1, toolCalls: 0 })
  } finally {
    server.stop(true)
    await rm(home, { recursive: true, force: true })
  }
}, 60000)

test("Core's model-facing message in a bridge RPC error reaches the model with the error type", async () => {
  const home = await mkdtemp(join(tmpdir(), "at-opencode-rpc-"))
  await writeFile(join(home, "rpc.ts"), `const { payload } = JSON.parse(await Bun.stdin.text())
if (payload.operation === "task") {
  process.stdout.write(JSON.stringify({ error: "NativeTaskValidationError", message: "taskId is required for get" }))
  process.exit(1)
}
const value = payload.operation === "schema" ? { description: "Task", inputSchema: { type: "object", properties: {} } }
  : payload.operation === "sources" ? [] : {}
process.stdout.write(JSON.stringify({ value }))
`)
  await writeFile(join(home, "python"), `#!/bin/sh\nexec "${process.execPath}" "${join(home, "rpc.ts")}"\n`)
  await chmod(join(home, "python"), 0o755)
  const bodies: any[] = []
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) {
    const body = await req.json() as any
    if (body.tools?.length) bodies.push(body)
    const delta = bodies.length === 1 ? { tool_calls: [{ index: 0, id: "task-1", type: "function",
      function: { name: "agentteams_task", arguments: JSON.stringify({ action: "get" }) } }] } : { content: "Done" }
    const data = { id: "fixture", object: "chat.completion.chunk", created: 1, model: "fixture",
      choices: [{ index: 0, delta: { role: "assistant", ...delta }, finish_reason: null }] }
    return new Response(`data: ${JSON.stringify(data)}\n\ndata: ${JSON.stringify({ ...data, choices: [
      { index: 0, delta: {}, finish_reason: "tool_calls" in delta ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`,
    { headers: { "content-type": "text/event-stream" } })
  } })
  const previous = process.env.TEAMHARNESS_PYTHON
  process.env.TEAMHARNESS_PYTHON = join(home, "python")
  try {
    const result = await run({ home, directory: home, role: "worker", model: "fixture", baseURL: server.url + "v1",
      apiKey: "fixture-only", identity: {}, text: "Inspect the Task", instructions: "Use native tools" }, nativeRpc)
    expect(JSON.stringify(bodies[1].messages)).toContain("NativeTaskValidationError: taskId is required for get")
    expect(result.stats).toEqual({ modelCalls: 2, toolCalls: 1 })
  } finally {
    if (previous === undefined) delete process.env.TEAMHARNESS_PYTHON
    else process.env.TEAMHARNESS_PYTHON = previous
    server.stop(true)
    await rm(home, { recursive: true, force: true })
  }
}, 60000)
