import json
import os
from pathlib import Path
import shutil
import tempfile
import time
import unittest
from unittest.mock import Mock, call, patch

import yaml

from agentteams_opencode.bridge import Bridge, NativeTurnFailed, TaskSupplements
from agentteams_opencode.controls import ControlRejected, RunControls
from task_recovery import RecoveryConflict, RecoveryUnavailable
from worker_matrix_state import matrix_event_key
from support import bare_bridge, task_record

STEER = {"action": "steer", "run_id": "run", "body": "Use the new data", "key": "steer-key", "event_id": "$steer",
         "sender": "@human:test"}
STOP = {"action": "stop", "run_id": "run", "body": "", "key": "stop-key", "event_id": "$stop", "sender": "@human:test"}


def group(*polls):
    run = Mock()
    run.poll.side_effect = [*polls, *([[]] * 50)]
    run.scope = {"task": {"task_id": "node-1"}, "room": "!task:test"}
    return run


def controls_for(run, **kwargs):
    return RunControls(Mock(), "!room:test", "@human:test", "run", start=lambda: run, **kwargs)


class RunControlTests(unittest.TestCase):
    def test_steer_is_accepted_only_after_native_delivery(self):
        run = group([STEER])
        controls = controls_for(run)
        steer = Mock(side_effect=["queued", "queued", "delivered"])
        controls.poll(steer)
        controls.poll(steer)
        run.settle.assert_not_called()
        controls.poll(steer)
        run.settle.assert_called_once_with(STEER, "accepted")

    def test_stop_takes_priority_and_late_controls_are_rejected(self):
        late = {**STEER, "event_id": "$late", "key": "late-key"}
        run = group([STEER, STOP], [late])
        controls = controls_for(run)
        steer = Mock(return_value="queued")
        self.assertTrue(controls.poll(steer))
        steer.assert_not_called()
        self.assertTrue(controls.poll(steer))
        self.assertEqual([c.args for c in run.settle.call_args_list],
                         [(STEER, "rejected", "run_ending"), (late, "rejected", "run_ending")])
        controls.close("stopped", stopped=True)
        self.assertEqual(run.settle.call_args.args, (STOP, "stopped"))
        run.close.assert_called_once_with("stopped")

    def test_driver_error_rejects_the_control_instead_of_blocking_the_queue(self):
        run = group([STEER, {**STEER, "event_id": "$next", "key": "next"}])
        controls = controls_for(run)
        steer = Mock(side_effect=[ControlRejected("RequestTooLarge"), "delivered"])
        controls.poll(steer)
        self.assertEqual(run.settle.call_args_list[0].args, (STEER, "rejected", "native_control_rejected"))
        self.assertEqual(run.settle.call_args_list[1].args[1], "accepted")

    def test_controls_are_logged_when_received_and_settled_without_bodies(self):
        run = group([STEER, STOP])
        controls = controls_for(run)
        with patch("agentteams_opencode.controls.log") as log:
            controls.poll(Mock())
            controls.close("stopped", stopped=True)
        events = [(c.args[0], c.kwargs.get("kind"), c.kwargs.get("outcome")) for c in log.call_args_list]
        self.assertEqual(events, [("control.received", "steer", None), ("control.received", "stop", None),
                                  ("control.settled", "steer", "rejected"), ("control.settled", "stop", "stopped")])
        self.assertTrue(all(c.kwargs["run_id"] == "run" for c in log.call_args_list))
        self.assertEqual(log.call_args_list[2].kwargs["reason"], "run_ending")
        self.assertNotIn(STEER["body"], repr(log.call_args_list))

    def test_driver_not_listening_keeps_the_control_pending(self):
        run = group([STEER])
        controls = controls_for(run)
        controls.poll(Mock(return_value=None))
        self.assertEqual(controls.pending, [STEER])
        run.settle.assert_not_called()

    def test_queued_steer_survives_a_closed_driver_and_settles_from_the_result(self):
        run = group([STEER])
        controls = controls_for(run)
        controls.poll(Mock(return_value="queued"))
        controls.poll(Mock(return_value=None))
        controls.close("completed", {"$steer": "delivered"})
        run.settle.assert_called_once_with(STEER, "accepted")

    def test_unconfirmed_steers_are_rejected_when_the_run_ends(self):
        run = group([STEER])
        controls = controls_for(run)
        controls.poll(Mock(return_value="queued"))
        controls.close("completed", {"$steer": "queued"})
        run.settle.assert_called_once_with(STEER, "rejected", "run_ended")
        run.close.assert_called_once_with("completed")

    def test_message_runs_advertise_once_and_task_runs_retry(self):
        for task, attempts in ((None, 1), ({"task_id": "node-1"}, 2)):
            with self.subTest(task=bool(task)):
                start = Mock(return_value=None)
                controls = RunControls(Mock(), "!room:test", "@human:test", "run", task=task, start=start)
                clock = [0.0]
                with patch("agentteams_opencode.controls.time.monotonic", side_effect=lambda: clock[0]):
                    controls.poll(Mock())
                    clock[0] = 3
                    controls.poll(Mock())
                self.assertEqual(start.call_count, attempts)


