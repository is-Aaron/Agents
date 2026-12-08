"""Consume the Worker contract without writing desired or native secrets back."""
import hashlib
import os
from pathlib import Path
import re
import sys
from urllib.parse import urlsplit
import yaml

RECORD_SYNC_S = 30
# Markers next to runtime.yaml. Invalid: the projected record failed validation.
# Synced: its mtime is the last successful sync; MCP calls are denied once it is older than RECORD_STALE_S.
INVALID_RECORD = "runtime.invalid"
SYNCED_RECORD = "runtime.synced"
RECORD_STALE_S = 2 * RECORD_SYNC_S


def load(path, apply_env=True):
    from worker_runtime_config import project
    record = yaml.safe_load(Path(path).read_text())
    if not isinstance(record, dict) or not isinstance(record.get("member"), dict):
        raise ValueError("Worker record must be a mapping with a member")
    worker = os.environ["AGENTTEAMS_WORKER_NAME"]
    projection = project(record, "opencode", worker)
    role = record["member"]["role"]
    role = {"team_leader": "leader", "standalone": "worker"}.get(role, role)
    if role not in {"worker", "leader"}:
        raise ValueError("OpenCode supports Worker and Leader roles; Manager is not implemented")
    if ((record.get("matrix") or {}).get("transport") or {}).get("encryption") is True:
        raise ValueError("OpenCode requires unencrypted Matrix rooms")
    servers = mcp_servers(record.get("desired", {}).get("mcpServers") or [])
    if apply_env:
        os.environ["AGENTTEAMS_AGENT_ROLE"] = role
        if record.get("team", {}).get("name"):
            os.environ["AGENTTEAMS_TEAM_NAME"] = record["team"]["name"]
    provider = projection["models"]["providers"]["agentteams-gateway"]
    return record, projection["channels"]["matrix"], {
        "role": role, "team": record.get("team", {}).get("name"),
        "model": provider["models"][0]["id"], "baseURL": provider["baseUrl"], "apiKey": provider["apiKey"],
        "mcpServers": servers,
        "member": {key: record["member"][key] for key in ("runtime", "runtimeName") if record["member"].get(key)},
    }


def mcp_namespace(name):
    """Native tool prefix. Tool names are "<namespace>_<tool>", so it has no "_" or "."."""
    if re.fullmatch(r"[A-Za-z0-9-]{1,32}", name):
        return name
    return "m" + hashlib.sha256(name.encode()).hexdigest()[:16]


def valid_url(url):
    try:
        address = urlsplit(url)
        address.port
    except ValueError:
        return False
    return (address.scheme in {"http", "https"} and bool(address.hostname) and not address.username
            and not address.password and not any(char.isspace() for char in address.netloc))


_reported = set()


def mcp_servers(assigned):
    """Usable MCP servers. An invalid entry is skipped so the rest of the Worker still starts."""
    servers = []
    for server in assigned if isinstance(assigned, list) else []:
        server = server if isinstance(server, dict) else {}
        name, url = str(server.get("name") or ""), str(server.get("url") or "")
        transport = server.get("transport") or "http"
        namespace = mcp_namespace(name)
        if (not name or name == "agentteams" or any(namespace == item["namespace"] or name == item["name"] for item in servers)
                or not valid_url(url) or transport not in {"http", "sse"}):
            if name not in _reported:
                # Once per process: the record is re-read on every poll.
                _reported.add(name)
                print(f"OpenCode skipped an invalid MCP server entry: {name[:40]!r}", file=sys.stderr)
            continue
        servers.append({"name": name, "namespace": namespace, "url": url, "transport": transport})
    return servers
