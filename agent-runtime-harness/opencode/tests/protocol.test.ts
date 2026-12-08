import { afterEach, expect, test } from "bun:test"
import { prepare, type Rpc } from "../src/protocol"

const original = process.env.AGENTTEAMS_CONTROLLER_URL
afterEach(() => {
  if (original === undefined) delete process.env.AGENTTEAMS_CONTROLLER_URL
  else process.env.AGENTTEAMS_CONTROLLER_URL = original
})

test("a follow-up in a Task room continues from the Controller-selected execution", async () => {
  process.env.AGENTTEAMS_CONTROLLER_URL = "http://controller.test"
  const calls: any[] = []
  const rpc: Rpc = async (_method, payload) => {
    calls.push(payload)
    if (payload.operation === "sources") return [{ event_id: "$follow-up" }]
    if (payload.operation === "room_context") return { execution: "node-1",
      context: { outputDirectory: "/tasks/node-1/output", scratchDirectory: "/tasks/node-1/scratch" },
      fact: "This continuation is in the current Task room." }
    if (payload.operation === "schema") return { description: "Task", inputSchema: {} }
    return {}
  }
  const prepared = await prepare({ role: "worker", event: { event_id: "$follow-up", room_id: "!task:test",
    sender: "@lead:test" } }, rpc)
  expect(calls.find(call => call.operation === "room_context")).toEqual({ operation: "room_context", room: "!task:test" })
  expect(prepared.context.sourceRoom).toBe("!task:test")
  expect(prepared.context.execution).toBe("node-1")
  expect(prepared.context.sources).toEqual([{ event_id: "$follow-up" }])
})

test("a coordination notification uses its prepared phase instead of the room binding", async () => {
  process.env.AGENTTEAMS_CONTROLLER_URL = "http://controller.test"
  const calls: string[] = []
  const rpc: Rpc = async (_method, payload) => {
    calls.push(payload.operation)
    if (payload.operation === "prepare_event") return { execution: "node-1" }
    return {}
  }
  await prepare({ role: "worker", event: { event_id: "$assigned", room_id: "!task:test",
    meta: { teamharness_coordination: { kind: "task_assigned" } } } }, rpc)
  expect(calls).not.toContain("room_context")
})

test("room context is only read for a Matrix input with a Controller", async () => {
  const cases: Array<[string, string | undefined]> = [["recovery", "http://controller.test"], ["$follow-up", undefined]]
  for (const [eventID, controller] of cases) {
    if (controller) process.env.AGENTTEAMS_CONTROLLER_URL = controller
    else delete process.env.AGENTTEAMS_CONTROLLER_URL
    const calls: string[] = []
    await prepare({ role: "worker", event: { event_id: eventID, room_id: "!task:test" } }, async (_method, payload) => {
      calls.push(payload.operation)
      return payload.operation === "sources" ? [] : {}
    })
    expect(calls).not.toContain("room_context")
  }
})

test("a retryable preparation failure releases the admitted phase for retry", async () => {
  const calls: any[] = []
  const rpc: Rpc = async (_method, payload) => {
    calls.push(payload)
    if (payload.operation === "admit_event") return { active: true, pending_task_ids: [] }
    if (payload.operation === "prepare_event") return { ok: false, retryable: true }
    return {}
  }
  await expect(prepare({ role: "team_leader", event: { event_id: "$handoff",
    meta: { teamharness_coordination: { id: "a".repeat(32), kind: "handoff" } } } }, rpc)).rejects.toThrow()
  expect(calls.at(-1)).toEqual({ operation: "admit_event", eventId: "a".repeat(32), nativeEventId: "$handoff", action: "retry" })
})
