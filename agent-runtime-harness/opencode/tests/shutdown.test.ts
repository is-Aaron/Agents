import { expect, test } from "bun:test"
import { chmod, mkdtemp, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"

const chunk = (delta: any, finish: string | null) => ({ id: "fixture", object: "chat.completion.chunk", created: 1,
  model: "fixture", choices: [{ index: 0, delta, finish_reason: finish }] })
const stream = (delta: any, finish: string) => new Response(
  `data: ${JSON.stringify(chunk({ role: "assistant", ...delta }, null))}\n\n` +
  `data: ${JSON.stringify(chunk({}, finish))}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })

// Stands in for the Python bridge RPC that the driver process spawns. A Task create meets new Human input.
const fakeRpc = `const { payload } = JSON.parse(await Bun.stdin.text())
const refreshed = { eventId: "$amend", roomId: "!room:test", userId: "@human:test", body: "Also add a chart." }
const value = payload.operation === "schema" ? { description: "Task", inputSchema: { type: "object", properties: {} } }
  : payload.operation === "sources" ? [{ eventId: "$message", roomId: "!room:test", userId: "@human:test" }]
  : payload.operation === "task" ? { result: { ok: true }, phaseComplete: false, refreshedInputs: [refreshed],
    requiresInputCheckpoint: true, fact: "No new Task was registered.", contextUpdate: { inputRefreshPending: true } }
  : payload.operation === "model_result" ? { ok: true } : {}
process.stdout.write(JSON.stringify({ value }))
`

// Runs the driver process until `ready`, then sends SIGTERM. `model` answers primary model requests by index.
async function shutdown(model: (index: number, ready: () => void) => Response | Promise<Response>,
  extra: (url: string) => Record<string, any> = () => ({})) {
  const home = await mkdtemp(join(tmpdir(), "at-opencode-shutdown-"))
  const temporary = join(home, "tmp")
  let ready!: () => void
  const reached = new Promise<void>(resolve => { ready = resolve })
  let primary = 0
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", idleTimeout: 0, async fetch(req) {
    if (new URL(req.url).pathname.startsWith("/mcp")) {
      ready()
      return new Promise<Response>(() => {})
    }
    const payload = await req.json() as any
    if (!payload.tools?.length) return stream({ content: "Title" }, "stop")
    return model(primary++, ready)
  } })
  try {
    await Bun.write(join(temporary, ".keep"), "")
    await writeFile(join(home, "rpc.ts"), fakeRpc)
    await writeFile(join(home, "python"), `#!/bin/sh\nexec "${process.execPath}" "${join(home, "rpc.ts")}"\n`)
    await chmod(join(home, "python"), 0o755)
    const child = Bun.spawn([process.execPath, join(import.meta.dir, "../src/driver.ts")], {
      stdin: new Blob([JSON.stringify({ home, directory: home, role: "team_leader", team: "team-1", model: "fixture",
        baseURL: server.url + "v1", apiKey: "fixture-only", identity: { event_key: "source-1" }, text: "Start the work.",
        instructions: "Use native tools.", event: { event_id: "$message", room_id: "!room:test", sender: "@human:test" },
        sources: [{ key: "source-1", snapshot: { input: { event_id: "$message" } } }], ...extra(server.url.href) })]),
      stdout: "pipe", stderr: "pipe", env: { ...process.env, TEAMHARNESS_PYTHON: join(home, "python"), TMPDIR: temporary },
    })
    await reached
    const signalled = Date.now()
    child.kill("SIGTERM")
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(),
      new Response(child.stderr).text(), child.exited])
    return { stdout, stderr, code, elapsed: Date.now() - signalled,
      configs: (await readdir(temporary)).filter(name => name.startsWith("agentteams-opencode-config-")) }
  } finally {
    server.stop(true)
    await rm(home, { recursive: true, force: true })
  }
}

const createCall = stream({ tool_calls: [{ index: 0, id: "create-1", type: "function",
  function: { name: "agentteams_task", arguments: JSON.stringify({ action: "create" }) } }] }, "tool_calls")

test("a SIGTERM during a turn exits as a failed turn with a single shutdown log line", async () => {
  const { stdout, stderr, code, configs } = await shutdown((index, ready) => {
    if (index === 0) return createCall
    ready()
    return new Promise<Response>(() => {})
  })
  expect(code).toBe(1)
  expect(stderr).toContain("OpenCode native turn interrupted by shutdown")
  expect(stderr).not.toContain("OpenCode native turn failed")
  const line = JSON.parse(stdout.trim().split("\n").at(-1)!)
  expect(line.failure).toMatchObject({ retryable: false })
  // Inputs the session confirmed before the shutdown are reported on the failure line.
  expect(line.refreshedInputs).toEqual([{ eventId: "$amend", roomId: "!room:test" }])
  expect(line.stats).toEqual({ modelCalls: 2, toolCalls: 1 })
  expect(configs).toEqual([])
}, 60000)

test("a SIGTERM during MCP discovery ends the turn promptly as a shutdown", async () => {
  const { stdout, stderr, code, elapsed, configs } = await shutdown(() => stream({ content: "should not run" }, "stop"),
    url => ({ role: "worker", mcpServers: [{ name: "slow", url: url + "mcp" }] }))
  expect(code).toBe(1)
  expect(elapsed).toBeLessThan(10_000)
  expect(stderr).toContain("OpenCode native turn interrupted by shutdown")
  expect(stderr).not.toContain("OpenCode native turn failed")
  expect(JSON.parse(stdout.trim().split("\n").at(-1)!)).toMatchObject({ failure: { type: "interrupted", retryable: false },
    stats: { modelCalls: 0, toolCalls: 0 } })
  expect(configs).toEqual([])
}, 60000)
