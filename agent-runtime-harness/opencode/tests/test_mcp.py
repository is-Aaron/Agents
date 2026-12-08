import os
from pathlib import Path
import subprocess
import tempfile
import time
import unittest
from unittest.mock import patch

import yaml
from agentteams_opencode.bridge import Bridge
from agentteams_opencode.config import RECORD_STALE_S
from agentteams_opencode.rpc import execute
from support import bare_bridge
from task_recovery import RecoveryConflict


class McpRpcTests(unittest.TestCase):
    def setUp(self):
        self.home = tempfile.TemporaryDirectory()
        self.addCleanup(self.home.cleanup)
        self.path = Path(self.home.name) / "runtime.yaml"
        self.enterContext(patch.dict(os.environ, {"TEAMHARNESS_RUNTIME_CONFIG": str(self.path), "AGENTTEAMS_YOLO": ""}))

    def write(self, approval_mode=None, servers=()):
        desired = {"mcpServers": list(servers)}
        if approval_mode:
            desired["approvalMode"] = approval_mode
        self.path.write_text(yaml.safe_dump({"member": {"runtime": "opencode", "runtimeName": "alice"}, "desired": desired}))
        self.path.with_name("runtime.synced").touch()

    def approval(self, server="docs", member=None):
        return execute("recovery", {"action": "mcp_approval", "server": server,
                                    "member": member or {"runtime": "opencode", "runtimeName": "alice"}})

    def test_server_policy_overrides_the_agent_policy_and_is_read_on_every_call(self):
        docs = {"name": "docs", "url": "https://gateway.test/mcp"}
        self.write("allow", [docs])
        self.assertEqual(self.approval(), "allow")
        self.write("allow", [{**docs, "approvals": {"tools": "*", "mode": "ask"}}])
        self.assertEqual(self.approval(), "ask")
        self.write(None, [docs])
        self.assertIsNone(self.approval())
        self.assertEqual(self.approval("other"), "unassigned")

    def test_yolo_allows_only_assigned_servers_of_this_member(self):
        self.write(None, [{"name": "docs", "url": "https://gateway.test/mcp"}])
        with patch.dict(os.environ, {"AGENTTEAMS_YOLO": "1"}):
            self.assertEqual(self.approval(), "allow")
            self.assertEqual(self.approval("other"), "unassigned")
            self.assertEqual(self.approval(member={"runtime": "opencode", "runtimeName": "bob"}), "member_changed")

    def test_a_record_without_a_recent_sync_denies_every_server(self):
        self.write("allow", [{"name": "docs", "url": "https://gateway.test/mcp"}])
        self.assertEqual(self.approval(), "allow")
        synced = self.path.with_name("runtime.synced")
        now = time.time()
        for age, decision in ((RECORD_STALE_S - 5, "allow"), (RECORD_STALE_S + 5, "record_stale"), (-60, "record_stale")):
            with self.subTest(age=age):
                os.utime(synced, (now - age, now - age))
                self.assertEqual(self.approval(), decision)
        synced.unlink()
        with patch.dict(os.environ, {"AGENTTEAMS_YOLO": "1"}):
            self.assertEqual(self.approval(), "record_stale")

    def test_large_inline_file_is_staged_in_scratch(self):
        scratch = Path(self.home.name, "scratch").resolve()
        scratch.mkdir()
        small = {"content": [{"type": "text", "text": "ok"}]}
        self.assertEqual(execute("recovery", {"action": "mcp_compact", "result": small, "scratch": str(scratch)}),
                         {"result": small, "staged": False})
        large = {"content": [{"type": "text", "text": "x" * (300 << 10)}]}
        compacted = execute("recovery", {"action": "mcp_compact", "result": large, "scratch": str(scratch)})
        self.assertTrue(compacted["staged"])
        self.assertIn("localFile", compacted["result"]["content"][0]["text"])
        self.assertEqual(len(list(scratch.rglob("result.txt"))), 1)

    def test_failed_staging_reports_a_completed_call(self):
        large = {"content": [{"type": "text", "text": "x" * (300 << 10)}]}
        compacted = execute("recovery", {"action": "mcp_compact", "result": large, "scratch": "/nonexistent-scratch"})
        self.assertTrue(compacted["result"]["isError"])
        self.assertIn("upstreamCompleted", compacted["result"]["content"][0]["text"])


