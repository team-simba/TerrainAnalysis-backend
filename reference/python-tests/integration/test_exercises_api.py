"""M7: exercise definitions, versions, attempts, answers for all 8 question types."""

from __future__ import annotations

import pytest


@pytest.fixture()
def demo(client):
    r = client.post("/api/v1/demo/setup")
    assert r.status_code == 200, r.text
    area = r.json()["simulation_area"]
    exercises = client.get("/api/v1/exercises", params={"simulation_area_id": area["id"]}).json()
    assert len(exercises) == 1
    ex = client.get(f"/api/v1/exercises/{exercises[0]['id']}").json()
    feats = {f["label"]: f for f in client.get(f"/api/v1/simulation-areas/{area['id']}/features").json()}
    return {"area": area, "exercise": ex, "features": feats}


def start(client, ex_id, name="נבחן א"):
    r = client.post("/api/v1/attempts", json={"exercise_id": ex_id, "participant_name": name})
    assert r.status_code == 201, r.text
    at = r.json()
    return at, {q["key"]: q for q in at["exercise_version"]["questions"]}


def put(client, at, q, value, status="DRAFT", **kw):
    return client.put(f"/api/v1/attempts/{at['id']}/answers/{q['id']}", json={"value": value, "status": status, **kw})


def student_feature(client, at, q, wkt, area_id, **extra):
    r = client.post("/api/v1/features", json={
        "role": "student_answer", "label": "ת", "wkt": wkt, "simulation_area_id": area_id,
        "properties": {"attempt_id": at["id"], "question_key": q["key"]}, **extra})
    assert r.status_code == 201, r.text
    return r.json()


def test_demo_exercise_has_all_types_and_hides_grading(demo):
    ex = demo["exercise"]
    types = [q["type"] for q in ex["version"]["questions"]]
    assert types == ["open_text", "dropdown", "select_point", "draw_line", "draw_polygon",
                     "classify_points", "classify_line_points", "numeric_measurement"]
    assert all(q["grading"] is None for q in ex["version"]["questions"])
    lpq = next(q for q in ex["version"]["questions"] if q["type"] == "classify_line_points")
    assert len(lpq["config"]["line_point_ids"]) == 3


def test_grading_visible_only_for_authoring(client, demo):
    ex = client.get(f"/api/v1/exercises/{demo['exercise']['id']}", params={"include_grading": True}).json()
    dd = next(q for q in ex["version"]["questions"] if q["type"] == "dropdown")
    assert dd["grading"] == {"correct_option_id": "outside_point"}


def test_full_attempt_flow_all_types(client, demo):
    area_id = demo["area"]["id"]
    feats = demo["features"]
    at, q = start(client, demo["exercise"]["id"])

    assert put(client, at, q["q_text"], {"text": ""}, "CONFIRMED").status_code == 422  # empty can't be confirmed
    assert put(client, at, q["q_text"], {"text": "שטח הררי"}, "CONFIRMED").status_code == 200

    assert put(client, at, q["q_dropdown"], {"option_id": "nope"}).status_code == 422
    assert put(client, at, q["q_dropdown"], {"option_id": "outside_point"}, "CONFIRMED").status_code == 200

    pt = student_feature(client, at, q["q_point"], "POINT(0.0251 0.0301)", area_id)
    assert put(client, at, q["q_point"], {"feature_id": pt["id"]}, "CONFIRMED").json()["feature_ids"] == [pt["id"]]
    # wrong geometry type for a line question
    assert put(client, at, q["q_line"], {"feature_id": pt["id"]}).status_code == 422
    ln = student_feature(client, at, q["q_line"], "LINESTRING(0.025 0.03, 0.03 0.05)", area_id)
    assert put(client, at, q["q_line"], {"feature_id": ln["id"]}, "CONFIRMED").status_code == 200
    pg = student_feature(client, at, q["q_polygon"], "POLYGON((0.02 0.02, 0.03 0.02, 0.03 0.028, 0.02 0.02))", area_id)
    assert put(client, at, q["q_polygon"], {"feature_id": pg["id"]}, "CONFIRMED").status_code == 200

    pids = q["q_classify"]["config"]["point_feature_ids"]
    partial = {pids[0]: "ridge"}
    assert put(client, at, q["q_classify"], {"classifications": partial}).status_code == 200  # draft may be partial
    assert put(client, at, q["q_classify"], {"classifications": partial}, "CONFIRMED").status_code == 422
    assert put(client, at, q["q_classify"], {"classifications": {feats["חורשה"]["id"]: "ridge"}}).status_code == 422
    full = {pids[0]: "ridge", pids[1]: "valley", pids[2]: "slope"}
    assert put(client, at, q["q_classify"], {"classifications": full}, "CONFIRMED").status_code == 200

    lq = q["q_line_points"]
    line_id = lq["config"]["line_feature_id"]
    # student adds an extra point on the line → it must be classified too
    extra = student_feature(client, at, lq, "POINT(0.03 0.0268)", area_id, parent_feature_id=line_id, snap_to_parent=True)
    cls = dict.fromkeys(lq["config"]["line_point_ids"], "uphill")
    assert put(client, at, lq, {"classifications": cls}, "CONFIRMED").status_code == 422
    cls[extra["id"]] = "flat"
    r = put(client, at, lq, {"classifications": cls}, "CONFIRMED")
    assert r.status_code == 200 and extra["id"] in r.json()["feature_ids"]

    nq = q["q_numeric"]
    assert put(client, at, nq, {"value": 12.5, "unit": "percent"}).status_code == 422
    assert put(client, at, nq, {"value": "812", "unit": "m"}).status_code == 422  # strings are not numbers
    assert put(client, at, nq, {"value": 812.4, "unit": "m"}, "CONFIRMED").status_code == 200

    got = client.get(f"/api/v1/attempts/{at['id']}").json()
    assert got["confirmed"] == 8 and got["question_count"] == 8
    assert {a["question_key"] for a in got["answers"]} == set(q)


