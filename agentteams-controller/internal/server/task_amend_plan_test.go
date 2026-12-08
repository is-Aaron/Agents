package server

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"path"
	"strings"
	"testing"

	v1beta1 "github.com/agentscope-ai/AgentTeams/agentteams-controller/api/v1beta1"
	authpkg "github.com/agentscope-ai/AgentTeams/agentteams-controller/internal/auth"
	"github.com/agentscope-ai/AgentTeams/agentteams-controller/internal/matrix"
	"github.com/agentscope-ai/AgentTeams/agentteams-controller/internal/oss/ossfake"
	"sigs.k8s.io/controller-runtime/pkg/client"
)

func TestLeaderAmendsRunningNodeAssignmentAndDependenciesWithoutSubmission(t *testing.T) {
	h, store, leader, _ := taskPlanFixture(t)
	if response := callPlan(h, leader, planRequest()); response.Code != 200 {
		t.Fatal(response.Body.String())
	}
	mainKey := "teams/alpha/shared/tasks/main/meta.json"
	mainBytes, _ := store.GetObject(t.Context(), mainKey)
	var main map[string]any
	_ = json.Unmarshal(mainBytes, &main)
	nodes := main["tasks"].([]any)
	oldID := coordinationString(nodes[0].(map[string]any), "task_id")
	childKey := path.Join(path.Dir(path.Dir(mainKey)), oldID, "meta.json")
	body, _ := store.GetObject(t.Context(), childKey)
	var child map[string]any
	_ = json.Unmarshal(body, &child)
	child["status"] = "in_progress"
	putTask(store, childKey, child)
	request := `{"spec":"Reassign implementation and validate it independently","note":"user changed responsibilities","replacementNodes":[{"id":"fix","assignedTo":"second-cr","spec":"Implement updated requirements","dependsOn":[]},{"id":"check","assignedTo":"worker-cr","spec":"Validate the same result","dependsOn":["fix"]}]}`
	for attempt := 0; attempt < 2; attempt++ {
		r := httptest.NewRequest(http.MethodPost, "/api/v1/tasks/"+oldID+"/amend?team=alpha", strings.NewReader(request))
		r.SetPathValue("id", oldID)
		w := httptest.NewRecorder()
		h.AmendTask(w, withCaller(r, leader))
		if w.Code != 200 {
			t.Fatalf("amend attempt %d: %d %s", attempt, w.Code, w.Body.String())
		}
	}
	body, _ = store.GetObject(t.Context(), childKey)
	_ = json.Unmarshal(body, &child)
	if child["status"] != "revision" || child["task_revision"] == nil || child["task_submission"] != nil || child["task_review"] != nil {
		t.Fatalf("invented submission or missing administrative revision: %s", body)
	}
	mainBytes, _ = store.GetObject(t.Context(), mainKey)
	_ = json.Unmarshal(mainBytes, &main)
	if len(main["tasks"].([]any)) != 4 || coordinationMap(main, "task_attempts")[oldID] == nil {
		t.Fatalf("replacement/history not retained: %s", mainBytes)
	}
	for _, item := range main["tasks"].([]any) {
		node := item.(map[string]any)
		if node["task_id"] == oldID {
			t.Fatal("retired node remains active")
		}
		for _, dependency := range node["depends_on"].([]any) {
			if dependency == oldID {
				t.Fatal("consumer still depends on retired node")
			}
		}
	}
}

func TestAmendedStepJoinsItsNewWorkerToTheTaskRoom(t *testing.T) {
	h, store, leader, mx := taskPlanFixture(t)
	single := taskPlanRequest{Overview: planRequest().Overview, Nodes: planRequest().Nodes[:1]}
	if response := callPlan(h, leader, single); response.Code != 200 {
		t.Fatal(response.Body.String())
	}
	if mx.joined["@second:test"] {
		t.Fatal("unassigned Worker joined at planning")
	}
	mainKey := "teams/alpha/shared/tasks/main/meta.json"
	mainBytes, _ := store.GetObject(t.Context(), mainKey)
	var main map[string]any
	_ = json.Unmarshal(mainBytes, &main)
	oldID := coordinationString(main["tasks"].([]any)[0].(map[string]any), "task_id")
	childKey := path.Join(path.Dir(path.Dir(mainKey)), oldID, "meta.json")
	body, _ := store.GetObject(t.Context(), childKey)
	var child map[string]any
	_ = json.Unmarshal(body, &child)
	child["status"] = "in_progress"
	putTask(store, childKey, child)
	r := httptest.NewRequest(http.MethodPost, "/api/v1/tasks/"+oldID+"/amend?team=alpha", strings.NewReader(
		`{"spec":"Reassign","note":"reassign","replacementNodes":[{"id":"fix","assignedTo":"second-cr","spec":"Implement","dependsOn":[]}]}`))
	r.SetPathValue("id", oldID)
	w := httptest.NewRecorder()
	h.AmendTask(w, withCaller(r, leader))
	if w.Code != 200 {
		t.Fatalf("amend: %d %s", w.Code, w.Body.String())
	}
	if !mx.joined["@second:test"] {
		t.Fatal("the replacement step's Worker was not joined to the Task room")
	}
}

