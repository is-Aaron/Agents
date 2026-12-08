import { test, expect } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { run } from "../src/driver"
import { TurnControls } from "../src/control"
import type { Rpc } from "../src/protocol"

test("real OpenCode Leader plans the admitted main Task with only the public tool", async () => {
  const home = await mkdtemp(join(tmpdir(), "at-opencode-leader-"))
  let planned = false, modelRequests = 0
  const rpc: Rpc = async (_, payload) => {
    if (payload.operation === "admit_event") {
      expect(payload.nativeEventId).toBe("$handoff")
      return { active: true, pending_task_ids: ["main-1"] }
    }
    if (payload.operation === "prepare_event") return { planning: payload.event.pending_task_ids }
    if (payload.operation === "roster") return { workers: ["worker-1"] }
    if (payload.operation === "schema") return { description: "Plan your public Task", inputSchema: {
      type: "object", properties: { action: { type: "string" }, taskId: { type: "string" } },
      required: ["action", "taskId"], additionalProperties: false,
    } }
    if (payload.operation === "task") {
      expect(payload.context.role).toBe("leader")
      expect(payload.context.planning).toEqual(["main-1"])
      expect(payload.arguments).toEqual({ action: "plan", taskId: "main-1" })
      planned = true
      return { result: { ok: true }, phaseComplete: true, fact: "Plan saved" }
    }
    return {}
  }
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) {
    const body = await req.json() as any
    const primary = body.tools?.length > 0
    if (primary) modelRequests++
    if (primary) expect(body.tools.map((t: any) => t.function.name)).toEqual(["agentteams_task"])
    const delta = primary ? { tool_calls: [{ index: 0, id: "plan-1", type: "function", function: {
      name: "agentteams_task", arguments: JSON.stringify({ action: "plan", taskId: "main-1" }),
    } }] } : { content: "Done" }
    const data = { id: "fixture", object: "chat.completion.chunk", created: 1, model: "fixture", choices: [
      { index: 0, delta: { role: "assistant", ...delta }, finish_reason: null },
    ] }
    return new Response(`data: ${JSON.stringify(data)}\n\ndata: ${JSON.stringify({ ...data, choices: [
      { index: 0, delta: {}, finish_reason: primary ? "tool_calls" : "stop" },
    ] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
  } })
  try {
    const result = await run({ home, directory: home, role: "team_leader", team: "team-1", model: "fixture",
      baseURL: server.url + "v1", apiKey: "fixture-only", identity: { event_key: "source-1" },
      text: "Plan this request using registered Workers.", instructions: "You coordinate this Team.",
      event: { event_id: "$handoff", meta: { teamharness_coordination: { id: "phase-1", kind: "handoff" } } },
    }, rpc)
    expect(planned).toBe(true)
    expect(result.phaseComplete).toBe(true)
    // No model request after the phase is complete.
    expect(modelRequests).toBe(1)
  } finally {
    server.stop(true)
    await rm(home, { recursive: true, force: true })
  }
}, 60000)

// A Leader turn whose model calls create `creates` times; Core answers the first with new Human input.
async function refreshTurn(creates: number) {
  const home = await mkdtemp(join(tmpdir(), "at-opencode-leader-"))
  const seen: any[] = [], bodies: any[] = []
  const refreshed = { eventId: "$amend", roomId: "!room:test", userId: "@human:test", body: "Also add a chart." }
  const rpc: Rpc = async (_, payload) => {
    if (payload.operation === "sources") return [{ eventId: "$message", roomId: "!room:test", userId: "@human:test" }]
    if (payload.operation === "schema") return { description: "Operate on public Tasks", inputSchema: {
      type: "object", properties: { action: { type: "string" } }, required: ["action"] } }
    if (payload.operation === "task") {
      seen.push({ pending: payload.context.inputRefreshPending })
      if (seen.length === 1) return { result: { ok: true, outcome: "input_changed", noTaskRegistered: true },
        phaseComplete: false, refreshedInputs: [{ inputId: "input-2", ...refreshed }], requiresInputCheckpoint: true,
        fact: "[Task input refresh] No new Task was registered.",
        contextUpdate: { sources: [...payload.context.sources, { inputId: "input-2", eventId: "$amend" }], inputRefreshPending: true } }
      if (payload.context.inputRefreshPending) return { result: { ok: false, effect: "none", error: "checkpoint required" }, phaseComplete: false }
      return { result: { ok: true, task: { id: "task-1" } }, phaseComplete: false, fact: "Task task-1 created" }
    }
    if (payload.operation === "model_result") return { ok: true }
    return {}
  }
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) {
    const body = await req.json() as any
    const primary = body.tools?.length > 0
    if (primary) bodies.push(body)
    const delta = primary && bodies.length <= creates ? { tool_calls: [{ index: 0, id: "create-" + bodies.length, type: "function",
      function: { name: "agentteams_task", arguments: JSON.stringify({ action: "create" }) } }] } : { content: "Done" }
    const data = { id: "fixture", object: "chat.completion.chunk", created: 1, model: "fixture", choices: [
      { index: 0, delta: { role: "assistant", ...delta }, finish_reason: null },
    ] }
    return new Response(`data: ${JSON.stringify(data)}\n\ndata: ${JSON.stringify({ ...data, choices: [
      { index: 0, delta: {}, finish_reason: "tool_calls" in delta ? "tool_calls" : "stop" },
    ] })}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })
  } })
  try {
    const result = await run({ home, directory: home, role: "team_leader", team: "team-1", model: "fixture",
      baseURL: server.url + "v1", apiKey: "fixture-only", identity: { event_key: "source-1" },
      text: "Create a Task for this request.", instructions: "You coordinate this Team.",
      event: { event_id: "$message", room_id: "!room:test", sender: "@human:test" },
      sources: [{ key: "source-1", snapshot: { input: { event_id: "$message" } } }] }, rpc)
    return { result, seen, bodies }
  } finally {
    server.stop(true)
    await rm(home, { recursive: true, force: true })
  }
}

