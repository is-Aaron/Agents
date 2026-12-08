"""Matrix/Task orchestration using Core's durable ledger and native OpenCode."""
import json
import os
from pathlib import Path
import shutil
import signal
import stat
import subprocess
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import yaml

from matrix_channel import MatrixClient
from matrix_bridge import managed_matrix_event, managed_rooms, runtime_matrix_context, runtime_agent_user_ids, materialize_attachment
from runtime_control import (admit_native_supplement, approval_mode, mcp_approval, retire_native_supplement,
                             retired_run_delivered, retired_task_runs, task_run_id, task_supplement)
from task_coordination import include_task_rooms, requires_room_history
from task_recovery import Recovery, RecoveryConflict, RecoveryUnavailable
from worker_matrix_state import WorkerMatrix, matrix_event_key
from worker_matrix_raw import RawWorkerSync, publish_raw_saved, raw_room_history
from worker_handoff import recovery_scanned
from runtime_observability import event as log

from .config import INVALID_RECORD, RECORD_SYNC_S, SYNCED_RECORD, load
from .controls import ControlRejected, RunControls, native_control
from .prompts import prepare as prepare_prompts

try:
    from autonomous_checks import tracks_native_activity
except ModuleNotFoundError:
    def tracks_native_activity(target):
        return target

CONTROL_INTERVAL_S = 0.5
SUPPLEMENT_INTERVAL_S = 1
STOP_RETRY_S = 30
STOP_GRACE_S = 30
# SIGTERM to SIGKILL for the driver: time to record an interrupted tool, within Docker's default 10 s stop.
REAP_GRACE_S = 8
# Public Task states once this execution submitted; BLOCKED shows as submitted or blocked.
SETTLED = {"submitted", "blocked", "completed"}
RECORD_SYNC_TIMEOUT_S = 10
# In-turn check interval: a sync is due RECORD_SYNC_S after the last success, so a failed one is retried this soon.
RECORD_SYNC_RETRY_S = 5
# Refreshed inputs whose Matrix copy never arrives are forgotten after this.
HANDLED_TTL_S = 24 * 3600
# Message-turn MCP files the driver stages in the workspace; pruned between turns.
MCP_FILES = Path(".agentteams/mcp-files")
MCP_FILE_TTL_S = 24 * 3600
MCP_PRUNE_INTERVAL_S = 3600
# Per-connection socket timeout: a slow client cannot hold health threads open.
HEALTH_TIMEOUT_S = 5
RETRYABLE = (ValueError, OSError, RuntimeError, KeyError, TypeError, subprocess.SubprocessError, yaml.YAMLError)


def identity_of(record):
    member, team = record.get("member") or {}, record.get("team") or {}
    return ({key: member.get(key) for key in ("role", "matrixUserId", "runtime", "runtimeName")}, team.get("name"))


class NativeTurnFailed(RuntimeError):
    """A native turn ended with a typed failure reported by the driver."""

    def __init__(self, failure):
        super().__init__("OpenCode native process failed")
        self.failure = failure or {}

    @property
    def retryable(self):
        return self.failure.get("retryable") is True

    @classmethod
    def from_output(cls, text):
        failure = (turn_output(text) or {}).get("failure")
        return cls(failure if isinstance(failure, dict) else None)


def turn_stats(line):
    """The driver's optional per-turn counts for inference.end; malformed values are left out."""
    stats = (line or {}).get("stats")
    if not isinstance(stats, dict):
        return {}
    counts = {"model_calls": stats.get("modelCalls"), "tool_calls": stats.get("toolCalls")}
    return {key: value for key, value in counts.items() if type(value) is int and value >= 0}


def turn_output(text):
    """The driver's last stdout line, its result or typed failure; None when absent or malformed."""
    try:
        line = json.loads(text.strip().splitlines()[-1]) if text.strip() else None
    except ValueError:
        return None
    return line if isinstance(line, dict) else None