class TaskTests(unittest.TestCase):
    def setUp(self):
        self.bridge = bare_bridge(self)
        self.task = task_record()
        self.bridge.recovery.claim.return_value = {"task": self.task, "spec": "Execute"}
        self.snapshot = {"tasks": [{"task": self.task, "team_id": "team-1"}]}

    def run_tasks(self, run=None, native=None, **patches):
        self.bridge.run_native = Mock(side_effect=native) if native else Mock(
            return_value={"answer": "done", "phaseComplete": False, "steers": {}})
        with patch("agentteams_opencode.controls.RunControls._start", return_value=run), \
             patch("agentteams_opencode.bridge.TaskSupplements"):
            self.bridge.tasks(self.snapshot, [])

    def stop_native(self, *args, controls):
        self.assertTrue(controls(Mock()))
        return {"answer": "", "phaseComplete": False, "stopped": True, "steers": {}}

    def test_authorized_stop_reports_blocked_and_clears_the_ledger(self):
        run = group([STOP])
        with patch("task_recovery_rpc.execute", return_value=True) as execute:
            self.run_tasks(run, self.stop_native)
        self.assertEqual(execute.call_args.args[0]["action"], "matrix.group.task_stop")
        self.assertFalse(self.bridge.task_stop_pending(self.task, "team-1"))
        self.bridge.recovery.prepare_reply.assert_not_called()
        self.assertEqual(run.settle.call_args.args, (STOP, "stopped"))
        run.close.assert_called_once_with("stopped")

    def test_stop_is_recorded_before_the_native_interrupt(self):
        run = group([STOP])
        seen = []
        def native(*args, controls):
            controls(Mock())
            seen.append(self.bridge.task_stop_pending(self.task, "team-1"))
            return {"stopped": True, "steers": {}}
        with patch("task_recovery_rpc.execute", return_value=False):
            self.run_tasks(run, native)
        self.assertEqual(seen, [True])
        self.assertTrue(self.bridge.task_stop_pending(self.task, "team-1"))
        self.assertEqual(run.settle.call_args.args, (STOP, "rejected", "task_report_unconfirmed"))
        self.bridge.recovery.release_failed_turn.assert_not_called()

    def test_stop_that_arrived_after_completion_clears_the_ledger_and_replies(self):
        run = group([STOP])
        self.bridge.recovery.prepare_reply.return_value = ({"execution": self.task["execution"]}, "done")
        self.bridge.deliver = Mock()
        def native(*args, controls):
            controls(Mock())
            return {"answer": "done", "phaseComplete": False, "stopped": False, "steers": {}}
        self.run_tasks(run, native)
        self.assertFalse(self.bridge.task_stop_pending(self.task, "team-1"))
        self.bridge.deliver.assert_called_once()
        self.assertEqual(run.settle.call_args.args, (STOP, "rejected", "run_ended"))

    def test_display_text_is_the_task_reply(self):
        self.bridge.recovery.prepare_reply.return_value = ({"execution": self.task["execution"]}, "summary")
        self.bridge.deliver = Mock()
        self.run_tasks(native=lambda *a, controls: {"answer": "model", "displayText": "summary", "phaseComplete": True})
        self.assertEqual(self.bridge.recovery.prepare_reply.call_args.args[2], "summary")

    def test_only_a_retryable_native_failure_is_released_once(self):
        self.bridge.recovery.release_failed_turn.return_value = True
        cases = [(RuntimeError("bug"), 0), (NativeTurnFailed({"retryable": False}), 0),
                 (RecoveryConflict("replaced"), 0), (NativeTurnFailed({"retryable": True}), 1)]
        for generation, (error, releases) in enumerate(cases, 1):
            self.task["execution"]["generation"] = generation
            self.bridge.recovery.release_failed_turn.reset_mock()
            def native(*args, controls, error=error):
                raise error
            with self.subTest(error=error):
                self.run_tasks(native=native)
                self.assertEqual(self.bridge.recovery.release_failed_turn.call_count, releases)
        self.task["execution"]["generation"] = 9
        self.run_tasks(native=lambda *a, controls: (_ for _ in ()).throw(NativeTurnFailed({"retryable": True})))
        self.bridge.recovery.release_failed_turn.assert_called_once()

    def test_lost_release_response_is_retried_on_the_next_scan(self):
        self.bridge.recovery.release_failed_turn.side_effect = [RecoveryUnavailable("lost"), True]
        self.run_tasks(native=lambda *a, controls: (_ for _ in ()).throw(NativeTurnFailed({"retryable": True})))
        self.assertIn(("team-1", "node-1"), self.bridge.pending_release)
        self.run_tasks()
        self.assertEqual(self.bridge.recovery.release_failed_turn.call_count, 2)
        self.assertEqual(self.bridge.pending_release, {})

    def test_restart_finishes_an_unreported_stop_for_the_same_assignment_only(self):
        self.bridge.task_stop_pending(self.task, "team-1", True)
        with patch.object(Bridge, "submit_blocked", return_value=True) as submit:
            self.run_tasks()
        submit.assert_called_once()
        self.bridge.run_native.assert_not_called()
        self.assertFalse(self.bridge.task_stop_pending(self.task, "team-1"))
        self.bridge.task_stop_pending({**self.task, "notifyTxn": "old-assignment"}, "team-1", True)
        with patch.object(Bridge, "submit_blocked") as submit:
            self.run_tasks()
        submit.assert_not_called()
        self.bridge.run_native.assert_called_once()

    def test_restart_stop_report_retries_a_retryable_failure_but_not_a_refusal(self):
        for result, attempts in ((None, 2), (False, 1)):
            with self.subTest(result=result):
                self.bridge.stop_retry_at.clear()
                self.bridge.task_stop_pending(self.task, "team-1", True)
                clock = [0.0]
                with patch.object(Bridge, "submit_blocked", return_value=result) as submit, \
                     patch("agentteams_opencode.bridge.time.monotonic", side_effect=lambda: clock[0]):
                    for step in (0, 10, 40):
                        clock[0] = step
                        self.run_tasks()
                self.assertEqual(submit.call_count, attempts)
                self.bridge.run_native.assert_not_called()
                self.assertTrue(self.bridge.task_stop_pending(self.task, "team-1"))

    def test_task_in_an_unjoined_room_waits_for_the_join(self):
        self.bridge.joined = set()
        self.run_tasks()
        self.bridge.run_native.assert_not_called()
        self.bridge.joined = {"!task:test"}
        self.run_tasks()
        self.bridge.run_native.assert_called_once()

    def test_task_without_an_assignment_id_is_never_a_pending_stop(self):
        del self.task["notifyTxn"]
        self.bridge.stop_ledger.write_text(json.dumps({"team-1/node-1": None}))
        self.assertFalse(self.bridge.task_stop_pending(self.task, "team-1"))

    def test_restart_stop_for_a_task_no_longer_in_progress_is_cleared(self):
        self.task["status"] = "submitted"
        self.bridge.task_stop_pending(self.task, "team-1", True)
        with patch.object(Bridge, "submit_blocked") as submit:
            self.run_tasks()
        submit.assert_not_called()
        self.assertFalse(self.bridge.task_stop_pending(self.task, "team-1"))

    def test_unknown_effect_is_reported_once(self):
        self.task["execution"].update(state="needs_verification", checkpoint={"operation": {
            "id": "op-1", "state": "started", "evidence": json.dumps([{"name": "shell"}])}})
        for refused in (True, False):
            with self.subTest(refused=refused), patch.object(Bridge, "submit_blocked", return_value=not refused) as submit:
                self.bridge.reported.clear()
                for _ in range(2):
                    self.run_tasks()
                submit.assert_called_once()
                self.assertIn("shell", submit.call_args.args[2])
        self.bridge.run_native.assert_not_called()

    def test_unknown_effect_after_a_failed_turn_in_this_process_is_reported(self):
        self.bridge.run_native = Mock(side_effect=NativeTurnFailed({"retryable": False}))
        with patch("agentteams_opencode.bridge.TaskSupplements"), \
             patch("agentteams_opencode.controls.RunControls._start", return_value=None):
            self.bridge.tasks(self.snapshot, [])
        self.task["execution"].update(state="needs_verification", checkpoint={"operation": {"id": "op", "state": "started"}})
        with patch.object(Bridge, "submit_blocked", return_value=True) as submit:
            self.bridge.tasks(self.snapshot, [])
        submit.assert_called_once()

    def test_retryable_blocker_refusal_is_retried(self):
        self.task["execution"].update(state="needs_verification", checkpoint={"operation": {"id": "op", "state": "started"}})
        results = iter([{"ok": False, "retryable": True}, {"ok": True, "task": {"resultStatus": "BLOCKED"}}])
        cli, receipts = Mock(), Mock()
        cli.run.side_effect = lambda arguments: next(results)
        receipts.task_receipt.return_value = {"id": "receipt"}
        with patch("agentteams_opencode.rpc.common", side_effect=lambda name: cli if name == "task_cli" else receipts):
            self.run_tasks()
            self.run_tasks()
            self.run_tasks()
        self.assertEqual(cli.run.call_count, 2)

    def test_unknown_effect_report_retries_a_lost_response(self):
        self.task["execution"].update(state="needs_verification", checkpoint={"operation": {"id": "op", "state": "started"}})
        with patch.object(Bridge, "submit_blocked", side_effect=[OSError("lost"), True]) as submit:
            self.run_tasks()
            self.run_tasks()
        self.assertEqual(submit.call_count, 2)

    def test_no_blocker_report_without_a_started_operation(self):
        self.task["execution"].update(state="needs_verification", checkpoint={"operation": {"id": "op", "state": "verified"}})
        with patch.object(Bridge, "submit_blocked") as submit:
            self.run_tasks()
        submit.assert_not_called()

    def test_retired_run_endings_are_sent_and_recorded(self):
        ending = {"room_id": "!task:test", "transaction": "retired-1", "content": {"body": "ended"}}
        self.bridge.client.send_content.return_value = "$sent"
        with patch("agentteams_opencode.bridge.retired_task_runs", return_value=[ending]), \
             patch("agentteams_opencode.bridge.retired_run_delivered") as delivered:
            self.run_tasks()
        self.bridge.client.send_content.assert_called_once_with("!task:test", {"body": "ended"}, "retired-1")
        delivered.assert_called_once_with("process", "retired-1", "$sent")

    def test_one_failed_task_does_not_block_the_next(self):
        other = task_record()
        other["task_id"] = "node-2"
        self.snapshot["tasks"].append({"task": other, "team_id": "team-1"})
        self.bridge.recovery.claim.side_effect = [RecoveryConflict("bad"), {"task": other, "spec": "Execute"}]
        self.run_tasks()
        self.bridge.run_native.assert_called_once()

    def test_task_without_public_protocol_is_skipped_without_raising(self):
        del self.task["task_plan_id"]
        self.run_tasks()
        self.run_tasks()
        self.bridge.run_native.assert_not_called()