func amendWithIndependentSteps(t *testing.T, h *ProjectHandler, leader *authpkg.CallerIdentity, store *ossfake.Memory) (string, map[string]any) {
	t.Helper()
	single := taskPlanRequest{Overview: planRequest().Overview, Nodes: planRequest().Nodes[:1]}
	if response := callPlan(h, leader, single); response.Code != 200 {
		t.Fatal(response.Body.String())
	}
	mainKey := "teams/alpha/shared/tasks/main/meta.json"
	mainBytes, _ := store.GetObject(t.Context(), mainKey)
	var main map[string]any
	_ = json.Unmarshal(mainBytes, &main)
	oldID := coordinationString(main["tasks"].([]any)[0].(map[string]any), "task_id")
	childKey := path.Join(path.Dir(path.Dir(mainKey)), oldID, "meta.json")
	body, _ := store.GetObject(t.Context(), childKey)
	var child map[string]any
	_ = json.Unmarshal(body, &child)
	child["status"] = "in_progress"
	putTask(store, childKey, child)
	r := httptest.NewRequest(http.MethodPost, "/api/v1/tasks/"+oldID+"/amend?team=alpha", strings.NewReader(
		`{"spec":"Reassign","note":"reassign","replacementNodes":[{"id":"build","assignedTo":"second-cr","spec":"Implement","dependsOn":[]},{"id":"verify","assignedTo":"worker-cr","spec":"Validate","dependsOn":[]}]}`))
	r.SetPathValue("id", oldID)
	w := httptest.NewRecorder()
	h.AmendTask(w, withCaller(r, leader))
	if w.Code != 200 {
		t.Fatalf("amend: %d %s", w.Code, w.Body.String())
	}
	var response map[string]any
	_ = json.Unmarshal(w.Body.Bytes(), &response)
	mainBytes, _ = store.GetObject(t.Context(), mainKey)
	_ = json.Unmarshal(mainBytes, &main)
	states := map[string]any{"dispatchStatus": response["dispatchStatus"]}
	for _, item := range main["tasks"].([]any) {
		node := item.(map[string]any)
		body, _ := store.GetObject(t.Context(), path.Join(path.Dir(path.Dir(mainKey)), coordinationString(node, "task_id"), "meta.json"))
		var record map[string]any
		_ = json.Unmarshal(body, &record)
		states[coordinationString(node, "assigned_to")] = record["status"]
	}
	return mainKey, states
}

func TestRemovedWorkerHoldsBackOnlyItsOwnAmendedStep(t *testing.T) {
	for _, removal := range []string{"leave", "ban"} {
		t.Run(removal, func(t *testing.T) {
			h, store, leader, mx := taskPlanFixture(t)
			mx.membership = map[string]string{"@second:test": removal}
			mainKey, states := amendWithIndependentSteps(t, h, leader, store)
			if mx.joined["@second:test"] || mx.invites != 0 {
				t.Fatalf("removed Worker was re-invited or re-joined: invites=%d joined=%v", mx.invites, mx.joined)
			}
			if states["dispatchStatus"] != "pending" || states["second-cr"] != "planned" || states["worker-cr"] != "assigned" {
				t.Fatalf("removed assignee blocked an independent step or was hidden: %v", states)
			}
			if err := h.reconcileTaskPlan(t.Context(), mainKey); !errors.Is(err, errTaskRoomMember) {
				t.Fatalf("membership failure not surfaced: %v", err)
			}
		})
	}
}

func TestAssignedWorkerRemovedFromTaskRoomIsNotRejoined(t *testing.T) {
	h, store, leader, mx := taskPlanFixture(t)
	mainKey, states := amendWithIndependentSteps(t, h, leader, store)
	if states["dispatchStatus"] != "ready" || states["second-cr"] != "assigned" || !mx.joined["@second:test"] {
		t.Fatalf("replacement step not assigned: %v joined=%v", states, mx.joined)
	}
	invites, joins := mx.invites, mx.joins
	if err := h.reconcileTaskPlan(t.Context(), mainKey); err != nil || mx.invites != invites || mx.joins != joins {
		t.Fatalf("re-reconcile not idempotent: %v invites=%d joins=%d", err, mx.invites-invites, mx.joins-joins)
	}
	mx.membership = map[string]string{"@second:test": "leave"}
	if err := h.reconcileTaskPlan(t.Context(), mainKey); err != nil || mx.invites != invites || mx.joins != joins {
		t.Fatalf("kicked Worker was re-invited or re-joined: %v invites=%d joins=%d", err, mx.invites-invites, mx.joins-joins)
	}
}

