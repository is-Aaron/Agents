# OpenCode Harness

OpenCode 2.4.5 native Harness for AgentTeams **Worker and Leader** roles.
This is an experimental implementation, pending full Harness admission.

It is a modified copy of
[agentteams-group/agentteams-harness-opencode](https://github.com/agentteams-group/agentteams-harness-opencode),
maintained inside this Core repository and versioned with it. Commands below
run from the Core root unless noted.

You run one image for either role. Controller-projected `runtime.yaml` selects
the identity, role, model, Matrix transport and credentials. The adapter registers
the public `task/v1` schema as `agentteams_task` in OpenCode, uses native file and
shell executors, and records their execution through Core's recovery journal.
The Controller retains Task authority, candidate review and final delivery.

## Candidate dependencies

- OpenCode SDK and plugin: **2.4.5**, pinned in `bun.lock`.
- Bun: **1.3.3**, exercised by the native integration tests.
- Python: **3.11 or newer**.
- AgentTeams Core: the surrounding checkout, which supplies `shared/lib` and
  `plugins/teamharness`.
- The matching Controller image supplies `agt` and role assets; Core's pinned
  DeepSeek submodule supplies the existing Matrix transport helpers unchanged.

## Build and select

```sh
git submodule update --init deepseek-harness
make build-opencode-worker LOCAL_OPENCODE_WORKER=agentteams/agentteams-harness-opencode:dev
```

Select `spec.runtime: opencode` with the image you built in `spec.image`, for a
Worker or a Team Leader, or set `AGENTTEAMS_OPENCODE_WORKER_IMAGE` on the
Controller. There is no default published release image.

Your normal Controller-issued environment supplies storage, Matrix, gateway and
role credentials. The launcher explicitly exports `AGENTTEAMS_PLUGIN_DIR`, uses
the shared runtime supervisor to initialize `AGENTTEAMS_PROCESS_ID`, and reports
ready only after SDK startup plus Matrix and Task discovery.

A turn has no implicit time limit; `AGENTTEAMS_TURN_TIMEOUT_S` sets an explicit
deadline.

## Execution and recovery

- Persist accepted Matrix input in Core before advancing sync. Confirm native
  input admission only from the persisted User row.
- Discover assigned Tasks on every startup, without a new Matrix wake.
- Use the role-specific public Task schema, Core's model-facing context and
  result projections, and verified coordination receipts.
- Serialize native side effects across admission, execution and receipts. A
  tool error the SDK returned is recorded as a terminal error; an aborted or
  unreported result fences the operation for verification.
- Keep a backgrounded shell call open until its terminal result. A stop or
  shutdown that confirms the shell ended records a terminal error, so a
  restarted Task resumes instead of reporting `BLOCKED`, and its next turn is
  told which command was interrupted (quoted as data, not as an instruction).
  Shutdown starts no new model request or tool call.
- Validate write/edit targets with Core's path validator before execution.
- Persist output/scratch bytes before confirming a mutating Task tool result.
- Start each turn in a fresh OpenCode session from public state and authorized
  room history. The local SDK database is a private cache.
- Stop inference once a Task phase is complete; reply with Core's `displayText`
  when present.
- Deliver saved replies with Core's shared transaction and device validation.
- Release a failed Task turn once per process, only for a retryable model
  failure (transport error, HTTP 429 or 5xx).
- Report an unknown native effect as `BLOCKED` once instead of replaying it.
- Keep joined Task rooms addressable after a runtime refresh; verified Task
  notifications pass room-history gaps.
- Run a Task only after its room is joined; Core joins each assignee.
- Refreshed Human input returned by a `create` joins the running session; its
  queued Matrix copy is then skipped (best effort, via
  `runtime/opencode-handled-inputs.json`).
- An error in one Task or room does not block the others.

## Run controls

- Human message turns and Task turns advertise Core's group run; coordination
  notices do not. A steer enters the running session through OpenCode's
  `delivery: "steer"` inbox and is accepted only after the session persists its
  User row. Undelivered steers are cancelled.
- The driver accepts controls before the turn starts: an early stop ends the turn
  without a model request.
- A stop interrupts the session and is forced 30 s after it is claimed. A stopped
  Task is reported as `BLOCKED` before the stop is acknowledged; the pending
  report is recorded in `runtime/opencode-task-stops.json` first, so a restarted
  bridge finishes it instead of rerunning the Task. A phase result Core already
  accepted is kept even if a stop arrives during it.
- A supplement or amend notice from the Leader or team admin, addressed to you
  in the Task room, is steered into the running Task turn. If the session did
  not persist it before the turn ended, it runs later as a follow-up with the
  Task-room context.
- `harness-health --autonomous-check` runs Core's read-only check with your model
  binding. Native turns hold the shared activity lock.

## MCP

- Assigned `mcpServers` (`http` or `sse`) connect when a turn starts; connecting
  and listing share a 30 s deadline per server, and an unreachable server adds
  no tools. Coordination phases do not use MCP.
- Tools are named `<prefix>_<tool>`. The prefix is the server name, or
  `m<hash>` when the name is not `[A-Za-z0-9-]{1,32}`; policy still uses the real
  name. Other characters become `_`; a name over 64 characters or a collision is
  skipped. Entries named `agentteams`, duplicates, and non-HTTP(S) or
  credential-bearing URLs are skipped.
- The gateway key is sent only as a transport header to the gateway's origin.
- Each call reads the current record (re-synced every 30 s during a turn). A
  server's `approvals` overrides `approvalMode`. Unset or `allow` runs the call;
  `ask` is denied because no interactive approver exists. A changed URL or
  identity, a record that fails validation, or no successful sync for 60 s also
  denies the call.
- Calls use the native-tool receipt guard and are never replayed. A tool is
  read-only only if it declares `readOnlyHint: true`. A JSON-RPC or HTTP error
  answer is terminal. A denied call, an unreachable server or an expired
  session (HTTP 404) records no effect. A lost response or a timeout
  (`AGENTTEAMS_MCP_TIMEOUT_S`, default 300 s) leaves a write for verification.
- Large inline files are staged with Core's `mcp_local_files` before the model
  and the receipt see them: to Task scratch in a Task execution, to
  `.agentteams/mcp-files` (pruned after 24 h) in a message turn. Non-image
  binaries reach the model as a one-line note.
- Limits: 128 MiB per response (per event on a stream), 128 tools and 256 KiB of
  definitions per server, 256 KiB of inline text and of images per result. An
  oversized reply to a call is a terminal error; one on a shared stream is a lost
  response.
- OpenCode's built-in MCP is not used: it hides `readOnlyHint` from plugins and
  reports transport failures as tool errors.

## Permissions

- Authorization is the platform's job: the Controller, Matrix and the gateway
  check each request against the member's identity. Security does not rely on
  confining the agent, which can use anything the member's credentials allow.
- `approvalMode: ask`, agent-wide or for an MCP server, turns off shell and MCP
  calls: no interactive approver exists.

## Tests

Run from this directory:

```sh
bun install --frozen-lockfile --registry https://registry.npmjs.org
bun run typecheck
bun run test
python3 -m pip install .
PYTHONPATH=python:../../shared/lib:../../deepseek-harness/scripts python3 -m unittest discover -s tests -p 'test_*.py'
```

CI runs these in `.github/workflows/opencode-harness.yml`.

The native tests run the real OpenCode SDK against a deterministic local model
endpoint: User persistence, tools, file writes and scope, shell waits, Leader
planning, steer, stop, MCP and typed failures. Python tests cover role
projection, file snapshots, run controls, supplements, stop reports, MCP policy
and recovery. They do not establish live model quality, deployment or full
admission.

## Admission status

See [the acceptance ledger](docs/acceptance.md). The required real-model simple
10/10 and complex 10/10 runs, cross-Harness switching and return-switch, process
and interruption drills remain open. Real Qwen3.6 Plus native business tasks
passed the public CSV (23 checks) and settlement (90 checks) oracles. Actual
model/tool spans, token usage and disabled content capture have been read back
from Collector/Langfuse and the Dashboard. These individual runs do not replace
the full admission matrix.

One full Human → Manager → OpenCode Leader/two Workers → original Human room
request passed final file/hash verification and all 23 independent CSV checks,
with no operator intervention. It took 880.125 seconds and failed the 300-second
performance target. Two earlier failed attempts are retained in the ledger.

Manager, Matrix E2EE, Code Mode, nested subagents and native patch are not
enabled. Interactive Matrix approvals and standalone chat file delivery are not
implemented; Task file delivery uses Core's public Task API. Do not advertise
the candidate as production-certified or add it to a release's default image
matrix until these admission gates pass.

## License

Apache-2.0. OpenCode and its packages retain their upstream MIT license.