class SupplementTests(unittest.TestCase):
    def setUp(self):
        self.bridge = bare_bridge(self)
        self.bridge.record = {"member": {"matrixUserId": "@alice:test"}, "team": {
            "name": "team-1", "leaderName": "lead",
            "members": [{"name": "lead", "role": "team_leader", "matrixUserId": "@lead:test"}]}}
        self.bridge.matrix.message_claim.return_value = {"recovery": "resume", "identity": {}}
        self.bridge.matrix.native_input.side_effect = lambda key: {"input": {"key": key}}
        self.supplements = TaskSupplements(self.bridge, {"task_id": "node-1", "team_id": "team-1", "room_id": "!task:test"})
        self.clock = [0.0]
        self.enterContext(patch("agentteams_opencode.bridge.time.monotonic", side_effect=lambda: self.clock[0]))
        self.retire = self.enterContext(patch("agentteams_opencode.bridge.retire_native_supplement"))

    def inputs(self, *rows):
        inputs = {"key-" + row["event_id"]: row for row in rows}
        self.bridge.receiver.poll.return_value = ({"state": {"pending": list(inputs)}}, {})
        self.bridge.matrix.input.side_effect = inputs.get

    @staticmethod
    def row(event_id, sender="@lead:test", body="Please also add totals", mentions=("@alice:test",), room="!task:test"):
        return {"room_id": room, "event_id": event_id, "intent": "message", "input": {"sender": sender,
                "content": {"body": body, "m.mentions": {"user_ids": list(mentions)}}}}

    def poll(self, steer, times=1):
        for _ in range(times):
            self.supplements.poll(steer)
            self.clock[0] += 2

    def test_only_an_addressed_leader_supplement_in_the_task_room_is_steered(self):
        self.inputs(self.row("$amend"), self.row("$human", sender="@human:test"),
                    self.row("$other", room="!other:test"), self.row("$unaddressed", mentions=()))
        steer = Mock(return_value="delivered")
        self.poll(steer)
        request = steer.call_args.args[0]
        self.assertEqual((request["event_id"], request["sender"], request["body"]),
                         ("$amend", "@lead:test", "Please also add totals"))
        self.assertEqual(request["snapshot"], {"input": {"key": "key-$amend"}})
        self.retire.assert_called_once_with(self.bridge.matrix, "key-$amend")
        self.assertEqual(self.bridge.matrix.message_claim.call_count, 1)

    def test_a_refreshed_input_is_retired_instead_of_steered_again(self):
        self.inputs(self.row("$amend"))
        self.bridge.handled_inputs(add=["key-$amend"])
        steer = Mock(return_value="delivered")
        with patch("agentteams_opencode.bridge.log"):
            self.poll(steer)
        steer.assert_not_called()
        self.bridge.matrix.message_cancel.assert_called_once()

    def test_supplements_are_logged_when_received_and_settled_without_bodies(self):
        self.supplements = TaskSupplements(self.bridge, {**self.supplements.task, "generation": 3})
        self.inputs(self.row("$amend"), self.row("$late"))
        with patch("agentteams_opencode.bridge.log") as log:
            self.poll(Mock(side_effect=["delivered", "rejected"]))
        events = [(c.args[0], c.kwargs["event_id"], c.kwargs.get("outcome")) for c in log.call_args_list]
        self.assertEqual(events, [("control.received", "$amend", None), ("control.settled", "$amend", "delivered"),
                                  ("control.received", "$late", None), ("control.settled", "$late", "rejected")])
        self.assertTrue(all(c.kwargs["kind"] == "supplement" and c.kwargs["run_id"] == "task:team-1:node-1:3"
                            for c in log.call_args_list))
        self.assertNotIn("Please also add totals", repr(log.call_args_list))
        # A supplement still queued when the turn ends continues as a follow-up.
        self.inputs(self.row("$queued"))
        self.supplements = TaskSupplements(self.bridge, self.supplements.task)
        with patch("agentteams_opencode.bridge.log") as log:
            self.poll(Mock(return_value="queued"))
            self.supplements.finish({})
        self.assertEqual(log.call_args_list[-1].kwargs["outcome"], "follow_up")

    def test_rejected_supplement_is_claimed_once_and_left_as_a_follow_up(self):
        self.inputs(self.row("$amend"))
        for result in ("rejected", ControlRejected("RequestTooLarge")):
            with self.subTest(result=result):
                self.bridge.matrix.message_claim.reset_mock()
                self.supplements = TaskSupplements(self.bridge, self.supplements.task)
                steer = Mock(side_effect=[result])
                self.poll(steer, 3)
                self.assertEqual(self.bridge.matrix.message_claim.call_count, 1)
                self.assertGreaterEqual(self.bridge.matrix.input.call_count, 1)
                self.retire.assert_not_called()

    def test_queued_supplement_reuses_its_snapshot(self):
        self.inputs(self.row("$amend"))
        steer = Mock(return_value="queued")
        self.poll(steer, 2)
        self.assertEqual(steer.call_count, 2)
        self.assertEqual(self.bridge.matrix.native_input.call_count, 1)
        self.retire.assert_not_called()

    def test_failed_steer_response_is_retried(self):
        self.inputs(self.row("$amend"))
        steer = Mock(side_effect=[TimeoutError(), "delivered"])
        self.poll(steer, 2)
        self.assertEqual(steer.call_count, 2)
        self.retire.assert_called_once_with(self.bridge.matrix, "key-$amend")

    def test_failed_retirement_is_retried(self):
        self.inputs(self.row("$amend"))
        self.retire.side_effect = [RecoveryUnavailable("lost"), None]
        steer = Mock(return_value="delivered")
        self.poll(steer)
        self.poll(steer)
        self.assertEqual(self.retire.call_count, 2)
        self.assertEqual(steer.call_count, 1)
        self.assertEqual(self.supplements.steering, {})

    def test_supplement_persisted_as_the_turn_ends_is_retired_not_replayed(self):
        for final, retired in (("delivered", True), ("rejected", False)):
            with self.subTest(final=final):
                self.retire.reset_mock()
                self.supplements = TaskSupplements(self.bridge, self.supplements.task)
                self.inputs(self.row("$amend"))
                self.poll(Mock(return_value="queued"))
                self.supplements.finish({"$amend": final})
                self.assertEqual(self.retire.called, retired)
                self.assertEqual(self.supplements.steering, {})