def test_draft_editing_revisions_and_resume(client, demo):
    at, q = start(client, demo["exercise"]["id"])
    a1 = put(client, at, q["q_text"], {"text": "טיוטה"}).json()
    assert a1["status"] == "DRAFT" and a1["revision"] == 1
    a2 = put(client, at, q["q_text"], {"text": "טיוטה 2"}, expected_revision=1).json()
    assert a2["revision"] == 2
    assert put(client, at, q["q_text"], {"text": "x"}, expected_revision=1).status_code == 409
    # confirm then re-open for editing
    put(client, at, q["q_text"], {"text": "סופי"}, "CONFIRMED")
    assert put(client, at, q["q_text"], {"text": "סופי מתוקן"}, "DRAFT").json()["status"] == "DRAFT"
    # resume: listed and fully restorable
    lst = client.get("/api/v1/attempts", params={"exercise_id": demo["exercise"]["id"]}).json()
    assert [x["id"] for x in lst] == [at["id"]]
    resumed = client.get(f"/api/v1/attempts/{at['id']}").json()
    assert resumed["answers"][0]["value"] == {"text": "סופי מתוקן"}


def test_answers_isolated_between_attempts(client, demo):
    area_id = demo["area"]["id"]
    at1, q1 = start(client, demo["exercise"]["id"], "א")
    at2, q2 = start(client, demo["exercise"]["id"], "ב")
    pt = student_feature(client, at1, q1["q_point"], "POINT(0.025 0.03)", area_id)
    assert put(client, at2, q2["q_point"], {"feature_id": pt["id"]}).status_code == 422
    # question of another version/exercise is rejected
    assert client.put(f"/api/v1/attempts/{at1['id']}/answers/{'0' * 32}", json={"value": {}}).status_code == 404


def test_student_feature_requires_attempt_and_question(client, demo):
    area_id = demo["area"]["id"]
    r = client.post("/api/v1/features", json={"role": "student_answer", "label": "x", "wkt": "POINT(0.03 0.03)",
                                              "simulation_area_id": area_id, "properties": {}})
    assert r.status_code == 422 and r.json()["error"]["code"] == "attempt_required"
    at, _ = start(client, demo["exercise"]["id"])
    r = client.post("/api/v1/features", json={"role": "student_answer", "label": "x", "wkt": "POINT(0.03 0.03)",
                                              "properties": {"attempt_id": at["id"], "question_key": "nope"}})
    assert r.status_code == 422 and r.json()["error"]["code"] == "question_required"


