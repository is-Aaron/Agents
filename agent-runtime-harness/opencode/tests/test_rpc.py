import contextlib
import io
import json
import os
from pathlib import Path
import unittest
from unittest.mock import patch

from agentteams_opencode import rpc

PLUGIN_DIR = str(Path(__file__).resolve().parents[3] / "plugins/teamharness")


class RpcErrorTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.dict(os.environ, {"AGENTTEAMS_PLUGIN_DIR": PLUGIN_DIR}))

    def call(self, request):
        output = io.StringIO()
        with patch("sys.stdin", io.StringIO(json.dumps(request))), contextlib.redirect_stdout(output):
            code = rpc.main()
        return code, json.loads(output.getvalue())

    def test_core_task_validation_reaches_the_model_with_its_message(self):
        code, reply = self.call({"method": "task", "payload": {"operation": "task", "context": {"role": "leader"},
                                                               "arguments": {"action": "plan", "taskId": "node-1"}}})
        self.assertEqual(code, 1)
        self.assertEqual(reply, {"error": "NativeTaskValidationError",
                                 "message": "task plan does not match the admitted handoff"})

    def test_validation_message_is_capped_and_redacted(self):
        error = rpc.common("task_native").NativeTaskValidationError("secret-gateway-value " + "x" * 2000)
        with patch.dict(os.environ, {"AGENTTEAMS_WORKER_GATEWAY_KEY": "secret-gateway-value"}):
            reply = rpc.failure(error)
        self.assertEqual(len(reply["message"]), rpc.MESSAGE_LIMIT)
        self.assertNotIn("secret-gateway-value", json.dumps(reply))
        self.assertEqual(reply["error"], "NativeTaskValidationError")
        self.assertTrue(reply["message"].startswith("[REDACTED]"))

    def test_other_errors_keep_only_their_class_name(self):
        rpc.common("task_native")
        class NativeTaskValidationError(ValueError):
            pass
        for error in (ValueError("/root/agents/alice token=abc"), KeyError("apiKey"), NativeTaskValidationError("spoofed")):
            with self.subTest(error=type(error).__name__):
                self.assertEqual(rpc.failure(error), {"error": type(error).__name__})
        code, reply = self.call({"method": "recovery", "payload": {"action": "unknown"}})
        self.assertEqual((code, reply), (1, {"error": "RecoveryConflict"}))


if __name__ == "__main__":
    unittest.main()