class Bridge:
    ledger_reported = False

    def __init__(self):
        self.home = Path(os.environ["AGENTTEAMS_WORKER_HOME"])
        self.path = self.home / "runtime/runtime.yaml"
        self.workspace = self.home / "workspace"
        self.workspace.mkdir(parents=True, exist_ok=True)
        self.stop = threading.Event()
        self.ready = False
        self.recovery = Recovery(device_delivery=True)
        self.matrix = WorkerMatrix("opencode", recovery=self.recovery)
        self.rooms, self.joined, self.agents, self.transport = {}, set(), set(), {}
        self.attempted, self.released = set(), set()
        self.pending_release, self.stop_retry_at, self.reported = {}, {}, set()
        self.record_sync = None
        self.unjoined = set()
        self.next_prune = 0.0
        self.refresh()
        self.receiver = RawWorkerSync(self.matrix, self.client, self.own, self.classify, self.observe,
                                      event_types=("m.room.message", "org.agentteams.coordination"))

    def sync_record(self, timeout=60, apply_env=True, expect=None):
        """Replace the local record with a validated copy of the projected one.

        expect: during a turn, a record whose identity or team differs is left for refresh().
        """
        remote = os.environ["AGENTTEAMS_STORAGE_PREFIX"].rstrip("/") + "/agents/" + os.environ["AGENTTEAMS_WORKER_NAME"]
        with tempfile.TemporaryDirectory(dir=self.home) as directory:
            pending = Path(directory) / "runtime.yaml"
            subprocess.run(["mc", "cp", remote + "/runtime/runtime.yaml", str(pending)], check=True,
                           stdout=subprocess.DEVNULL, timeout=timeout)
            try:
                loaded = load(pending, apply_env=apply_env)
                if expect is not None and identity_of(loaded[0]) != identity_of(expect):
                    raise RecoveryConflict("Worker identity changed during this turn")
            except Exception:
                # A rejected record must not leave a stale "allow" in effect for MCP calls.
                self.path.with_name(INVALID_RECORD).touch()
                raise
            pending.replace(self.path)
        self.path.with_name(INVALID_RECORD).unlink(missing_ok=True)
        self.path.with_name(SYNCED_RECORD).touch()
        self.synced_at = time.monotonic()
        return loaded

    def start_record_sync(self):
        """Sync the record off the poll loop, one sync at a time."""
        if self.record_sync is not None and self.record_sync.is_alive():
            return
        expect = self.record
        def sync():
            try:
                self.sync_record(RECORD_SYNC_TIMEOUT_S, apply_env=False, expect=expect)
            except Exception as error:
                log("runtime.record_sync_deferred", error_type=type(error).__name__)
        self.record_sync = self.spawn(sync)

    @staticmethod
    def spawn(target):
        thread = threading.Thread(target=target, daemon=True)
        thread.start()
        return thread

    def refresh(self):
        # Re-read the projected record each poll so rotated credentials and model
        # changes reach the next turn. Native config never writes back.
        record, transport, native = self.sync_record()
        own, rooms = runtime_matrix_context(self.path, os.environ["AGENTTEAMS_WORKER_NAME"], os.environ["AGENTTEAMS_MATRIX_DOMAIN"])
        if hasattr(self, "own") and self.own != own:
            raise RecoveryConflict("Worker Matrix identity changed during this process")
        self.record, self.transport, self.native, self.own = record, transport, native, own
        self.rooms = rooms
        self.agents = runtime_agent_user_ids(self.path)
        self.client = MatrixClient(transport["homeserver"], transport["accessToken"])
        if hasattr(self, "receiver"):
            self.receiver.client = self.client

    def observe(self, payload):
        self.joined = managed_rooms(self.client, payload, self.rooms, self.own, self.transport)
        # Joined Task rooms stay addressable after a runtime refresh, including closed Tasks.
        include_task_rooms(self.rooms, self.joined)
        return self.joined

    def decode(self, row):
        room = row["room_id"]
        policy = self.record.get("desired", {}).get("channelPolicy", {})
        denied = policy.get("dmDenyExtra" if self.rooms.get(room) == "personal" else "groupDenyExtra", [])
        sender = row["input"]["sender"]
        domain = os.environ["AGENTTEAMS_MATRIX_DOMAIN"]
        if any(value == "*" or sender == (value if value.startswith("@") and ":" in value else f"@{value.lstrip('@')}:{domain}") for value in denied):
            return None
        return managed_matrix_event(row, self.rooms, self.own, self.agents, self.transport)

    def classify(self, room, raw):
        result = self.decode({"room_id": room, "event_id": raw["event_id"], "input": raw})
        return result[:2] if result else None

    def allow_shell(self):
        if os.getenv("AGENTTEAMS_YOLO", "").lower() in {"1", "true"}:
            return True
        # Unset keeps OpenCode's native default (allow). "ask" is denied: no interactive approver.
        # Shell can reach any assigned MCP server with the gateway key, so a server's "ask" denies it too.
        servers = (self.record.get("desired") or {}).get("mcpServers") or []
        try:
            modes = {approval_mode(self.record), *(mcp_approval(self.record, server.get("name")) for server in servers)}
        except (ValueError, AttributeError, TypeError):
            return False
        return "ask" not in modes

    @tracks_native_activity
    def run_native(self, text, identity, source=None, notification=None, *, check=False, controls=None):
        instructions = prepare_prompts(self.record, self.home, Path(os.environ["AGENTTEAMS_PLUGIN_DIR"]))
        request = {**self.native, "home": str(self.home), "directory": str(self.workspace), "identity": identity,
                   "text": text, "instructions": instructions, "sources": [],
                   "allowShell": self.allow_shell()}
        if source:
            key = matrix_event_key(source["room_id"], source["event_id"])
            snapshot = self.matrix.native_input(key)
            request["sources"].append({"key": key, "snapshot": snapshot})
            request["event"] = {"room_id": source["room_id"], "event_id": source["event_id"],
                                "sender": source["input"]["sender"], "meta": {"teamharness_coordination": notification} if notification else {}}
        elif notification:
            request["event"] = {"event_id": "recovery", "room_id": notification.get("room_id"),
                                "meta": {"teamharness_coordination": notification}}
        command = [os.getenv("OPENCODE_BUN", "bun"), str(Path(os.environ["OPENCODE_HARNESS_DIR"]) / "src/driver.ts")]
        if check:
            command.append("--check")
        started = time.monotonic()
        if not check:
            log("inference.begin", runtime="opencode", task_id=identity.get("task_id"), event_id=(source or {}).get("event_id"))
        control_dir = None
        # start_new_session: reap() terminates the driver and its shell children together.
        with tempfile.TemporaryFile(mode="w+") as output:
            child = None
            try:
                if controls and not check:
                    control_dir = tempfile.mkdtemp(prefix="oc-")
                    request["controlSocket"] = os.path.join(control_dir, "control.sock")
                steer = lambda body: self.steer(request["controlSocket"], body)
                child = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=output, stderr=None, text=True, start_new_session=True)
                child.stdin.write(json.dumps(request))
                child.stdin.close()
                # Only an explicitly configured operator deadline bounds a progressing turn.
                limit = os.getenv("AGENTTEAMS_TURN_TIMEOUT_S", "").strip()
                deadline = time.monotonic() + float(limit) if limit else None
                next_ownership_check = next_control = started
                # Re-sync the local record for per-call policy reads (MCP approvals, group controls).
                next_record_sync = started
                # stop_deadline: set when a stop is claimed; stop_state: the driver's answer.
                stop_deadline, stop_state = None, None
                while child.poll() is None:
                    if self.stop.wait(0.25) or deadline is not None and time.monotonic() >= deadline:
                        raise InterruptedError("Native execution stopped")
                    if stop_deadline is not None and stop_state != "ended" and time.monotonic() >= stop_deadline:
                        # The interrupt was not acknowledged or did not finish in time; reap the process group.
                        log("inference.stop_forced", task_id=identity.get("task_id"))
                        self.reap(child)
                        return {"answer": "", "phaseComplete": False, "stopped": True, "forced": True, "steers": {}}
                    if controls and time.monotonic() >= next_control:
                        next_control = time.monotonic() + CONTROL_INTERVAL_S
                        try:
                            if controls(steer) and stop_state is None:
                                stop_deadline = stop_deadline or time.monotonic() + STOP_GRACE_S
                                stop_state = (native_control(request["controlSocket"], {"action": "stop"}) or {}).get("state")
                        except (OSError, ValueError, KeyError, TypeError, RuntimeError) as error:
                            # Retried next poll; ownership is checked separately.
                            log("runtime.control_deferred", error_type=type(error).__name__)
                    if not check and stop_deadline is None and time.monotonic() >= next_record_sync:
                        next_record_sync = time.monotonic() + RECORD_SYNC_RETRY_S
                        # Due from the last success, also across consecutive turns, so MCP approval does not go stale.
                        if time.monotonic() >= self.synced_at + RECORD_SYNC_S:
                            self.start_record_sync()
                    if identity and time.monotonic() >= next_ownership_check:
                        # Native effects still check ownership immediately;
                        # this parent poll only detects a replaced idle turn.
                        next_ownership_check = time.monotonic() + 1
                        try:
                            if self.owned(identity) == "finished":
                                next_ownership_check = float("inf")
                        except RecoveryUnavailable:
                            # An authority outage is not proof of reassignment.
                            log("runtime.ownership_deferred", task_id=identity.get("task_id"))
                output.seek(0)
                if child.returncode:
                    raise NativeTurnFailed.from_output(output.read())
                return json.load(output)
            finally:
                final = None
                if child is not None:
                    self.reap(child)
                    if not check:
                        # Success, failure, stop or shutdown: inputs already in the session must not run again.
                        try:
                            output.seek(0)
                            final = turn_output(output.read())
                            self.remember_refreshed((final or {}).get("refreshedInputs"))
                        except (OSError, ValueError, TypeError) as error:
                            log("message.refreshed_inputs_unrecorded", error_type=type(error).__name__)
                if control_dir:
                    shutil.rmtree(control_dir, ignore_errors=True)
                if not check:
                    log("inference.end", runtime="opencode", task_id=identity.get("task_id"),
                        exit_code=child.returncode if child else None,
                        duration_ms=round((time.monotonic() - started) * 1000), **turn_stats(final))

    @staticmethod
    def reap(child):
        if child.poll() is None:
            os.killpg(child.pid, signal.SIGTERM)
            try:
                child.wait(timeout=REAP_GRACE_S)
            except subprocess.TimeoutExpired:
                os.killpg(child.pid, signal.SIGKILL)
                child.wait()

    def owned(self, identity):
        if identity.get("event_key"):
            current = self.matrix._message_owned(identity)
            if current["execution"]["state"] not in {"active", "needs_verification"}:
                raise RecoveryConflict("Native message execution stopped")
            return "active"
        task = self.recovery.current(identity["task_id"], identity["team_id"])
        if task is None:
            # A direct handoff can complete the Task during wrap-up; tool admission still guards side effects.
            if self.public_status(identity) in {"submitted", "completed"}:
                return "finished"
            raise RecoveryConflict("Native Task execution left its recoverable scope")
        execution = task.get("execution", {})
        # needs_verification is expected: begin_tools fences admission until this executor records its result.
        if execution.get("state") not in {"active", "needs_verification", "released"} or any(execution.get(k) != identity[k] for k in ("generation", "instance_id", "process_id")):
            raise RecoveryConflict("Native Task execution was replaced")
        return "active"

    @staticmethod
    def public_status(identity):
        from .rpc import common
        try:
            result = common("task_cli").run({"action": "get", "taskId": identity["task_id"], "team": identity["team_id"]})
        except (OSError, ValueError, KeyError, TypeError) as error:
            raise RecoveryUnavailable("Public Task state unavailable") from error
        if result.get("ok") is False:
            raise RecoveryUnavailable("Public Task state unavailable")
        return (result.get("task") or {}).get("status")

    @staticmethod
    def steer(path, control):
        request = {"action": "steer", "event_id": control["event_id"], "body": control["body"]}
        if control.get("sender"):
            request["sender"] = control["sender"]
        if control.get("source_key"):
            request.update(source_key=control["source_key"], snapshot=control["snapshot"])
        result = native_control(path, request)
        return None if result is None else result["state"]

    def deliver(self, identity, room, text, saved):
        task = bool(identity.get("task_id"))
        execution = saved["execution"] if "execution" in saved else saved["task"]["execution"]
        if execution.get("checkpoint", {}).get("delivery") == "delivered":
            return saved
        if task:
            if execution["process_id"] != identity["process_id"] or execution["instance_id"] != identity["instance_id"]:
                raise RecoveryConflict("Saved reply belongs to another native process")
            identity = {**identity, "generation": execution["generation"]}
        def bind(checkpoint):
            if task:
                return self.recovery.checkpoint(identity["task_id"], identity["team_id"], checkpoint, expected_identity=identity)
            return self.matrix.message_checkpoint(identity, checkpoint)
        sent = publish_raw_saved(self.client, room, text, execution["checkpoint"], self.own, bind)
        if task:
            return self.recovery.delivered(identity["task_id"], identity["team_id"], sent)
        return self.matrix.message_delivered(identity, sent)

    def tasks(self, snapshot, sources):
        for entry in snapshot["tasks"]:
            try:
                self.task(snapshot, entry, sources)
            except RETRYABLE as error:
                if self.stop.is_set():
                    raise
                # One failed Task must not block other Tasks or messages.
                log("task.pending", task_id=entry["task"].get("task_id"), error_type=type(error).__name__)

    def task(self, snapshot, entry, sources):
        claimed = self.recovery.claim(snapshot, entry)
        task, team = claimed["task"], entry["team_id"]
        execution = task["execution"]
        for ending in retired_task_runs(team, task, self.recovery.process):
            event_id = self.client.send_content(ending["room_id"], ending["content"], ending["transaction"])
            retired_run_delivered(self.recovery.process, ending["transaction"], event_id)
        if execution.get("runtime") != "opencode" or self.resume_task_stop(task, team):
            return
        if execution["state"] == "needs_verification":
            self.report_unverified_task(task, team)
            return
        if execution["state"] != "active":
            return
        if task["room_id"] not in self.joined:
            # Core joins assignees to the Task room; run and reply only once the room is joined.
            if task["task_id"] not in self.unjoined:
                self.unjoined.add(task["task_id"])
                log("task.room_not_joined", task_id=task["task_id"])
            return
        self.unjoined.discard(task["task_id"])
        identity = {"task_id": task["task_id"], "team_id": team,
                    **{k: execution[k] for k in ("generation", "instance_id", "process_id")}}
        if (execution.get("checkpoint") or {}).get("delivery") == "pending":
            self.deliver(identity, task["room_id"], claimed["saved_result"], claimed)
            return
        self.retry_release((team, task["task_id"]))
        key = (team, task["task_id"], identity["generation"])
        if task["status"] == "submitted" or key in self.attempted:
            return
        self.attempted.add(key)
        if not task.get("task_plan_id"):
            log("task.unsupported_protocol", task_id=task["task_id"])
            return
        source = next((row for row in sources if row.get("work", {}).get("task_id") == task["task_id"]
                       and row["room_id"] == task["room_id"]), None)
        notification = {"kind": "task_assigned", "task_id": task["task_id"], "main_task_id": task["main_task_id"],
                        "project_id": task.get("project_id", ""), "delivery_id": task["notifyTxn"], "room_id": task["room_id"]}
        controls = RunControls(self.client, task["room_id"], self.own,
                               task_run_id(team, task["task_id"], identity["generation"]), task=identity)
        supplements = TaskSupplements(self, {**identity, "room_id": task["room_id"]})
        def poll(steer):
            if controls.poll(steer):
                if not self.task_stop_pending(task, team):
                    # Record the stop before the native interrupt so a restart still reports it.
                    self.task_stop_pending(task, team, True)
                return True
            supplements.poll(steer)
            return False
        result, status, stop_reason = None, "failed", ""
        try:
            result = self.run_native(self.recovery.resume_text({**task, "team_id": team, "spec": claimed["spec"]}),
                                     identity, source, notification, controls=poll)
            supplements.finish(result.get("steers"))
            if controls.stop and result.get("stopped"):
                stop_reason = "task_report_unconfirmed"
                if not self.report_task_stop(controls):
                    raise RecoveryConflict("Stopped Task report was not confirmed")
                self.task_stop_pending(task, team, False)
                status = "stopped"
                return
            if controls.stop:
                # The turn finished before the interrupt took effect.
                self.task_stop_pending(task, team, False)
            try:
                saved, text = self.recovery.prepare_reply(task["task_id"], team,
                                                          result.get("displayText") or result["answer"])
            except RecoveryConflict:
                # A settled submit (accepted, superseded or BLOCKED) is delivered by the public Task.
                if not result.get("phaseComplete") and self.public_status(identity) not in SETTLED:
                    raise
                log("inference.delivery_retired", task_id=task["task_id"])
                status = "completed"
                return
            self.deliver(identity, task["room_id"], text, saved)
            status = "completed"
        except Exception as error:
            self.recovery.interrupted(task["task_id"], team)
            if not controls.stop:
                self.release_failed_turn(identity, error)
            raise
        finally:
            controls.close(status, (result or {}).get("steers"),
                           stopped=status == "stopped", stop_reason=stop_reason)

    @property
    def handled_ledger(self):
        return self.home / "runtime/opencode-handled-inputs.json"

    def handled_inputs(self, add=(), remove=()):
        """Read or update the local record of inputs a turn already received, by Matrix event key."""
        try:
            records = json.loads(self.handled_ledger.read_text())
        except FileNotFoundError:
            records = {}
        except ValueError:
            records = None
        if not isinstance(records, dict) or not all(
                isinstance(at, (int, float)) and not isinstance(at, bool) for at in records.values()):
            # A damaged ledger must not block every room; the next update rewrites it.
            if not self.ledger_reported:
                self.ledger_reported = True
                log("message.handled_ledger_invalid")
            records = {}
        if not add and not remove:
            return records
        now = time.time()
        records = {key: at for key, at in records.items() if key not in remove and now - at < HANDLED_TTL_S}
        records.update(dict.fromkeys(add, now))
        temporary = self.handled_ledger.with_suffix(".tmp")
        temporary.write_text(json.dumps(records))
        temporary.replace(self.handled_ledger)
        return records

    def remember_refreshed(self, inputs):
        """Record Human inputs a Task create refresh delivered into the turn; only managed rooms count."""
        keys = [matrix_event_key(item["roomId"], item["eventId"]) for item in inputs or [] if isinstance(item, dict)
                and isinstance(item.get("roomId"), str) and item["roomId"] in self.rooms
                and isinstance(item.get("eventId"), str) and item["eventId"].startswith("$")]
        if keys:
            self.handled_inputs(add=keys)

    def retire_handled(self, key):
        """Cancel the queued Matrix copy of an input a turn already received. True: it must not run."""
        if key not in self.handled_inputs():
            return False
        claim = self.matrix.message_claim(key)
        # The driver confirmed the input as a durable native User message; no new turn may run for it.
        if claim["recovery"] == "resume":
            self.matrix.message_cancel(claim["identity"])
        self.handled_inputs(remove=[key])
        log("message.refreshed_input_retired", recovery=claim["recovery"])
        return claim["recovery"] in {"resume", "done"}

    def prune_mcp_files(self):
        """Delete staged MCP files older than MCP_FILE_TTL_S, never following a link out of their directory."""
        root = self.workspace / MCP_FILES
        if root.resolve() != self.workspace.resolve() / MCP_FILES or not root.is_dir():
            return
        cutoff = time.time() - MCP_FILE_TTL_S
        # fwalk works through directory descriptors and does not follow symlinks, so a swapped link cannot redirect it.
        for _, directories, names, descriptor in os.fwalk(root, topdown=False, follow_symlinks=False):
            for name in names:
                info = os.stat(name, dir_fd=descriptor, follow_symlinks=False)
                if stat.S_ISREG(info.st_mode) and info.st_mtime < cutoff:
                    os.unlink(name, dir_fd=descriptor)
            for name in directories:
                if name.startswith("mcp-") and stat.S_ISDIR(os.stat(name, dir_fd=descriptor, follow_symlinks=False).st_mode):
                    try:
                        os.rmdir(name, dir_fd=descriptor)
                    except OSError:
                        pass  # Not empty.

    def report_task_stop(self, controls):
        from task_recovery_rpc import execute
        return execute({"action": "matrix.group.task_stop", "runtime": "opencode",
                        "scope": controls.group.scope, "device_delivery": True}) is True

    @property
    def stop_ledger(self):
        return self.home / "runtime/opencode-task-stops.json"

    def task_stop_pending(self, task, team, pending=None):
        """Read or update the local record of unreported stops, keyed by assignment."""
        try:
            records = json.loads(self.stop_ledger.read_text())
        except FileNotFoundError:
            records = {}
        name = team + "/" + task["task_id"]
        if pending is None:
            return bool(task.get("notifyTxn")) and records.get(name) == task["notifyTxn"]
        if pending:
            records[name] = task.get("notifyTxn")
        else:
            records.pop(name, None)
        temporary = self.stop_ledger.with_suffix(".tmp")
        temporary.write_text(json.dumps(records))
        temporary.replace(self.stop_ledger)
        return pending

    def resume_task_stop(self, task, team):
        """Report a stop left unreported by a restart. True keeps the Task out of inference."""
        if not self.task_stop_pending(task, team):
            return False
        name = (team, task["task_id"])
        if time.monotonic() < self.stop_retry_at.get(name, 0):
            return True
        if task["status"] == "in_progress":
            reported = self.submit_blocked(task["task_id"], team, "An authorized operator stopped the current execution.")
            if reported is None:
                self.stop_retry_at[name] = time.monotonic() + STOP_RETRY_S
                log("task.stop_report_pending", task_id=task["task_id"])
                return True
            if not reported:
                # Refused: not retried in this process; the Task stays out of inference.
                self.stop_retry_at[name] = float("inf")
                log("task.stop_report_refused", task_id=task["task_id"])
                return True
        self.stop_retry_at.pop(name, None)
        self.task_stop_pending(task, team, False)
        return True

    def report_unverified_task(self, task, team):
        """Report an unknown native effect as BLOCKED once, instead of replaying the tool."""
        key = (team, task["task_id"], task["execution"]["generation"])
        operation = (task["execution"].get("checkpoint") or {}).get("operation") or {}
        if (key in self.reported or task["status"] != "in_progress" or not task.get("task_plan_id")
                or operation.get("state") != "started"):
            return False
        self.reported.add(key)
        try:
            names = ", ".join(call["name"] for call in json.loads(operation.get("evidence") or "[]"))
        except (TypeError, ValueError, KeyError):
            names = ""
        summary = f"The outcome of {names or 'a prior tool call'} requires verification before the work can continue."
        reported = None
        try:
            reported = self.submit_blocked(task["task_id"], team, summary)
        finally:
            if reported is None:
                # Retry a lost or retryable response; a refused report is final.
                self.reported.discard(key)
        log("task.recovery.blocker_submitted" if reported else "task.recovery.blocker_refused",
            task_id=task["task_id"], operation_id=operation.get("id"), generation=task["execution"]["generation"])
        return reported

    @staticmethod
    def submit_blocked(task_id, team, summary):
        """True: reported. False: refused. None: retryable failure."""
        from .rpc import common
        result = common("task_cli").run({"action": "submit", "taskId": task_id, "team": team,
                                         "status": "BLOCKED", "summary": summary})
        if result.get("ok") is False and result.get("retryable"):
            return None
        return (common("task_receipt").task_receipt(result, task_id, "submit") is not None
                and (result.get("task") or {}).get("resultStatus") == "BLOCKED")

    def release_failed_turn(self, identity, error):
        # Release once per Task in this process, only for a retryable failure; the next scan claims a new generation.
        point = (identity["team_id"], identity["task_id"])
        if not isinstance(error, NativeTurnFailed) or not error.retryable or point in self.released:
            return
        self.pending_release[point] = identity
        self.retry_release(point)

    def retry_release(self, point):
        identity = self.pending_release.get(point)
        if not identity:
            return
        try:
            if self.recovery.release_failed_turn(identity):
                self.released.add(point)
            self.pending_release.pop(point, None)
        except RecoveryUnavailable as failure:
            # A lost response is retried on the next scan.
            log("inference.release_deferred", task_id=identity["task_id"], error_type=type(failure).__name__)
        except (RecoveryConflict, OSError, ValueError) as failure:
            self.pending_release.pop(point, None)
            log("inference.release_refused", task_id=identity["task_id"], error_type=type(failure).__name__)

    def message(self, source, decoded):
        key = matrix_event_key(source["room_id"], source["event_id"])
        claim = self.matrix.message_claim(key)
        identity = claim["identity"]
        if claim["recovery"] == "deliver":
            return self.deliver(identity, source["room_id"], claim["saved_result"], claim)
        if claim["recovery"] != "resume":
            return
        text = claim["resume_text"]
        notification = (decoded.get("_task_protocol_meta") or {}).get("teamharness_coordination")
        if not notification and requires_room_history(source, self.own):
            history = raw_room_history(self.client, self.matrix, self.own, source["room_id"], source["event_id"],
                                       lambda room, raw: self.classify(room, raw) == ("message", None))
            text += "\nEarlier authorized Matrix context:\n" + json.dumps(history)
        if decoded.get("kind", "text") != "text":
            prompt, _ = materialize_attachment({**decoded, "room_id": source["room_id"], "event_id": source["event_id"]},
                                              self.client, self.workspace, 25 * 1024 * 1024)
            text += "\n" + prompt
        controls = None
        if not notification:
            controls = RunControls(self.client, source["room_id"], source["input"]["sender"],
                                   f"opencode:message:{key}:{identity['generation']}")
        result, status = None, "failed"
        try:
            result = self.run_native(text, identity, source, notification, controls=controls.poll if controls else None)
            if result.get("inactive") or result.get("stopped") and controls and controls.stop:
                # A settled coordination phase or an authorized stop ends this input without a reply.
                self.matrix.message_cancel(identity)
                status = "stopped" if result.get("stopped") else "completed"
                return
            self.matrix.message_current(identity)
            answer = result.get("displayText") or result["answer"]
            if result["phaseComplete"] and not result.get("displayText"):
                self.matrix.message_cancel(identity)
                status = "completed"
                return
            saved = self.matrix.message_save_reply(identity, answer)
            self.deliver(identity, source["room_id"], answer, saved)
            status = "completed"
        finally:
            if controls:
                controls.close(status, (result or {}).get("steers"), stopped=status == "stopped")

    def poll(self):
        self.refresh()
        if time.monotonic() >= self.next_prune:
            # Between turns only: a running turn may still reference its staged files.
            self.next_prune = time.monotonic() + MCP_PRUNE_INTERVAL_S
            try:
                self.prune_mcp_files()
            except OSError as error:
                log("runtime.mcp_prune_deferred", error_type=type(error).__name__)
        tasks = self.recovery.discover()
        for entry in tasks["tasks"]:
            if entry["task"].get("room_id"):
                self.rooms.setdefault(entry["task"]["room_id"], "team")
        snapshot, failures = self.receiver.poll(1000)
        sources = [row for row in self.matrix.pending(snapshot) if row["room_id"] in self.joined
                   and not (snapshot["state"]["rooms"].get(row["room_id"], {}).get("gaps")
                            and requires_room_history(row, self.own))]
        if not failures and not any(room.get("gaps") for room in snapshot["state"]["rooms"].values()) and not self.ready:
            subprocess.run(["agt", "worker", "report-ready", "--name", os.getenv("AGENTTEAMS_WORKER_CR_NAME", os.environ["AGENTTEAMS_WORKER_NAME"])], check=True)
            recovery_scanned()
            self.ready = True
        self.tasks(tasks, sources)
        failed_rooms = set()
        for source in sources:
            if source["intent"] != "message" or source["room_id"] in failed_rooms:
                continue
            try:
                if self.retire_handled(matrix_event_key(source["room_id"], source["event_id"])):
                    continue
                decoded = self.decode(source)
                if decoded and decoded[0] == "message":
                    self.message(source, decoded[2])
            except RETRYABLE as error:
                if self.stop.is_set():
                    raise
                # Keep room order: later input in this room waits for the next poll.
                failed_rooms.add(source["room_id"])
                log("message.pending", room_id=source["room_id"], error_type=type(error).__name__)

    def run(self):
        started = False
        while not self.stop.is_set():
            try:
                if not started:
                    self.run_native("", {}, check=True)
                    self.matrix.start()
                    started = True
                self.poll()
            except RETRYABLE as error:
                log("runtime.pending", error_type=type(error).__name__)
                self.stop.wait(2)


