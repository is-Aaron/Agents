# OpenCode Harness candidate

The adapter lives in
[is-Aaron/agentteams-harness-opencode](https://github.com/is-Aaron/agentteams-harness-opencode),
an independently maintained fork. It supports Worker and Leader roles on
OpenCode 2.4.5. Manager, encrypted Matrix rooms, Code Mode and nested subagents
are not supported.

## Use

- Set `spec.runtime: opencode` and an explicit `spec.image`, or set
  `AGENTTEAMS_OPENCODE_WORKER_IMAGE` on the Controller (Helm:
  `worker.defaultImage.opencode.repository` and `.tag`). There is no default
  image until the candidate passes
  [Harness admission](../design/harness-integration-guide.md).
- Local build: `make build-opencode-worker OPENCODE_HARNESS_DIR=/path/to/checkout`.
- Rebuild images made from Harness `c47ce59` or earlier. This Controller wakes
  OpenCode with the internal `org.agentteams.coordination` event, which those
  images ignore, so a Leader would not start planning.

## Build and CI

- `publish-harnesses.yml` builds `runtime=opencode` from `OPENCODE_REF` only with
  `publish=false`. It pushes per-architecture staging images
  (`agentteams-harness-opencode:harness-<version>-<core-sha12>-<amd64|arm64>`),
  never a release tag. `runtime=all` excludes OpenCode. It needs the
  `REGISTRY_USERNAME` / `REGISTRY_PASSWORD` secrets for the configured registry.
- The `ci:harness-opencode` pull request label runs the Harness tests and image
  smoke against the Core change.
- Keep `OPENCODE_REF` on a Harness commit that implements the contracts below.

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

## Open admission gates

Local tests use a deterministic model fixture. Real-model runs (10 simple, 10
complex), Harness switching and return-switch, fault drills and Collector-visible
Trace acceptance are still required.