class MessageTests(unittest.TestCase):
    def setUp(self):
        self.bridge = bare_bridge(self)
        self.bridge.matrix.message_claim.return_value = {"recovery": "resume", "resume_text": "Continue",
            "identity": {"event_key": "key", "generation": 1}}
        self.bridge.deliver = Mock()
        self.enterContext(patch("agentteams_opencode.bridge.requires_room_history", return_value=False))
        self.source = {"room_id": "!room:test", "event_id": "$message", "input": {"sender": "@human:test"}}

    def test_stopped_message_turn_is_cancelled_without_a_reply(self):
        run = group([STEER], [STOP])
        def native(*args, controls):
            controls(Mock(return_value="delivered"))
            self.assertTrue(controls(Mock()))
            return {"answer": "", "phaseComplete": False, "stopped": True, "steers": {"$steer": "delivered"}}
        self.bridge.run_native = Mock(side_effect=native)
        with patch("agentteams_opencode.controls.RunControls._start", return_value=run):
            self.bridge.message(self.source, {"kind": "text"})
        self.bridge.matrix.message_cancel.assert_called_once()
        self.bridge.matrix.message_save_reply.assert_not_called()
        self.assertEqual([c.args[1] for c in run.settle.call_args_list], ["accepted", "stopped"])
        run.close.assert_called_once_with("stopped")

    def test_settled_coordination_phase_cancels_its_input_without_controls(self):
        self.bridge.run_native = Mock(return_value={"inactive": True})
        self.bridge.message(self.source, {"kind": "text", "_task_protocol_meta": {"teamharness_coordination": {"kind": "handoff"}}})
        self.assertIsNone(self.bridge.run_native.call_args.kwargs["controls"])
        self.bridge.matrix.message_cancel.assert_called_once()

    def test_phase_complete_replies_with_display_text_only(self):
        for result, reply in (({"answer": "x", "phaseComplete": True, "displayText": "已受理"}, "已受理"),
                              ({"answer": "x", "phaseComplete": True}, None)):
            with self.subTest(reply=reply):
                self.bridge.matrix.reset_mock()
                self.bridge.run_native = Mock(return_value=result)
                with patch("agentteams_opencode.controls.RunControls._start", return_value=None):
                    self.bridge.message(self.source, {"kind": "text"})
                if reply:
                    self.assertEqual(self.bridge.matrix.message_save_reply.call_args.args[1], reply)
                else:
                    self.bridge.matrix.message_save_reply.assert_not_called()
                    self.bridge.matrix.message_cancel.assert_called_once()

    def test_shell_follows_the_approval_mode_or_yolo(self):
        for yolo, mode, allowed in (("", None, True), ("", "ask", False), ("", "allow", True),
                                    ("1", None, True), ("true", "ask", True)):
            with self.subTest(yolo=yolo, mode=mode), patch("agentteams_opencode.bridge.approval_mode", return_value=mode), \
                    patch.dict(os.environ, {"AGENTTEAMS_YOLO": yolo}):
                self.assertEqual(self.bridge.allow_shell(), allowed)

    def test_a_server_level_ask_also_denies_shell(self):
        # Shell could read the gateway key and call an "ask" server directly.
        docs = {"name": "docs", "url": "https://gw.test/mcp"}
        ask, allow = {"tools": "*", "mode": "ask"}, {"tools": "*", "mode": "allow"}
        path = self.bridge.home / "runtime/runtime.yaml"
        for mode, servers, allowed in ((None, [docs, {**docs, "name": "files", "approvals": ask}], False),
                                       ("allow", [{**docs, "approvals": ask}], False),
                                       (None, [docs], True), ("allow", [{**docs, "approvals": allow}], True),
                                       ("ask", [{**docs, "approvals": allow}], False),
                                       (None, [{**docs, "approvals": {"mode": "maybe"}}], False)):
            record = {"member": {"runtime": "opencode", "runtimeName": "alice"},
                      "desired": {"mcpServers": servers, **({"approvalMode": mode} if mode else {})}}
            path.write_text(yaml.safe_dump(record))
            with self.subTest(mode=mode, servers=servers), \
                    patch.dict(os.environ, {"TEAMHARNESS_RUNTIME_CONFIG": str(path), "AGENTTEAMS_YOLO": ""}):
                self.bridge.record = record
                self.assertIs(self.bridge.allow_shell(), allowed)