class TaskSupplements:
    """Steer Leader supplements, including amend notices, into one running Task turn."""

    def __init__(self, bridge, task):
        self.bridge, self.task = bridge, task
        self.run_id = task_run_id(task["team_id"], task["task_id"], task.get("generation"))
        self.next = 0.0
        self.inspected = set()
        self.steering = {}

    def poll(self, steer):
        if time.monotonic() < self.next:
            return
        self.next = time.monotonic() + SUPPLEMENT_INTERVAL_S
        for key, request in list(self.steering.items()):
            self.apply(steer, key, request)
        bridge = self.bridge
        # Persist new Matrix input before reading the ledger.
        snapshot, _ = bridge.receiver.poll(0)
        for key in snapshot["state"]["pending"]:
            # Claim each input once per turn; a rejected steer later runs as a follow-up.
            if key in self.inspected:
                continue
            self.inspected.add(key)
            row = bridge.matrix.input(key)
            if not row or row["room_id"] != self.task["room_id"] or row["intent"] != "message":
                continue
            content = row["input"].get("content") or {}
            source = {"room_id": row["room_id"], "event_id": row["event_id"], "sender": row["input"].get("sender"),
                      "body": content.get("body"), "mentions": (content.get("m.mentions") or {}).get("user_ids", []),
                      "answer": content.get("com.agentteams.answer"),
                      "execution_control": content.get("com.agentteams.control")}
            if (bridge.retire_handled(key) or not task_supplement(bridge.record, self.task, source)
                    or not admit_native_supplement(bridge.matrix, key)):
                continue
            log("control.received", kind="supplement", run_id=self.run_id, event_id=row["event_id"])
            self.apply(steer, key, {"event_id": row["event_id"], "sender": source["sender"],
                                    "body": source["body"].strip().removeprefix("/steer ").strip(),
                                    "source_key": key, "snapshot": bridge.matrix.native_input(key)})

    def apply(self, steer, key, request):
        try:
            state = "delivered" if request.get("delivered") else steer(request)
        except ControlRejected:
            state = "rejected"
        except (OSError, ValueError):
            # Unknown outcome: retry, the driver deduplicates by event ID.
            state = None
        if state in {None, "queued"}:
            self.steering[key] = request
        elif state == "delivered":
            if not request.get("delivered"):
                self.settled(request, "delivered")
            # Kept until retired, so a failed retirement is retried next poll.
            self.steering[key] = {**request, "delivered": True}
            try:
                retire_native_supplement(self.bridge.matrix, key)
            except RETRYABLE as error:
                log("task.supplement_retire_pending", error_type=type(error).__name__)
                return
            del self.steering[key]
        else:
            self.steering.pop(key, None)
            self.settled(request, "rejected")

    def settled(self, request, outcome):
        log("control.settled", kind="supplement", run_id=self.run_id, event_id=request["event_id"], outcome=outcome)

    def finish(self, steers):
        """Retire supplements persisted by the session; others continue as follow-ups."""
        for key, request in list(self.steering.items()):
            delivered = (steers or {}).get(request["event_id"]) == "delivered"
            if not request.get("delivered"):
                self.settled(request, "delivered" if delivered else "follow_up")
            if request.get("delivered") or delivered:
                try:
                    retire_native_supplement(self.bridge.matrix, key)
                except RETRYABLE as error:
                    log("task.supplement_retire_pending", error_type=type(error).__name__)
            del self.steering[key]


def serve_health(bridge):
    """Serve readiness: 200 only once SDK startup plus Matrix and Task discovery succeeded.

    The health adapter reads this, so the supervisor logs the boot's single runtime.ready.
    """
    class Health(BaseHTTPRequestHandler):
        timeout = HEALTH_TIMEOUT_S

        def do_GET(self):
            ready = bridge.ready
            self.send_response(200 if ready else 503)
            self.end_headers()
            self.wfile.write(json.dumps({"ok": ready}).encode())
        def log_message(self, *_args):
            pass
    # The health adapter reads the same variable before agentteams-env.sh runs, so it must come from the container environment.
    server = ThreadingHTTPServer(("0.0.0.0", int(os.getenv("AGENTTEAMS_CONSOLE_PORT", "8088"))), Health)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server


def main():
    bridge = Bridge()
    server = serve_health(bridge)
    for name in (signal.SIGTERM, signal.SIGINT):
        signal.signal(name, lambda *_args: bridge.stop.set())
    try:
        bridge.run()
    finally:
        bridge.ready = False
        server.shutdown()


if __name__ == "__main__":
    main()