const userMessage = (body: any) => body.messages.some((message: any) => message.role === "user"
  && JSON.stringify(message.content).includes(JSON.stringify(JSON.stringify({ event_id: "$amend", sender: "@human:test",
    body: "Also add a chart." })).slice(1, -1)))

test("a create that meets new Human input adds it to the session before the next create", async () => {
  const { result, seen, bodies } = await refreshTurn(2)
  expect(seen).toEqual([{ pending: undefined }, { pending: undefined }])
  expect(JSON.stringify(bodies[1].messages)).toContain("[Task input refresh] No new Task was registered.")
  expect(userMessage(bodies[1])).toBe(true)
  expect(result.refreshedInputs).toEqual([{ eventId: "$amend", roomId: "!room:test" }])
  expect(result.stats).toEqual({ modelCalls: 3, toolCalls: 2 })
  expect(result.answer).toContain("Done")
}, 60000)

test("a refreshed input that fails to enter the session is retried; the checkpoint clears only once it is seen", async () => {
  const handle = TurnControls.prototype.handle
  let failed = false
  TurnControls.prototype.handle = function (request: any) {
    if (request?.event_id === "$amend" && !failed) {
      failed = true
      return Promise.reject(Error("prompt unavailable"))
    }
    return handle.call(this, request)
  }
  try {
    const { result, seen, bodies } = await refreshTurn(3)
    expect(failed).toBe(true)
    // Retried before the second model step, it is first seen at the third.
    expect(seen).toEqual([{ pending: undefined }, { pending: true }, { pending: undefined }])
    expect(userMessage(bodies[1])).toBe(false)
    expect(userMessage(bodies[2])).toBe(true)
    expect(result.refreshedInputs).toEqual([{ eventId: "$amend", roomId: "!room:test" }])
  } finally {
    TurnControls.prototype.handle = handle
  }
}, 60000)