class PollTests(unittest.TestCase):
    def test_receiver_accepts_internal_coordination_wakes(self):
        with tempfile.TemporaryDirectory() as home, \
             patch.dict(os.environ, {"AGENTTEAMS_WORKER_HOME": home}), \
             patch("agentteams_opencode.bridge.Recovery"), patch("agentteams_opencode.bridge.WorkerMatrix"), \
             patch.object(Bridge, "refresh"), \
             patch("agentteams_opencode.bridge.RawWorkerSync") as sync:
            bridge = Bridge.__new__(Bridge)
            bridge.client, bridge.own = Mock(), "@alice:test"
            Bridge.__init__(bridge)
        self.assertEqual(sync.call_args.kwargs["event_types"], ("m.room.message", "org.agentteams.coordination"))

    def test_observe_keeps_joined_task_rooms(self):
        bridge = bare_bridge(self)
        bridge.rooms, bridge.transport = {}, {}
        with patch("agentteams_opencode.bridge.managed_rooms", return_value={"!task:test"}), \
             patch("agentteams_opencode.bridge.include_task_rooms") as include:
            self.assertEqual(bridge.observe({}), {"!task:test"})
        include.assert_called_once_with(bridge.rooms, {"!task:test"})

    def test_failed_message_defers_later_input_in_the_same_room_only(self):
        bridge = bare_bridge(self)
        bridge.ready, bridge.joined = True, {"!a:test", "!b:test"}
        bridge.refresh = Mock()
        bridge.recovery.discover.return_value = {"tasks": []}
        rows = [{"room_id": room, "event_id": event, "intent": "message", "input": {}}
                for room, event in (("!a:test", "$1"), ("!a:test", "$2"), ("!b:test", "$3"))]
        bridge.receiver.poll.return_value = ({"state": {"rooms": {}}}, {})
        bridge.matrix.pending.return_value = rows
        bridge.decode = Mock(return_value=("message", None, {}))
        bridge.message = Mock(side_effect=[RuntimeError("failed"), None])
        bridge.poll()
        self.assertEqual([c.args[0]["event_id"] for c in bridge.message.call_args_list], ["$1", "$3"])

    def test_a_refreshed_input_is_not_run_again_as_a_follow_up(self):
        bridge = bare_bridge(self)
        bridge.ready, bridge.joined, bridge.rooms = True, {"!a:test", "!b:test"}, {"!a:test": "team"}
        bridge.refresh = Mock()
        bridge.recovery.discover.return_value = {"tasks": []}
        # The driver reports inputs it delivered into the turn; an unmanaged room is ignored.
        bridge.remember_refreshed([{"eventId": "$refreshed", "roomId": "!a:test"},
                                   {"eventId": "$foreign", "roomId": "!b:test"}, {"eventId": "bad", "roomId": "!a:test"}])
        rows = [{"room_id": room, "event_id": event, "intent": "message", "input": {}}
                for room, event in (("!a:test", "$refreshed"), ("!a:test", "$later"), ("!b:test", "$foreign"))]
        bridge.receiver.poll.return_value = ({"state": {"rooms": {}}}, {})
        bridge.matrix.pending.return_value = rows
        bridge.matrix.message_claim.return_value = {"recovery": "resume", "identity": {"event_key": "refreshed"}}
        bridge.decode = Mock(return_value=("message", None, {}))
        bridge.message = Mock()
        with patch("agentteams_opencode.bridge.log"):
            bridge.poll()
        self.assertEqual([c.args[0]["event_id"] for c in bridge.message.call_args_list], ["$later", "$foreign"])
        bridge.matrix.message_claim.assert_called_once_with(matrix_event_key("!a:test", "$refreshed"))
        bridge.matrix.message_cancel.assert_called_once_with({"event_key": "refreshed"})
        self.assertEqual(bridge.handled_inputs(), {})

    def test_mcp_files_are_pruned_at_startup_and_then_hourly_between_turns(self):
        bridge = bare_bridge(self)
        bridge.ready, bridge.next_prune = True, 0.0
        bridge.refresh, bridge.tasks, bridge.prune_mcp_files = Mock(), Mock(), Mock()
        bridge.recovery.discover.return_value = {"tasks": []}
        bridge.receiver.poll.return_value = ({"state": {"rooms": {}}}, {})
        bridge.matrix.pending.return_value = []
        clock = [100.0]
        with patch("agentteams_opencode.bridge.time.monotonic", side_effect=lambda: clock[0]):
            for clock[0] in (100.0, 3000.0, 3800.0):
                bridge.poll()
        self.assertEqual(bridge.prune_mcp_files.call_count, 2)

    def test_mcp_file_pruning_removes_only_old_regular_files_inside_its_directory(self):
        bridge = bare_bridge(self)
        root = bridge.workspace / ".agentteams/mcp-files"
        (root / "mcp-old").mkdir(parents=True)
        (root / "mcp-new").mkdir()
        outside = bridge.home / "outside"
        outside.mkdir()
        (outside / "keep.txt").write_text("keep")
        old, new = root / "mcp-old/result.png", root / "mcp-new/result.png"
        old.write_text("old")
        new.write_text("new")
        (root / "mcp-new/link").symlink_to(outside / "keep.txt")
        (root / "mcp-new/dir-link").symlink_to(outside)
        stale = time.time() - 25 * 3600
        for path in (old, outside / "keep.txt", outside):
            os.utime(path, (stale, stale))
        os.utime(root / "mcp-new/link", (stale, stale), follow_symlinks=False)
        (root / "mcp-empty").mkdir()
        (root / "mcp-link").symlink_to(bridge.home / "empty", target_is_directory=True)
        (bridge.home / "empty").mkdir()
        bridge.prune_mcp_files()
        self.assertFalse(old.exists())
        self.assertTrue(new.exists())
        self.assertTrue((root / "mcp-new/link").is_symlink())
        self.assertTrue((outside / "keep.txt").exists())
        # Emptied or empty directories go whatever their age; a link to a directory is left alone.
        self.assertFalse((root / "mcp-old").exists())
        self.assertFalse((root / "mcp-empty").exists())
        self.assertTrue((root / "mcp-link").is_symlink() and (bridge.home / "empty").is_dir())
        # A linked directory is never pruned, even when it points at old files.
        shutil.rmtree(root)
        root.symlink_to(outside)
        bridge.prune_mcp_files()
        self.assertTrue((outside / "keep.txt").exists())

    def test_gap_only_holds_input_that_needs_room_history(self):
        bridge = bare_bridge(self)
        bridge.ready, bridge.joined = True, {"!a:test"}
        bridge.refresh, bridge.tasks = Mock(), Mock()
        bridge.recovery.discover.return_value = {"tasks": []}
        rows = [{"room_id": "!a:test", "event_id": event, "intent": "task_notification", "input": {}} for event in ("$chat", "$task")]
        bridge.receiver.poll.return_value = ({"state": {"rooms": {"!a:test": {"gaps": ["gap"]}}}}, {})
        bridge.matrix.pending.return_value = rows
        with patch("agentteams_opencode.bridge.requires_room_history", side_effect=lambda row, own: row["event_id"] == "$chat"):
            bridge.poll()
        self.assertEqual([row["event_id"] for row in bridge.tasks.call_args.args[1]], ["$task"])