func TestTaskRoomWorkerMustBeAWorkerOfTheLeadersTeam(t *testing.T) {
	h, _, _, mx := taskPlanFixture(t)
	mx.rooms["room"] = matrix.CreateRoomRequest{InitialState: []matrix.StateEvent{{Type: "room.meta", Content: map[string]any{}}}}
	other := workerCR("other-cr", "other-runtime")
	other.Spec.Runtime, other.Status.MatrixUserID = "qwenpaw", "@other:test"
	beta := teamWithWorkers("beta", v1beta1.TeamWorkerRef{Name: "other-cr", Role: "worker"})
	for _, object := range []client.Object{other, beta} {
		if err := h.client.Create(t.Context(), object); err != nil {
			t.Fatal(err)
		}
	}
	for name, input := range map[string][3]string{
		"empty team":         {"lead-cr", "second-cr", ""},
		"other team Worker":  {"lead-cr", "other-cr", "alpha"},
		"Leader as assignee": {"lead-cr", "lead-cr", "alpha"},
		"actor is no Leader": {"worker-cr", "second-cr", "alpha"},
		"foreign team scope": {"lead-cr", "other-cr", "beta"},
	} {
		if err := h.coordination.ensureTaskRoomWorker(t.Context(), "!planned:test", input[0], input[1], input[2]); err == nil {
			t.Fatalf("%s: accepted", name)
		}
	}
	if mx.invites != 0 || mx.joins != 0 {
		t.Fatalf("rejected assignee touched the room: invites=%d joins=%d", mx.invites, mx.joins)
	}
	for attempt := 0; attempt < 2; attempt++ {
		if err := h.coordination.ensureTaskRoomWorker(t.Context(), "!planned:test", "lead-cr", "second-cr", "alpha"); err != nil {
			t.Fatal(err)
		}
	}
	if !mx.joined["@second:test"] || mx.invites != 1 || mx.joins != 1 {
		t.Fatalf("membership not idempotent: invites=%d joins=%d", mx.invites, mx.joins)
	}
}

func TestAmendedNodeRevisionCannotBeForgedThroughMetadata(t *testing.T) {
	w := httptest.NewRecorder()
	if validateTaskReviewCommit(w, []byte(`{"status":"in_progress"}`), []byte(`{"status":"revision","task_revision":{"id":"fake"}}`)) || w.Code != 403 {
		t.Fatal("forged administrative revision accepted")
	}
}

func TestLeaderStructuralAmendPreservesUnverifiedOperation(t *testing.T) {
	h, store, leader, _ := taskPlanFixture(t)
	if response := callPlan(h, leader, planRequest()); response.Code != 200 {
		t.Fatal(response.Body.String())
	}
	mainKey := "teams/alpha/shared/tasks/main/meta.json"
	mainBody, _ := store.GetObject(t.Context(), mainKey)
	var main map[string]any
	_ = json.Unmarshal(mainBody, &main)
	id := coordinationString(main["tasks"].([]any)[0].(map[string]any), "task_id")
	childKey := path.Join(path.Dir(path.Dir(mainKey)), id, "meta.json")
	childBody, _ := store.GetObject(t.Context(), childKey)
	var child map[string]any
	_ = json.Unmarshal(childBody, &child)
	child["execution"] = map[string]any{"state": "needs_verification", "checkpoint": map[string]any{"operation": map[string]any{"state": "started", "id": "unconfirmed-write"}}}
	putTask(store, childKey, child)
	before, _ := store.GetObject(t.Context(), childKey)
	r := httptest.NewRequest(http.MethodPost, "/api/v1/tasks/"+id+"/amend?team=alpha", strings.NewReader(`{"spec":"updated","note":"reassign","replacementNodes":[{"id":"fix","assignedTo":"second-cr","spec":"new","dependsOn":[]}]}`))
	r.SetPathValue("id", id)
	w := httptest.NewRecorder()
	h.AmendTask(w, withCaller(r, leader))
	after, _ := store.GetObject(t.Context(), childKey)
	if w.Code != 409 || string(before) != string(after) {
		t.Fatalf("unconfirmed write changed: %d %s", w.Code, w.Body.String())
	}
}
