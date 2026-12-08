import unittest
from unittest.mock import Mock, patch
import json
import os
from pathlib import Path
import signal
import tempfile

from agentteams_opencode.bridge import Bridge
from task_recovery import RecoveryConflict
from support import bare_bridge


class DeliveryTests(unittest.TestCase):
    def bridge(self):
        return bare_bridge(self)

    def test_delivery_uses_the_authoritative_generation_after_same_process_reclaim(self):
        bridge = self.bridge()
        identity = {"task_id": "node-1", "team_id": "team-1", "generation": 1, "instance_id": "instance", "process_id": "process"}
        saved = {"execution": {**identity, "generation": 2, "checkpoint": {"delivery": "pending"}}}
        def publish(client, room, text, checkpoint, sender, bind):
            bind(checkpoint)
            return "$delivered"
        with patch("agentteams_opencode.bridge.publish_raw_saved", publish):
            bridge.deliver(identity, "!room:test", "Saved report", saved)
        used = bridge.recovery.checkpoint.call_args.kwargs["expected_identity"]
        self.assertEqual(used["generation"], 2)
        bridge.recovery.delivered.assert_called_once_with("node-1", "team-1", "$delivered")

    def test_already_delivered_result_is_not_sent_again(self):
        bridge = self.bridge()
        saved = {"execution": {"checkpoint": {"delivery": "delivered"}}}
        with patch("agentteams_opencode.bridge.publish_raw_saved") as send:
            self.assertEqual(bridge.deliver({"task_id": "node-1"}, "!room:test", "", saved), saved)
            send.assert_not_called()

    def test_startup_task_discovery_does_not_require_a_new_matrix_notification(self):
        bridge = self.bridge()
        bridge.attempted = set()
        task = {"task_id": "node-1", "main_task_id": "main-1", "task_plan_id": "plan-1", "notifyTxn": "assignment-1",
                "room_id": "!room:test", "status": "in_progress", "execution": {
                    "generation": 1, "instance_id": "instance", "process_id": "process", "state": "active", "runtime": "opencode"}}
        bridge.recovery.claim.return_value = {"task": task, "spec": "Continue existing work"}
        bridge.recovery.prepare_reply.return_value = ({"execution": task["execution"]}, "Saved report")
        bridge.run_native = Mock(return_value={"answer": "Saved report"})
        bridge.deliver = Mock()
        bridge.tasks({"tasks": [{"task": task, "team_id": "team-1"}]}, [])
        arguments = bridge.run_native.call_args.args
        self.assertIsNone(arguments[2])
        self.assertEqual(arguments[3]["task_id"], "node-1")
        self.assertEqual(arguments[3]["room_id"], "!room:test")
        bridge.deliver.assert_called_once()

    def test_live_native_tool_may_finish_its_current_unconfirmed_operation(self):
        bridge = self.bridge()
        bridge.record, bridge.native = {}, {"role": "worker"}
        bridge.stop = Mock()
        bridge.stop.wait.return_value = False
        identity = {"task_id": "node-1", "team_id": "team-1", "generation": 1,
                    "instance_id": "instance", "process_id": "process"}
        bridge.recovery.current.return_value = {"execution": {**identity, "state": "needs_verification"}}
        bridge.matrix._message_owned.return_value = bridge.recovery.current.return_value
        child = Mock(returncode=0)
        child.poll.side_effect = [None, 0, 0]
        def spawn(*args, **kwargs):
            kwargs['stdout'].write(json.dumps({"answer": "saved", "phaseComplete": True}))
            return child
        with tempfile.TemporaryDirectory() as folder:
            bridge.home = bridge.workspace = Path(folder)
            with patch.dict(os.environ, {"AGENTTEAMS_PLUGIN_DIR": folder, "OPENCODE_HARNESS_DIR": folder, "AGENTTEAMS_TURN_TIMEOUT_S": ""}), \
                 patch('agentteams_opencode.bridge.prepare_prompts', return_value=''), \
                 patch('agentteams_opencode.bridge.subprocess.Popen', side_effect=spawn), \
                 patch('agentteams_opencode.bridge.log'):
                for message in (False, True):
                    with self.subTest(message=message):
                        child.poll.side_effect = [None, 0, 0]
                        current = {**identity, **({'event_key': 'source-1'} if message else {})}
                        self.assertEqual(bridge.run_native('finish this tool', current)['answer'], 'saved')
        child.wait.assert_not_called()

    def test_retired_final_callback_does_not_republish_a_verified_task_phase(self):
        # A BLOCKED submit has no receipt, so the phase is not complete but the Task is settled.
        for complete, public, retired in ((True, None, True), (False, "submitted", True), (False, "blocked", True),
                                          (False, "in_progress", False), (False, "cancelled", False), (False, None, False)):
            with self.subTest(complete=complete, public=public), \
                    patch.object(Bridge, "public_status", return_value=public):
                bridge = self.bridge()
                bridge.attempted = set()
                task = {'task_id': 'node-1', 'main_task_id': 'main-1', 'task_plan_id': 'plan-1',
                        'notifyTxn': 'assignment', 'room_id': '!room:test', 'status': 'in_progress',
                        'execution': {'generation': 1, 'instance_id': 'instance', 'process_id': 'process',
                                      'state': 'active', 'runtime': 'opencode'}}
                bridge.recovery.claim.return_value = {'task': task, 'spec': 'Execute'}
                bridge.run_native = Mock(return_value={'answer': '', 'phaseComplete': complete})
                bridge.recovery.prepare_reply.side_effect = RecoveryConflict('no longer recoverable')
                bridge.deliver = Mock()
                snapshot = {'tasks': [{'team_id': 'team-1', 'task': task}]}
                if retired:
                    bridge.tasks(snapshot, [])
                    bridge.recovery.interrupted.assert_not_called()
                else:
                    with self.assertRaises(RecoveryConflict):
                        bridge.task(snapshot, snapshot["tasks"][0], [])
                    bridge.recovery.interrupted.assert_called_once()
                bridge.deliver.assert_not_called()

    def test_parent_polls_ownership_once_per_second_and_still_stops_a_replaced_process(self):
        bridge = self.bridge()
        bridge.record, bridge.native = {}, {"role": "worker"}
        bridge.stop = Mock()
        clock = [0.0]
        def wait(seconds):
            clock[0] += seconds
            return False
        bridge.stop.wait.side_effect = wait
        identity = {"task_id": "node-1", "team_id": "team-1", "generation": 1,
                    "instance_id": "instance", "process_id": "process"}
        checks = []
        def current(*args):
            checks.append(clock[0])
            return {"execution": {**identity, "state": "active", "generation": 2 if len(checks) == 3 else 1}}
        bridge.recovery.current.side_effect = current
        child = Mock(returncode=None, pid=123)
        child.poll.return_value = None
        with tempfile.TemporaryDirectory() as folder:
            bridge.home = bridge.workspace = Path(folder)
            with patch.dict(os.environ, {"AGENTTEAMS_PLUGIN_DIR": folder, "OPENCODE_HARNESS_DIR": folder, "AGENTTEAMS_TURN_TIMEOUT_S": ""}), \
                 patch('agentteams_opencode.bridge.prepare_prompts', return_value=''), \
                 patch('agentteams_opencode.bridge.subprocess.Popen', return_value=child), \
                 patch('agentteams_opencode.bridge.time.monotonic', side_effect=lambda: clock[0]), \
                 patch('agentteams_opencode.bridge.os.killpg') as kill, \
                 patch('agentteams_opencode.bridge.log'):
                with self.assertRaises(RecoveryConflict):
                    bridge.run_native('continue', identity)
                kill.assert_called_once()
        self.assertEqual(checks, [0.25, 1.25, 2.25])