class NativeWaitTests(unittest.TestCase):
    def setUp(self):
        self.bridge = bare_bridge(self)
        self.bridge.native = {"role": "worker"}
        self.clock = [0.0]
        def wait(seconds):
            self.clock[0] += self.step
            return False
        self.step = 0.25
        self.bridge.stop = Mock()
        self.bridge.stop.wait.side_effect = wait
        self.kill = self.enterContext(patch("agentteams_opencode.bridge.os.killpg"))
        self.enterContext(patch("agentteams_opencode.bridge.time.monotonic", side_effect=lambda: self.clock[0]))
        self.enterContext(patch("agentteams_opencode.bridge.prepare_prompts", return_value=""))
        self.enterContext(patch("agentteams_opencode.bridge.log"))
        self.bridge.sync_record = Mock()

    def run_turn(self, identity, polls, *, output=None, returncode=0, timeout="", **kwargs):
        child = Mock(returncode=returncode, pid=123)
        child.poll.side_effect = [*([None] * polls), *([returncode] * 5)]
        self.requests = []
        def spawn(*args, **spawn_kwargs):
            spawn_kwargs["stdout"].write(output if output is not None else json.dumps({"answer": "done", "phaseComplete": False}))
            child.stdin.write.side_effect = lambda text: self.requests.append(json.loads(text))
            return child
        with tempfile.TemporaryDirectory() as folder, \
             patch.dict(os.environ, {"AGENTTEAMS_PLUGIN_DIR": folder, "OPENCODE_HARNESS_DIR": folder,
                                     "AGENTTEAMS_TURN_TIMEOUT_S": timeout, "AGENTTEAMS_YOLO": ""}), \
             patch("agentteams_opencode.bridge.subprocess.Popen", side_effect=spawn):
            return self.bridge.run_native("continue", identity, **kwargs), child

    def task_identity(self):
        return {"task_id": "node-1", "team_id": "team-1", "generation": 1, "instance_id": "instance", "process_id": "process"}

    def message_identity(self):
        self.bridge.matrix._message_owned.return_value = {"execution": {"state": "active"}}
        return {"event_key": "key", "generation": 1, "instance_id": "i", "process_id": "p"}

    def test_authority_outage_keeps_the_owned_native_run_alive(self):
        self.bridge.recovery.current.side_effect = RecoveryUnavailable("Controller unavailable")
        result, _ = self.run_turn(self.task_identity(), 12)
        self.assertEqual(result["answer"], "done")
        self.assertGreater(self.bridge.recovery.current.call_count, 1)
        self.kill.assert_not_called()

    def test_completed_task_lets_the_turn_finish(self):
        self.bridge.recovery.current.return_value = None
        for status, survives in (("completed", True), ("cancelled", False)):
            with self.subTest(status=status), patch.object(Bridge, "public_status", return_value=status):
                self.kill.reset_mock()
                if survives:
                    self.run_turn(self.task_identity(), 12)
                    self.kill.assert_not_called()
                else:
                    with self.assertRaises(RecoveryConflict):
                        self.run_turn(self.task_identity(), 12)
                    self.kill.assert_called_once()

    def test_record_is_synced_during_a_long_turn_and_failures_are_retried_soon(self):
        self.step = 1
        attempts, outcomes = [], [OSError(), yaml.YAMLError(), None, None]
        def sync(*args, **kwargs):
            attempts.append(self.clock[0])
            outcome = outcomes.pop(0)
            if outcome:
                raise outcome
            self.bridge.synced_at = self.clock[0]
        self.bridge.sync_record.side_effect = sync
        self.bridge.synced_at = -30.0
        result, _ = self.run_turn(self.message_identity(), 50)
        self.assertEqual(result["answer"], "done")
        # Failed syncs retry after RECORD_SYNC_RETRY_S, well inside the 60 s stale limit; a success waits RECORD_SYNC_S.
        self.assertEqual(attempts, [1, 6, 11, 41])

    def test_a_turn_after_an_older_sync_resyncs_at_once(self):
        # Back-to-back turns must not let the MCP freshness marker age past its limit.
        self.bridge.synced_at = -40.0
        self.run_turn(self.message_identity(), 2)
        self.bridge.sync_record.assert_called_once()

    def test_refreshed_inputs_from_the_driver_are_recorded_as_handled(self):
        self.bridge.rooms = {"!a:test": "team"}
        output = json.dumps({"answer": "done", "phaseComplete": False,
                             "refreshedInputs": [{"eventId": "$1", "roomId": "!a:test"}, {"eventId": "$2", "roomId": "!x:test"}]})
        self.run_turn(self.message_identity(), 0, output=output)
        self.assertEqual(list(self.bridge.handled_inputs()), [matrix_event_key("!a:test", "$1")])

    def test_no_implicit_deadline_and_an_explicit_one(self):
        self.step = 1000
        result, _ = self.run_turn(self.message_identity(), 5)
        self.assertEqual(result["answer"], "done")
        self.kill.assert_not_called()
        with self.assertRaises(InterruptedError):
            self.run_turn(self.message_identity(), 5, timeout="5")

    def test_shell_permission_reaches_the_driver(self):
        for mode, allowed in (("allow", True), ("ask", False), (None, True)):
            with self.subTest(mode=mode), patch("agentteams_opencode.bridge.approval_mode", return_value=mode):
                self.run_turn(self.message_identity(), 0)
                self.assertIs(self.requests[0]["allowShell"], allowed)

    def test_claimed_stop_is_sent_once_and_forced_after_the_grace_period(self):
        controls = Mock(return_value=True)
        with patch("agentteams_opencode.bridge.native_control", return_value={"state": "stopping"}) as native:
            self.step = 5
            result, _ = self.run_turn(self.message_identity(), 20, controls=controls)
        native.assert_called_once()
        self.assertEqual(native.call_args.args[1], {"action": "stop"})
        self.assertTrue(native.call_args.args[0].endswith("control.sock"))
        self.assertEqual(result["stopped"], True)
        self.assertTrue(result["forced"])
        self.kill.assert_called()

    def test_unacknowledged_stop_is_forced_and_an_ended_turn_is_not(self):
        for answer, forced in ((None, True), ({"state": "ended"}, False)):
            with self.subTest(answer=answer), \
                 patch("agentteams_opencode.bridge.native_control", return_value=answer):
                self.kill.reset_mock()
                self.step = 5
                result, _ = self.run_turn(self.message_identity(), 10, controls=Mock(return_value=True))
                self.assertEqual(bool(result.get("forced")), forced)

    def test_control_errors_are_deferred(self):
        controls = Mock(side_effect=[RuntimeError("poll"), OSError("socket"), False, False, False, False])
        result, _ = self.run_turn(self.message_identity(), 8, controls=controls)
        self.assertEqual(result["answer"], "done")
        self.kill.assert_not_called()

    def test_control_directory_is_removed(self):
        created = []
        real = tempfile.mkdtemp
        def mkdtemp(*args, **kwargs):
            created.append(real(*args, **kwargs))
            return created[-1]
        with patch("agentteams_opencode.bridge.tempfile.mkdtemp", side_effect=mkdtemp):
            self.run_turn(self.message_identity(), 2, controls=Mock(return_value=False))
        control = next(path for path in created if Path(path).name.startswith("oc-"))
        self.assertFalse(Path(control).exists())

    def test_refreshed_inputs_are_recorded_from_a_failed_or_stopped_turn(self):
        self.bridge.rooms = {"!a:test": "team"}
        refreshed = [{"eventId": "$1", "roomId": "!a:test"}]
        failure = json.dumps({"failure": {"type": "APIError", "retryable": False}, "refreshedInputs": refreshed}) + "\n"
        with self.assertRaises(NativeTurnFailed):
            self.run_turn(self.message_identity(), 0, output=failure, returncode=1)
        self.assertEqual(list(self.bridge.handled_inputs()), [matrix_event_key("!a:test", "$1")])
        # A shutdown interrupts the turn; the driver's final line still names the delivered inputs.
        self.bridge.handled_inputs(remove=[matrix_event_key("!a:test", "$1")])
        self.bridge.stop.wait.side_effect = lambda seconds: True
        with self.assertRaises(InterruptedError):
            self.run_turn(self.message_identity(), 3, output=failure, returncode=1)
        self.assertEqual(list(self.bridge.handled_inputs()), [matrix_event_key("!a:test", "$1")])

    def test_a_damaged_handled_ledger_reads_as_empty_and_is_rewritten(self):
        for damaged in ("{not json", "[1]", '{"key": "soon"}'):
            with self.subTest(damaged=damaged), patch("agentteams_opencode.bridge.log") as log:
                self.bridge.ledger_reported = False
                self.bridge.handled_ledger.write_text(damaged)
                self.assertEqual(self.bridge.handled_inputs(), {})
                self.assertFalse(self.bridge.retire_handled("key"))
                self.assertEqual([c.args[0] for c in log.call_args_list], ["message.handled_ledger_invalid"])
                self.bridge.handled_inputs(add=["key"])
                self.assertEqual(list(json.loads(self.bridge.handled_ledger.read_text())), ["key"])

    def test_inference_end_carries_the_driver_turn_counts(self):
        stats = {"modelCalls": 3, "toolCalls": 5}
        cases = ((json.dumps({"answer": "done", "phaseComplete": False, "stats": stats}), 0, {"model_calls": 3, "tool_calls": 5}),
                 (json.dumps({"failure": {"type": "APIError", "retryable": False}, "stats": {"modelCalls": 1}}) + "\n", 1,
                  {"model_calls": 1}),
                 (json.dumps({"answer": "done", "phaseComplete": False, "stats": {"modelCalls": "3", "toolCalls": True}}), 0, {}),
                 (json.dumps({"answer": "done", "phaseComplete": False}), 0, {}))
        log = self.enterContext(patch("agentteams_opencode.bridge.log"))
        for output, returncode, expected in cases:
            with self.subTest(output=output):
                log.reset_mock()
                try:
                    self.run_turn(self.message_identity(), 0, output=output, returncode=returncode)
                except NativeTurnFailed:
                    pass
                end = next(c.kwargs for c in log.call_args_list if c.args[0] == "inference.end")
                self.assertEqual({key: end[key] for key in ("model_calls", "tool_calls") if key in end}, expected)

    def test_typed_native_failure_is_classified(self):
        for failure, retryable in (({"type": "APIError", "status": 503, "retryable": True}, True),
                                   ({"type": "APIError", "status": 401, "retryable": False}, False)):
            with self.subTest(failure=failure), self.assertRaises(NativeTurnFailed) as raised:
                self.run_turn(self.message_identity(), 0, output=json.dumps({"failure": failure}) + "\n", returncode=1)
            self.assertIs(raised.exception.retryable, retryable)
        with self.assertRaises(NativeTurnFailed) as raised:
            self.run_turn(self.message_identity(), 0, output="", returncode=1)
        self.assertFalse(raised.exception.retryable)


if __name__ == "__main__":
    unittest.main()
