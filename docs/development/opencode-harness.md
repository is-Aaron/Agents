# OpenCode Harness candidate

The adapter lives in
[`agent-runtime-harness/opencode/`](../../agent-runtime-harness/opencode/README.md)
and is versioned with Core. It supports Worker and Leader roles on
OpenCode 2.4.5. Manager, encrypted Matrix rooms, Code Mode and nested subagents
are not supported.

## Use

- Set `spec.runtime: opencode` and an explicit `spec.image`, or set
  `AGENTTEAMS_OPENCODE_WORKER_IMAGE` on the Controller (Helm:
  `worker.defaultImage.opencode.repository` and `.tag`). There is no default
  image until the candidate passes
  [Harness admission](../design/harness-integration-guide.md).
- Local build: `make build-opencode-worker`.
- Authorization is enforced by the platform on the member's identity, not by
  confining the agent. See [Permissions](../../agent-runtime-harness/opencode/README.md#permissions).
- Rebuild images made from the upstream Harness (`c47ce59` or earlier). This
  Controller wakes OpenCode with the internal `org.agentteams.coordination`
  event, which those images ignore, so a Leader would not start planning.

## Build and CI

- `opencode-harness.yml` runs the Harness tests on changes to the Harness or
  the Core files it uses; a manual run also builds and smoke-tests both
  architectures without a registry.
- `publish-harnesses.yml` builds `runtime=opencode` only with `publish=false`.
  It pushes per-architecture staging images
  (`agentteams-harness-opencode:harness-<version>-<core-sha12>-<amd64|arm64>`),
  never a release tag. `runtime=all` excludes OpenCode. It needs the
  `REGISTRY_USERNAME` / `REGISTRY_PASSWORD` secrets for the configured registry.
- The `ci:harness-opencode` pull request label also runs the Harness tests and
  image smoke in `test-integration.yml`.

## Core contracts used

- Member runtime record, public Task schema and recovery journal. Core owns
  authorization, execution generations, files and delivery. Native sessions are
  caches and are not converted when switching Harnesses.
- Run controls (`group_matrix.GroupRun`) in team chat and Task rooms. A stopped
  Task is reported as `BLOCKED` through `matrix.group.task_stop`.
- Task supplements and amend notices (`runtime_control.task_supplement`,
  `admit_native_supplement`, `retire_native_supplement`), and `room_context`
  continuation.
- `task_coordination.include_task_rooms` / `requires_room_history`,
  `Recovery.release_failed_turn` and retired-run notices.
- Autonomous checks (`harness-health --autonomous-check`).
- Assigned MCP servers: `runtime_control.mcp_approval`, pre-effect error codes
  in tool receipts, and `mcp_local_files.compact_result` to stage large files
  (Task scratch, or the workspace outside Tasks).
- Human input refresh on Task `create` (`requiresInputCheckpoint`,
  `refreshedInputs`).

## Open admission gates

Local tests use a deterministic model fixture. Real-model runs (10 simple, 10
complex), Harness switching and return-switch, fault drills and Collector-visible
Trace acceptance are still required.
