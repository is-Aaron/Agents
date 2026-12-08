"""Shared fixtures for bridge tests."""
from pathlib import Path
import tempfile
import threading
from unittest.mock import Mock

from agentteams_opencode.bridge import Bridge


def bare_bridge(test):
    """A Bridge without startup I/O; Core and Matrix clients are mocks."""
    bridge = Bridge.__new__(Bridge)
    bridge.client, bridge.recovery, bridge.matrix, bridge.receiver = Mock(), Mock(), Mock(), Mock()
    bridge.recovery.process = "process"
    bridge.own, bridge.record = "@alice:test", {}
    bridge.attempted, bridge.released = set(), set()
    bridge.pending_release, bridge.stop_retry_at, bridge.reported = {}, {}, set()
    bridge.record_sync, bridge.synced_at, bridge.next_prune = None, 0.0, float("inf")
    bridge.joined, bridge.unjoined = {"!task:test", "!room:test"}, set()
    bridge.spawn = lambda target: target()
    bridge.stop = threading.Event()
    bridge.home = Path(test.enterContext(tempfile.TemporaryDirectory()))
    bridge.workspace = bridge.home / "workspace"
    (bridge.home / "runtime").mkdir()
    return bridge


def task_record(**execution):
    return {"task_id": "node-1", "main_task_id": "main-1", "task_plan_id": "plan-1", "notifyTxn": "assignment-1",
            "room_id": "!task:test", "status": "in_progress", "execution": {
                "generation": 1, "instance_id": "instance", "process_id": "process", "state": "active",
                "runtime": "opencode", **execution}}