def load_adapter():
    import importlib.util
    spec = importlib.util.spec_from_file_location("health_adapter", Path(__file__).resolve().parents[1] / "health_adapter.py")
    adapter = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(adapter)
    return adapter


def free_port():
    import socket
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


class ReadinessTests(unittest.TestCase):
    def test_bridge_becomes_ready_once_and_leaves_the_event_to_the_supervisor(self):
        bridge = bare_bridge(self)
        bridge.ready, bridge.rooms = False, {}
        bridge.refresh = Mock()
        bridge.recovery.discover.return_value = {"tasks": []}
        bridge.receiver.poll.return_value = ({"state": {"rooms": {"!room:test": {}}}}, [])
        bridge.matrix.pending.return_value = []
        with patch.dict(os.environ, {"AGENTTEAMS_WORKER_NAME": "alice"}), \
             patch("agentteams_opencode.bridge.subprocess.run") as run, \
             patch("agentteams_opencode.bridge.recovery_scanned") as scanned, \
             patch("agentteams_opencode.bridge.log") as log:
            bridge.poll()
            bridge.poll()
        self.assertTrue(bridge.ready)
        run.assert_called_once()
        scanned.assert_called_once()
        self.assertNotIn("runtime.ready", [call.args[0] for call in log.call_args_list])

    def test_adapter_readiness_follows_the_bridge_health_endpoint(self):
        from agentteams_opencode.bridge import serve_health
        adapter, port, bridge = load_adapter(), free_port(), Mock(ready=False)
        # A loopback check must not be sent to an environment proxy.
        with patch.dict(os.environ, {"AGENTTEAMS_CONSOLE_PORT": str(port), "HTTP_PROXY": "http://127.0.0.1:9",
                                     "http_proxy": "http://127.0.0.1:9", "NO_PROXY": "", "no_proxy": ""}):
            self.assertEqual(adapter.readiness()["status"], "starting")
            server = serve_health(bridge)
            try:
                self.assertEqual(adapter.readiness()["status"], "starting")
                bridge.ready = True
                self.assertEqual(adapter.readiness(), {"version": 1, "status": "ready", "matrix_verified": True,
                                                       "evidence": "native_sdk_matrix_and_task_scan"})
            finally:
                server.shutdown()
                server.server_close()
            self.assertEqual(adapter.readiness()["status"], "starting")
            with patch.dict(os.environ, {"AGENTTEAMS_CONSOLE_PORT": "invalid"}):
                self.assertEqual(adapter.readiness()["status"], "starting")

    def test_an_idle_health_connection_is_closed(self):
        import socket
        from agentteams_opencode import bridge as module
        port = free_port()
        with patch.dict(os.environ, {"AGENTTEAMS_CONSOLE_PORT": str(port)}), \
                patch.object(module, "HEALTH_TIMEOUT_S", 0.5):
            server = module.serve_health(Mock(ready=True))
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=5) as client:
                # Send nothing: the server must drop the connection after its timeout.
                self.assertEqual(client.recv(1), b"")
        finally:
            server.shutdown()
            server.server_close()

    def test_a_supervised_boot_logs_runtime_ready_exactly_once(self):
        import contextlib
        import functools
        import io
        import sys
        import harness_health
        import runtime_supervisor
        logs = Path(self.enterContext(tempfile.TemporaryDirectory()))
        # Core's readiness invokes the real adapter command, as the image's harness-health does.
        command = logs / "harness-health"
        command.write_text(f'#!/bin/sh\nexec "{sys.executable}" "{Path(load_adapter().__file__)}" "$@"\n')
        command.chmod(0o755)
        # The child stands in for the bridge: it serves readiness, becomes ready, and stays up until it is logged.
        child = ("import os, pathlib, time\n"
                 "from agentteams_opencode.bridge import serve_health\n"
                 "class Bridge:\n"
                 "    ready = False\n"
                 "server = serve_health(Bridge)\n"
                 "time.sleep(0.5)\n"
                 "Bridge.ready = True\n"
                 "events = pathlib.Path(os.environ['AGENTTEAMS_LOG_DIR']) / 'events.jsonl'\n"
                 "deadline = time.monotonic() + 15\n"
                 "while time.monotonic() < deadline and 'runtime.ready' not in events.read_text():\n"
                 "    time.sleep(0.2)\n"
                 "server.shutdown()\n")
        environment = {key: value for key, value in os.environ.items() if key != "AGENTTEAMS_CONTROLLER_URL"}
        environment.update(AGENTTEAMS_LOG_DIR=str(logs), AGENTTEAMS_WORKER_NAME="alice",
                           AGENTTEAMS_CONSOLE_PORT=str(free_port()))
        # main() installs signal forwarders and a umask for its own process.
        for name in (signal.SIGTERM, signal.SIGINT):
            self.addCleanup(signal.signal, name, signal.getsignal(name))
        self.addCleanup(os.umask, os.umask(0o077))
        with patch.dict(os.environ, environment, clear=True), \
             patch.object(sys, "argv", ["runtime_supervisor", "--runtime", "opencode", "--", sys.executable, "-c", child]), \
             patch.object(harness_health, "readiness", functools.partial(harness_health.readiness, str(command))), \
             contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(runtime_supervisor.main(), 0)
        events = [json.loads(line) for line in (logs / "events.jsonl").read_text().splitlines()]
        ready = [event for event in events if event["event"] == "runtime.ready"]
        self.assertEqual(len(ready), 1)
        self.assertEqual((ready[0]["evidence"], ready[0]["matrix_verified"]), ("native_sdk_matrix_and_task_scan", True))


if __name__ == "__main__":
    unittest.main()