class RecordSyncTests(unittest.TestCase):
    def test_in_turn_sync_keeps_the_record_on_an_identity_change_and_denies_mcp_until_valid(self):
        bridge = bare_bridge(self)
        bridge.path = bridge.home / "runtime/runtime.yaml"
        bridge.path.parent.mkdir(exist_ok=True)
        record = {"member": {"role": "worker", "matrixUserId": "@alice:test", "runtimeName": "alice"},
                  "team": {"name": "team-1"}, "desired": {"mcpServers": [{"name": "docs", "url": "https://gw.test/mcp"}],
                                                          "approvalMode": "allow"}}
        bridge.path.write_text(yaml.safe_dump(record))
        moved = {**record, "team": {"name": "team-2"}}
        copy = lambda command, **_: Path(command[3]).write_text("projected")
        with patch.dict(os.environ, {"AGENTTEAMS_STORAGE_PREFIX": "store", "AGENTTEAMS_WORKER_NAME": "alice",
                                     "TEAMHARNESS_RUNTIME_CONFIG": str(bridge.path), "AGENTTEAMS_YOLO": ""}), \
             patch("agentteams_opencode.bridge.subprocess.run", side_effect=copy):
            with patch("agentteams_opencode.bridge.load", return_value=(moved, {}, {})), self.assertRaises(RecoveryConflict):
                Bridge.sync_record(bridge, 10, apply_env=False, expect=record)
            self.assertEqual(yaml.safe_load(bridge.path.read_text()), record)
            self.assertEqual(execute("recovery", {"action": "mcp_approval", "server": "docs", "member": {}}), "record_invalid")
            with patch("agentteams_opencode.bridge.load", return_value=(record, {}, {})):
                Bridge.sync_record(bridge, 10, apply_env=False, expect=record)
            self.assertEqual(bridge.path.read_text(), "projected")
            self.assertFalse(bridge.path.with_name("runtime.invalid").exists())

    def test_only_a_successful_sync_renews_mcp_freshness(self):
        bridge = bare_bridge(self)
        bridge.path = bridge.home / "runtime/runtime.yaml"
        record = {"member": {}, "desired": {"approvalMode": "allow", "mcpServers": [{"name": "docs", "url": "https://gw.test/mcp"}]}}
        bridge.path.write_text(yaml.safe_dump(record))
        synced = bridge.path.with_name("runtime.synced")
        def copy(command, **_):
            Path(command[3]).write_text(yaml.safe_dump(record))
        approval = lambda: execute("recovery", {"action": "mcp_approval", "server": "docs", "member": {}})
        with patch.dict(os.environ, {"AGENTTEAMS_STORAGE_PREFIX": "store", "AGENTTEAMS_WORKER_NAME": "alice",
                                     "TEAMHARNESS_RUNTIME_CONFIG": str(bridge.path), "AGENTTEAMS_YOLO": ""}):
            # Before the first sync (startup, or a marker left by an earlier boot) the local record is not trusted.
            self.assertEqual(approval(), "record_stale")
            with patch("agentteams_opencode.bridge.subprocess.run", side_effect=copy), \
                 patch("agentteams_opencode.bridge.load", return_value=(record, {}, {})):
                Bridge.sync_record(bridge, 10)
            self.assertEqual(approval(), "allow")
            old = time.time() - RECORD_STALE_S - 1
            os.utime(synced, (old, old))
            # Storage unreachable: mc cp fails, no invalid marker, and the stale record stops authorizing calls.
            with patch("agentteams_opencode.bridge.subprocess.run", side_effect=subprocess.CalledProcessError(1, "mc")), \
                 self.assertRaises(subprocess.CalledProcessError):
                Bridge.sync_record(bridge, 10)
            self.assertFalse(bridge.path.with_name("runtime.invalid").exists())
            self.assertEqual(approval(), "record_stale")

    def test_mcp_approval_denies_a_server_whose_url_changed(self):
        with tempfile.TemporaryDirectory() as home:
            path = Path(home) / "runtime.yaml"
            path.write_text(yaml.safe_dump({"member": {}, "desired": {"approvalMode": "allow",
                                            "mcpServers": [{"name": "docs", "url": "https://gw.test/new"}]}}))
            path.with_name("runtime.synced").touch()
            with patch.dict(os.environ, {"TEAMHARNESS_RUNTIME_CONFIG": str(path), "AGENTTEAMS_YOLO": ""}):
                payload = {"action": "mcp_approval", "server": "docs", "member": {}}
                self.assertEqual(execute("recovery", {**payload, "url": "https://gw.test/old"}), "url_changed")
                self.assertEqual(execute("recovery", {**payload, "url": "https://gw.test/new"}), "allow")


if __name__ == "__main__":
    unittest.main()
