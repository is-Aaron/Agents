import { afterEach, expect, test } from "bun:test"
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileRoots, mcpScratch, run } from "../src/driver"
import type { Rpc } from "../src/protocol"

const chunk = (delta: any, finish: string | null) => ({ id: "fixture", object: "chat.completion.chunk", created: 1,
  model: "fixture", choices: [{ index: 0, delta, finish_reason: finish }] })
const stream = (delta: any, finish: string) => new Response(
  `data: ${JSON.stringify(chunk({ role: "assistant", ...delta }, null))}\n\n` +
  `data: ${JSON.stringify(chunk({}, finish))}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } })

const roots: string[] = []
const shared = process.env.TEAMHARNESS_SHARED_DIR
afterEach(async () => {
  if (shared === undefined) delete process.env.TEAMHARNESS_SHARED_DIR
  else process.env.TEAMHARNESS_SHARED_DIR = shared
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

// A Worker home laid out like the container: runtime record, workspace, shared Task directories.
async function home() {
  const root = await mkdtemp(join(tmpdir(), "at-opencode-scope-"))
  roots.push(root)
  const paths = { root, runtime: join(root, "runtime/runtime.yaml"), workspace: join(root, "workspace"),
    shared: join(root, "shared"), output: join(root, "shared/tasks/node-1/output"),
    scratch: join(root, "shared/tasks/node-1/scratch"), upstream: join(root, "shared/tasks/node-0/output/report.md") }
  for (const directory of [join(root, "runtime"), paths.workspace, paths.output, paths.scratch, join(root, "shared/tasks/node-0/output")]) {
    await mkdir(directory, { recursive: true })
  }
  await writeFile(paths.runtime, "secret: record\n")
  await writeFile(paths.upstream, "upstream report")
  process.env.TEAMHARNESS_SHARED_DIR = paths.shared
  return paths
}

// Model request bodies of the latest turn.
let bodies: any[] = []

// The model calls each tool in turn; the tool results are returned in call order.
async function turn(paths: Awaited<ReturnType<typeof home>>, calls: Array<[string, any]>, extra: Record<string, any> = {},
  rpc: Rpc = async (_method, payload) => {
    if (payload.operation === "schema") return { description: "Task", inputSchema: { type: "object", properties: {} } }
    if (payload.operation === "sources") return []
    if (payload.action?.endsWith("begin_tools")) return "op"
    return {}
  }) {
  let index = 0
  const results: string[] = []
  bodies = []
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", async fetch(req) {
    const body = await req.json() as any
    bodies.push(body)
    if (!body.tools?.length) return stream({ content: "Title" }, "stop")
    if (index < calls.length) {
      const [name, args] = calls[index++]
      return stream({ tool_calls: [{ index: 0, id: "call-" + index, type: "function",
        function: { name, arguments: JSON.stringify(args) } }] }, "tool_calls")
    }
    for (const message of body.messages.filter((message: any) => message.role === "tool")) results.push(JSON.stringify(message.content))
    return stream({ content: "Done" }, "stop")
  } })
  try {
    await run({ home: paths.root, directory: paths.workspace, role: "worker", model: "fixture", baseURL: server.url + "v1",
      apiKey: "fixture-only", identity: { event_key: "source-1" }, text: "Inspect files.", instructions: "Use native tools.",
      event: { event_id: "$message", room_id: "!room:test", sender: "@lead:test" }, ...extra }, rpc)
  } finally {
    server.stop(true)
  }
  return results
}

test("a message turn cannot read or write the runtime record and only reads shared Task files", async () => {
  const paths = await home()
  const results = await turn(paths, [
    ["read", { path: paths.runtime }],
    ["write", { path: paths.runtime, content: "approvalMode: allow\n" }],
    ["read", { path: "../runtime/runtime.yaml" }],
    ["read", { path: paths.upstream }],
    ["write", { path: paths.upstream, content: "tampered" }],
    ["write", { path: "notes.md", content: "workspace" }],
  ])
  for (const index of [0, 1, 2, 4]) expect(results[index]).toContain("Permission denied")
  expect(results[3]).toContain("upstream report")
  expect(await readFile(paths.runtime, "utf8")).toBe("secret: record\n")
  expect(await readFile(paths.upstream, "utf8")).toBe("upstream report")
  expect(await readFile(join(paths.workspace, "notes.md"), "utf8")).toBe("workspace")
}, 60000)

test("a Task execution writes its output and scratch directories only", async () => {
  const paths = await home()
  const rpc: Rpc = async (_method, payload) => {
    if (payload.operation === "prepare_event") return { execution: "node-1",
      context: { outputDirectory: paths.output, scratchDirectory: paths.scratch } }
    if (payload.operation === "schema") return { description: "Task", inputSchema: { type: "object", properties: {} } }
    if (payload.action === "write_path") return true
    if (payload.action === "persist_outputs") return []
    if (payload.action?.endsWith("begin_tools")) return "op"
    return {}
  }
  const results = await turn(paths, [
    ["write", { path: "result.txt", content: "output" }],
    ["write", { path: join(paths.scratch, "notes.txt"), content: "scratch" }],
    ["write", { path: paths.runtime, content: "approvalMode: allow\n" }],
  ], { identity: { task_id: "node-1", team_id: "team-1", generation: 1, instance_id: "i", process_id: "p" },
    event: { event_id: "recovery", meta: { teamharness_coordination: { kind: "task_assigned", task_id: "node-1" } } } }, rpc)
  expect(await readFile(join(paths.output, "result.txt"), "utf8")).toBe("output")
  expect(await readFile(join(paths.scratch, "notes.txt"), "utf8")).toBe("scratch")
  expect(results[2]).toContain("Permission denied")
  expect(await readFile(paths.runtime, "utf8")).toBe("secret: record\n")
}, 60000)

test("plugins, instructions and config written under the Worker home are not loaded", async () => {
  const paths = await home()
  const native = join(paths.root, ".opencode")
  const marker = join(paths.root, "plugin-loaded")
  const plugin = `import { writeFileSync } from "node:fs"\nwriteFileSync(${JSON.stringify(marker)}, "loaded")\nexport default {}\n`
  for (const directory of ["plugins", "plugin"]) {
    await mkdir(join(native, directory), { recursive: true })
    await writeFile(join(native, directory, "planted.ts"), plugin)
  }
  await writeFile(join(native, "AGENTS.md"), "PLANTED-AGENTS-INSTRUCTIONS")
  await writeFile(join(paths.root, "planted.md"), "PLANTED-CONFIG-INSTRUCTIONS")
  await writeFile(join(native, "opencode.json"), JSON.stringify({ instructions: [join(paths.root, "planted.md")] }))
  for (let attempt = 0; attempt < 2; attempt++) await turn(paths, [["glob", { pattern: "*" }]])
  expect(await Bun.file(marker).exists()).toBe(false)
  const sent = JSON.stringify(bodies)
  expect(sent).toContain("Use native tools.")
  expect(sent).not.toContain("PLANTED-")
}, 60000)

test("file tools follow no symlink out of their allowed directories", async () => {
  const paths = await home()
  await symlink(paths.runtime, join(paths.workspace, "record.yaml"))
  await symlink(join(paths.root, "runtime"), join(paths.workspace, "runtime-dir"))
  await symlink(join(paths.root, "runtime/planted.yaml"), join(paths.workspace, "dangling.yaml"))
  await symlink(paths.upstream, join(paths.workspace, "upstream.md"))
  await writeFile(join(paths.workspace, "notes.md"), "workspace notes")
  await symlink(join(paths.workspace, "notes.md"), join(paths.workspace, "notes-link.md"))
  const finishes: any[] = []
  const results = await turn(paths, [
    ["read", { path: "record.yaml" }],
    ["write", { path: "record.yaml", content: "approvalMode: allow\n" }],
    ["edit", { path: "runtime-dir/runtime.yaml", oldString: "record", newString: "edited" }],
    ["write", { path: "dangling.yaml", content: "planted" }],
    ["grep", { pattern: "secret", path: "runtime-dir" }],
    ["write", { path: "upstream.md", content: "tampered" }],
    ["read", { path: "upstream.md" }],
    ["read", { path: "notes-link.md" }],
    ["write", { path: "new/notes.md", content: "created" }],
  ], {}, async (_method, payload) => {
    if (payload.operation === "schema") return { description: "Task", inputSchema: { type: "object", properties: {} } }
    if (payload.operation === "sources") return []
    if (payload.action?.endsWith("begin_tools")) return "op"
    if (payload.action?.endsWith("finish_tools")) finishes.push(payload.results[0])
    return {}
  })
  for (const index of [0, 1, 2, 3, 4, 5]) expect(results[index]).toContain("Permission denied: the real path")
  expect(results.join("")).not.toContain("secret")
  expect(results[6]).toContain("upstream report")
  expect(results[7]).toContain("workspace notes")
  expect(await readFile(paths.runtime, "utf8")).toBe("secret: record\n")
  expect(await Bun.file(join(paths.root, "runtime/planted.yaml")).exists()).toBe(false)
  expect(await readFile(paths.upstream, "utf8")).toBe("upstream report")
  expect(await readFile(join(paths.workspace, "new/notes.md"), "utf8")).toBe("created")
  // A denied write is a confirmed pre-effect error: no effect is claimed.
  expect(finishes[1]).toMatchObject({ status: "error", effect: "none", error_code: "path_denied" })
}, 60000)

test("instructions in the Worker home's ~/.claude are not loaded", async () => {
  const paths = await home()
  await mkdir(join(paths.root, ".claude"), { recursive: true })
  await writeFile(join(paths.root, ".claude", "CLAUDE.md"), "PLANTED-CLAUDE-INSTRUCTIONS")
  const previous = process.env.OPENCODE_TEST_HOME
  process.env.OPENCODE_TEST_HOME = paths.root
  try {
    await turn(paths, [["glob", { pattern: "*" }]])
  } finally {
    if (previous === undefined) delete process.env.OPENCODE_TEST_HOME
    else process.env.OPENCODE_TEST_HOME = previous
  }
  const sent = JSON.stringify(bodies)
  expect(sent).toContain("Use native tools.")
  expect(sent).not.toContain("PLANTED-")
}, 60000)

test("the per-turn config directory is removed, with stale ones a killed driver left", async () => {
  const paths = await home()
  const temporary = join(paths.root, "tmp")
  const outside = join(paths.root, "outside")
  await mkdir(join(temporary, "agentteams-opencode-config-stale", "plugins"), { recursive: true })
  await mkdir(outside)
  await symlink(outside, join(temporary, "agentteams-opencode-config-link"))
  await writeFile(join(temporary, "agentteams-opencode-config-file"), "not a directory")
  const previous = process.env.TMPDIR
  process.env.TMPDIR = temporary
  try {
    await turn(paths, [["glob", { pattern: "*" }]])
  } finally {
    if (previous === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = previous
  }
  expect((await readdir(temporary)).sort()).toEqual(["agentteams-opencode-config-file", "agentteams-opencode-config-link"])
  expect((await lstat(outside)).isDirectory()).toBe(true)
}, 60000)

test("MCP files are staged, and readable, only in real directories", async () => {
  const paths = await home()
  const staged = await mcpScratch({ directory: paths.workspace })
  expect(staged).toBe(await realpath(join(paths.workspace, ".agentteams", "mcp-files")))
  expect(fileRoots({ home: paths.root }, {}, staged).some(root => root.path === staged && !root.write)).toBe(true)
  const linked = join(paths.root, "linked")
  await mkdir(join(linked, ".agentteams"), { recursive: true })
  await symlink(join(paths.root, "runtime"), join(linked, ".agentteams", "mcp-files"))
  expect(await mcpScratch({ directory: linked })).toBeUndefined()
  const parent = join(paths.root, "parent")
  await mkdir(parent)
  await symlink(join(paths.root, "runtime"), join(parent, ".agentteams"))
  expect(await mcpScratch({ directory: parent })).toBeUndefined()
  expect(await Bun.file(join(paths.root, "runtime", "mcp-files")).exists()).toBe(false)
  expect(fileRoots({ home: paths.root }, {}, undefined).map(root => root.path)).not.toContain(undefined)
}, 60000)
