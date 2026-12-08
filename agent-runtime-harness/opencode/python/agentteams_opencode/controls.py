"""Advertise one native OpenCode run and route its authorized Matrix controls.

Core's GroupRun authorizes, claims and acknowledges each control. This module
only applies claimed controls to the driver and settles them from its result.
"""
from importlib.util import find_spec
import json
import socket
import time

from runtime_observability import event as log

RETRY_START_S = 2
RETRY_START_MAX_S = 60


class ControlRejected(RuntimeError):
    """The driver answered with an error; retrying the same request will not help."""


def native_control(path, request):
    """Send one request to the running driver. None: the driver is not listening."""
    try:
        with socket.socket(socket.AF_UNIX) as connection:
            connection.settimeout(5)
            connection.connect(path)
            connection.sendall((json.dumps(request, ensure_ascii=False) + "\n").encode())
            response = b""
            while not response.endswith(b"\n"):
                chunk = connection.recv(65536)
                if not chunk:
                    return None
                response += chunk
    except (FileNotFoundError, ConnectionRefusedError):
        return None
    result = json.loads(response)
    if result.get("error"):
        raise ControlRejected(str(result["error"]))
    return result


class RunControls:
    def __init__(self, client, room, sender, run_id, *, task=None, start=None):
        self.client, self.room, self.sender, self.run_id, self.task = client, room, sender, run_id, task
        self.start = start or self._start
        self.group = self.stop = None
        self.pending, self.steering = [], {}
        self.next_start, self.retry_s = 0.0, RETRY_START_S

    def _start(self):
        if not find_spec("group_matrix"):
            return None
        from group_matrix import GroupRun
        return GroupRun.start("opencode", self.room, self.sender, self.run_id, task=self.task,
                              request=lambda *args: self.client.request(*args, timeout=5))

    def poll(self, steer):
        """Return True once an authorized stop is claimed for this run."""
        if not self.group and time.monotonic() >= self.next_start:
            # Task runs retry with backoff until Core admits the execution; message runs try once.
            self.next_start = time.monotonic() + self.retry_s if self.task else float("inf")
            self.retry_s = min(self.retry_s * 2, RETRY_START_MAX_S)
            self.group = self.start()
        if not self.group:
            return False
        received = self.group.poll()
        for control in received:
            log("control.received", kind=control.get("action"), run_id=self.run_id, event_id=control.get("event_id"))
        self.pending.extend(received)
        for control in list(self.steering.values()):
            self.settle_steer(control, self.apply(steer, control))
        if not self.stop:
            self.stop = next((control for control in self.pending if control["action"] == "stop"), None)
        if self.stop:
            # A stop takes priority over queued steers.
            for control in self.pending:
                if control is not self.stop:
                    self.settle(control, "rejected", "run_ending")
            self.pending.clear()
            return True
        while self.pending:
            control = self.pending[0]
            state = self.apply(steer, control)
            if state is None:
                break
            self.pending.pop(0)
            self.settle_steer(control, state)
        return False

    @staticmethod
    def apply(steer, control):
        try:
            return steer(control)
        except ControlRejected:
            return "error"

    def settle_steer(self, control, state):
        # None: the driver is not listening; keep it for close() to settle from the result.
        if state in {None, "queued"}:
            self.steering[control["event_id"]] = control
            return
        self.steering.pop(control["event_id"], None)
        if state == "delivered":
            self.settle(control, "accepted")
        elif state == "rejected":
            self.settle(control, "rejected", "run_ended")
        elif state == "error":
            self.settle(control, "rejected", "native_control_rejected")

    def settle(self, control, outcome, reason=""):
        self.group.settle(control, outcome, *([reason] if reason else []))
        log("control.settled", kind=control.get("action"), run_id=self.run_id, event_id=control.get("event_id"),
            outcome=outcome, reason=reason)

    def close(self, status, steers=None, *, stopped=False, stop_reason=""):
        if not self.group:
            return
        steers = steers or {}
        for event_id, control in self.steering.items():
            if steers.get(event_id) == "delivered":
                self.settle(control, "accepted")
            else:
                self.settle(control, "rejected", "run_ended")
        for control in self.pending:
            self.settle(control, "rejected", "run_ended")
        if self.stop:
            if stopped:
                self.settle(self.stop, "stopped")
            else:
                self.settle(self.stop, "rejected", stop_reason or "run_ended")
        self.group.close(status)