def test_exercise_validation(client, demo):
    area_id = demo["area"]["id"]
    feats = demo["features"]
    base = {"name": "t", "simulation_area_id": area_id}
    bad_ref = {**base, "questions": [{"key": "a", "type": "classify_points", "title": "t", "prompt": "p",
                                      "options": [{"id": "x", "label": "x"}, {"id": "y", "label": "y"}],
                                      "point_feature_ids": [feats["חורשה"]["id"]]}]}
    r = client.post("/api/v1/exercises", json=bad_ref)
    assert r.status_code == 422 and r.json()["error"]["code"] == "invalid_exercise_definition"
    dup = {**base, "questions": [{"key": "a", "type": "open_text", "title": "t", "prompt": "p"}] * 2}
    assert client.post("/api/v1/exercises", json=dup).status_code == 422
    one_opt = {**base, "questions": [{"key": "a", "type": "dropdown", "title": "t", "prompt": "p",
                                      "options": [{"id": "x", "label": "x"}]}]}
    assert client.post("/api/v1/exercises", json=one_opt).status_code == 422
    no_unit = {**base, "questions": [{"key": "a", "type": "numeric_measurement", "title": "t", "prompt": "p"}]}
    assert client.post("/api/v1/exercises", json=no_unit).status_code == 422


def test_versioning_keeps_attempts_on_their_version(client, demo):
    ex_id = demo["exercise"]["id"]
    at_v1, q_v1 = start(client, ex_id)
    body = {"name": "גרסה 2", "simulation_area_id": demo["area"]["id"],
            "questions": [{"key": "q_text", "type": "open_text", "title": "חדש", "prompt": "שאלה חדשה"}]}
    r = client.post(f"/api/v1/exercises/{ex_id}/versions", json=body)
    assert r.status_code == 201 and r.json()["current_version"] == 2
    at_v2, q_v2 = start(client, ex_id)
    assert at_v2["version"] == 2 and list(q_v2) == ["q_text"]
    assert q_v2["q_text"]["id"] != q_v1["q_text"]["id"]  # stable key, distinct per-version question rows
    old = client.get(f"/api/v1/attempts/{at_v1['id']}").json()
    assert old["version"] == 1 and len(old["exercise_version"]["questions"]) == 8
    # a v2 question id cannot be answered inside a v1 attempt
    assert put(client, at_v1, q_v2["q_text"], {"text": "x"}).status_code == 404


def test_instructor_deletes_one_attempt_with_everything_it_owns(client):
    """Deleting a result removes that attempt, its answers, grading and drawn answers – other attempts stay."""
    area = client.post("/api/v1/demo/setup").json()["simulation_area"]
    ex = client.get(f"/api/v1/exercises?simulation_area_id={area['id']}").json()[0]
    a1 = client.post("/api/v1/attempts", json={"exercise_id": ex["id"], "participant_name": "א", "participant_number": "1"}).json()
    a2 = client.post("/api/v1/attempts", json={"exercise_id": ex["id"], "participant_name": "ב", "participant_number": "2"}).json()
    q = a1["exercise_version"]["questions"][0]
    f = client.post("/api/v1/features", json={"wkt": "POINT(0.04 0.035)", "source_crs": "EPSG:4326", "label": "תשובה",
                                             "role": "student_answer", "simulation_area_id": area["id"],
                                             "properties": {"attempt_id": a1["id"], "question_key": q["key"]}})
    assert f.status_code == 201, f.text
    assert client.post(f"/api/v1/attempts/{a1['id']}/submit", json={"allow_unconfirmed": True}).status_code == 200
    trainee = client.headers.pop("X-Admin-Token")
    assert client.delete(f"/api/v1/admin/attempts/{a1['id']}").status_code in (401, 403)  # instructor only
    client.headers["X-Admin-Token"] = trainee
    assert client.delete(f"/api/v1/admin/attempts/{a1['id']}").status_code == 204
    assert client.get(f"/api/v1/attempts/{a1['id']}").status_code == 404
    ids = [a["id"] for a in client.get(f"/api/v1/attempts?exercise_id={ex['id']}").json()]
    assert ids == [a2["id"]]
    feats = client.get(f"/api/v1/simulation-areas/{area['id']}/features").json()
    assert f.json()["id"] not in {x["id"] for x in feats}
    assert any(b["name"].endswith("-before-delete-attempt.json.gz") for b in client.get("/api/v1/admin/backups").json())
    assert client.delete(f"/api/v1/admin/attempts/{a1['id']}").status_code == 404
