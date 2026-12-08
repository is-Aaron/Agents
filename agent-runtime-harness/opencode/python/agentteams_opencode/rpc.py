"""Private stdin bridge to version-pinned Core assets. stdout is JSON only."""
import json
import os
from pathlib import Path
import sys


def common(name):
    root = os.environ["AGENTTEAMS_PLUGIN_DIR"]
    if root not in sys.path:
        sys.path.insert(0, root)
    import importlib
    return importlib.import_module("mcp.common." + name)


def execute(method, payload):
    if method == "task":
        return common("task_native").invoke(payload)
    if method != "recovery":
        raise ValueError("Unknown native bridge")
    if payload.get("action") in {"persist_outputs", "restore_outputs"}:
        from task_recovery import Recovery
        from . import files
        operation = files.persist if payload["action"] == "persist_outputs" else files.restore
        return operation(payload, Recovery(device_delivery=True))
    if payload.get("action") == "mcp_approval":
        return mcp_approval(payload["server"], payload.get("member") or {}, payload.get("url"))
    if payload.get("action") == "mcp_compact":
        from mcp_local_files import compact_result
        message = {"result": payload["result"]}
        projected = compact_result(message, payload.get("scratch"))
        return {"result": projected["result"], "staged": projected is not message}
    if payload.get("action") == "write_path":
        # Patch has multiple destinations. It is not enabled until each one
        # can be validated against the same public path checker.
        return not payload.get("patch") and common("task_context").task_write_path_allowed(
            payload.get("path"), payload["output"], payload["scratch"])
    from task_recovery_rpc import execute as recovery_execute
    return recovery_execute({**payload, "runtime": "opencode", "device_delivery": True})


def mcp_approval(server, member, url=None):
    """The current decision for one call: allow, ask, None (unset), unassigned, url_changed, member_changed,
    record_invalid or record_stale."""
    import time
    import yaml
    from runtime_control import mcp_approval as resolve
    from .config import INVALID_RECORD, RECORD_STALE_S, SYNCED_RECORD
    path = Path(os.getenv("TEAMHARNESS_RUNTIME_CONFIG") or os.path.join(os.environ["AGENTTEAMS_WORKER_HOME"], "runtime/runtime.yaml"))
    if path.with_name(INVALID_RECORD).exists():
        return "record_invalid"
    # A failed sync leaves the last record in place; a revoked server must not stay callable from it.
    try:
        synced = path.with_name(SYNCED_RECORD).stat().st_mtime
    except FileNotFoundError:
        return "record_stale"
    if not 0 <= time.time() - synced <= RECORD_STALE_S:
        return "record_stale"
    current = yaml.safe_load(path.read_text())
    actual = current.get("member") or {}
    if any(value != actual.get(key) for key, value in member.items()):
        return "member_changed"
    assigned = next((item for item in (current.get("desired") or {}).get("mcpServers") or [] if item.get("name") == server), None)
    if assigned is None:
        return "unassigned"
    if url and assigned.get("url") != url:
        return "url_changed"
    if os.getenv("AGENTTEAMS_YOLO", "").lower() in {"1", "true"}:
        return "allow"
    return resolve(current, server)


MESSAGE_LIMIT = 1000


def failure(error):
    """The error reply: the class name only, except for Core's model-facing Task validation messages."""
    name = type(error).__name__
    native = sys.modules.get("mcp.common.task_native")
    if native is None or not isinstance(error, native.NativeTaskValidationError):
        # No token, model prompt, command line or request body in diagnostics.
        return {"error": name}
    # Core raises this for a Task operation it rejected before any CLI/API call; its text tells the model what to fix.
    from runtime_observability import redact
    message = redact(str(error))[:MESSAGE_LIMIT]
    # The driver shows the model "<error>: <message>".
    return {"error": name, "message": message}


def main():
    try:
        request = json.load(sys.stdin)
        print(json.dumps({"value": execute(request["method"], request["payload"])}, default=str))
    except Exception as error:
        print(json.dumps(failure(error), ensure_ascii=False))
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
