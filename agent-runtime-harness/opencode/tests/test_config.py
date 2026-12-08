from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import yaml
from agentteams_opencode.config import load


class ConfigTests(unittest.TestCase):
    def record(self, role="worker"):
        return {"apiVersion": "agentteams.io/v1beta1", "kind": "MemberRuntimeConfig",
                "member": {"runtime": "opencode", "runtimeName": "alice", "role": role,
                           "matrixUserId": "@alice:test"},
                "team": {"name": "team-1"}, "storage": {"memberPrefix": "agents/alice"},
                "matrix": {"transport": {"homeserver": "https://matrix.test"}},
                "desired": {"model": {"model": "fixture", "gatewayUrl": "https://gateway.test"}}}

    def test_worker_and_leader_use_projected_role_and_current_credentials(self):
        for role in ("worker", "team_leader"):
            with self.subTest(role=role), tempfile.TemporaryDirectory() as directory, patch.dict("os.environ", {
                "AGENTTEAMS_WORKER_NAME": "alice", "AGENTTEAMS_WORKER_MATRIX_TOKEN": "matrix-fixture",
                "AGENTTEAMS_WORKER_GATEWAY_KEY": "gateway-fixture"}):
                path = Path(directory) / "runtime.yaml"
                path.write_text(yaml.safe_dump(self.record(role)))
                _, matrix, native = load(path)
                self.assertEqual(matrix["userId"], "@alice:test")
                self.assertEqual(native["baseURL"], "https://gateway.test/v1")
                self.assertEqual(native["role"], "leader" if role == "team_leader" else "worker")

    def test_does_not_advertise_manager_support(self):
        with tempfile.TemporaryDirectory() as directory, patch.dict("os.environ", {
            "AGENTTEAMS_WORKER_NAME": "alice", "AGENTTEAMS_WORKER_MATRIX_TOKEN": "matrix-fixture",
            "AGENTTEAMS_WORKER_GATEWAY_KEY": "gateway-fixture"}):
            path = Path(directory) / "runtime.yaml"
            path.write_text(yaml.safe_dump(self.record("manager")))
            with self.assertRaisesRegex(ValueError, "Manager is not implemented"):
                load(path)

    def test_rejects_encrypted_matrix_transport(self):
        record = self.record()
        record["matrix"]["transport"]["encryption"] = True
        with tempfile.TemporaryDirectory() as directory, patch.dict("os.environ", {
            "AGENTTEAMS_WORKER_NAME": "alice", "AGENTTEAMS_WORKER_MATRIX_TOKEN": "matrix-fixture",
            "AGENTTEAMS_WORKER_GATEWAY_KEY": "gateway-fixture"}):
            path = Path(directory) / "runtime.yaml"
            path.write_text(yaml.safe_dump(record))
            with self.assertRaisesRegex(ValueError, "unencrypted"):
                load(path)

    def test_projects_valid_mcp_servers_and_skips_invalid_entries(self):
        record = self.record()
        valid = [{"name": "files", "url": "https://gateway.test/mcp-servers/files/mcp",
                  "approvals": {"tools": "*", "mode": "allow"}},
                 {"name": "docs", "url": "https://gateway.test/docs/sse", "transport": "sse"}]
        invalid = [{"name": "", "url": "https://x.test"}, {"name": "x", "url": "https://x.test", "transport": "ws"},
                   {"name": "agentteams", "url": "https://x.test"}, "not-a-mapping", {"name": 7, "url": 8},
                   {"name": "p", "url": "https://x.test:99999/mcp"}, {"name": "q", "url": "https://x .test/mcp"},
                   {"name": "docs", "url": "https://x.test"}, {"name": "y", "url": "file:///etc/passwd"},
                   {"name": "z", "url": "https://user:secret@x.test/mcp"}]
        record["desired"]["mcpServers"] = valid + invalid
        with tempfile.TemporaryDirectory() as directory, patch.dict("os.environ", {
            "AGENTTEAMS_WORKER_NAME": "alice", "AGENTTEAMS_WORKER_MATRIX_TOKEN": "matrix-fixture",
            "AGENTTEAMS_WORKER_GATEWAY_KEY": "gateway-fixture"}):
            path = Path(directory) / "runtime.yaml"
            path.write_text(yaml.safe_dump(record))
            with patch("sys.stderr"):
                _, _, native = load(path)
            self.assertEqual(native["mcpServers"], [
                {"name": "files", "namespace": "files", "url": "https://gateway.test/mcp-servers/files/mcp", "transport": "http"},
                {"name": "docs", "namespace": "docs", "url": "https://gateway.test/docs/sse", "transport": "sse"}])
            self.assertEqual(native["member"], {"runtime": "opencode", "runtimeName": "alice"})

    def test_core_valid_server_names_get_a_native_namespace(self):
        from agentteams_opencode.config import mcp_servers
        long, dotted = "a" * 40, "github.com"
        servers = mcp_servers([{"name": long, "url": "https://gw.test/a"}, {"name": dotted, "url": "https://gw.test/b",
                               "transport": None}, {"name": "my_server", "url": "https://gw.test/c"}])
        self.assertEqual([server["name"] for server in servers], [long, dotted, "my_server"])
        for server in servers:
            self.assertRegex(server["namespace"], r"^m[0-9a-f]{16}$")
        self.assertEqual(servers[1]["transport"], "http")


if __name__ == "__main__":
    unittest.main()
