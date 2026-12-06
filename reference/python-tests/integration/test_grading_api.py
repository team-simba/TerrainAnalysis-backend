"""M8: submission, grading, results, manual review, reproducibility, locking."""

from __future__ import annotations

import pytest


@pytest.fixture()
def demo(client):
    area = client.post("/api/v1/demo/setup").json()["simulation_area"]
    ex = client.get("/api/v1/exercises", params={"simulation_area_id": area["id"]}).json()[0]
    full = client.get(f"/api/v1/exercises/{ex['id']}", params={"include_grading": True}).json()
    return {"area": area, "exercise": full, "grading": {q["key"]: q["grading"] for q in full["version"]["questions"]}}


def start(client, demo):
    at = client.post("/api/v1/attempts", json={"exercise_id": demo["exercise"]["id"], "participant_name": "נ"}).json()
    return at, {q["key"]: q for q in at["exercise_version"]["questions"]}


def put(client, at, q, value, status="CONFIRMED"):
    r = client.put(f"/api/v1/attempts/{at['id']}/answers/{q['id']}", json={"value": value, "status": status})
    assert r.status_code == 200, r.text


def feat(client, at, q, wkt, area_id, **extra):
    r = client.post("/api/v1/features", json={"role": "student_answer", "label": "t", "wkt": wkt,
                                              "simulation_area_id": area_id,
                                              "properties": {"attempt_id": at["id"], "question_key": q["key"]}, **extra})
    assert r.status_code == 201, r.text
    return r.json()


def answer_all_correctly(client, demo):
    at, q = start(client, demo)
    g, area_id = demo["grading"], demo["area"]["id"]
    put(client, at, q["q_text"], {"text": "שטח הררי"})
    put(client, at, q["q_dropdown"], {"option_id": g["q_dropdown"]["correct_option_id"]})
    put(client, at, q["q_point"], {"feature_id": feat(client, at, q["q_point"], "POINT (0.02501 0.03001)", area_id)["id"]})
    put(client, at, q["q_line"], {"feature_id": feat(client, at, q["q_line"], "LINESTRING (0.025 0.03, 0.03 0.05)", area_id)["id"]})
    grove = "POLYGON ((0.02 0.02, 0.03 0.02, 0.03 0.028, 0.02 0.028, 0.02 0.02))"
    put(client, at, q["q_polygon"], {"feature_id": feat(client, at, q["q_polygon"], grove, area_id)["id"]})
    put(client, at, q["q_classify"], {"classifications": g["q_classify"]["correct"]})
    put(client, at, q["q_line_points"], {"classifications": g["q_line_points"]["correct"]})
    elev = client.post("/api/v1/measure/elevation", json={"point": {"lon": 0.03, "lat": 0.05}}).json()["value"]
    put(client, at, q["q_numeric"], {"value": elev + 1.0, "unit": "m"})  # within the authored 5 m
    return at, q, elev


def test_submit_requires_confirmed_answers(client, demo):
    at, q = start(client, demo)
    put(client, at, q["q_text"], {"text": "x"}, "DRAFT")
    r = client.post(f"/api/v1/attempts/{at['id']}/submit", json={})
    assert r.status_code == 409 and r.json()["error"]["code"] == "unconfirmed_answers"
    assert len(r.json()["error"]["details"]) == 8
    res = client.post(f"/api/v1/attempts/{at['id']}/submit", json={"allow_unconfirmed": True}).json()
    assert {x["status"] for x in res["questions"]} == {"UNANSWERED"}
    assert res["score"] == 0 and res["max_score"] == 8


def test_full_correct_attempt_grades_and_reproduces(client, demo):
    at, q, elev = answer_all_correctly(client, demo)
    res = client.post(f"/api/v1/attempts/{at['id']}/submit", json={}).json()
    by = {x["key"]: x for x in res["questions"]}
    assert by["q_text"]["status"] == "PENDING_MANUAL"
    for k in ("q_dropdown", "q_point", "q_line", "q_polygon", "q_classify", "q_line_points", "q_numeric"):
        assert by[k]["status"] == "CORRECT", (k, by[k])
    assert by["q_point"]["details"]["distance_m"] < 50
    assert by["q_polygon"]["details"]["iou"] == pytest.approx(1.0, abs=1e-6)
    assert by["q_numeric"]["details"]["expected"] == pytest.approx(elev)
    assert by["q_numeric"]["details"]["reference"]["dataset_id"] == "demo-synthetic-terrain"
    assert res["score"] == 7 and res["max_score"] == 8 and res["grading_status"] == "PENDING_REVIEW"
    from app.services.grading.engine import ENGINE_VERSION

    assert res["engine_version"] == ENGINE_VERSION

    v = client.post(f"/api/v1/attempts/{at['id']}/results/verify").json()
    assert v["reproducible"] is True and v["different_question_ids"] == []

    # manual review of the open text completes the grading
    r = client.post(f"/api/v1/attempts/{at['id']}/results/{q['q_text']['id']}/review",
                    json={"score": 0.5, "comment": "חלקי", "reviewer": "מדריך"}).json()
    rt = next(x for x in r["questions"] if x["key"] == "q_text")
    assert rt["status"] == "REVIEWED" and rt["score"] == 0.5 and rt["auto_status"] == "PENDING_MANUAL"
    assert r["score"] == 7.5 and r["grading_status"] == "COMPLETE"
    # review does not alter the automatic result → still reproducible
    assert client.post(f"/api/v1/attempts/{at['id']}/results/verify").json()["reproducible"] is True
    bad = client.post(f"/api/v1/attempts/{at['id']}/results/{q['q_dropdown']['id']}/review",
                      json={"score": 1, "reviewer": "x"})
    assert bad.status_code == 422
    too_high = client.post(f"/api/v1/attempts/{at['id']}/results/{q['q_text']['id']}/review",
                           json={"score": 5, "reviewer": "x"})
    assert too_high.status_code == 422


def test_wrong_answers_are_incorrect(client, demo):
    at, q = start(client, demo)
    area_id = demo["area"]["id"]
    put(client, at, q["q_dropdown"], {"option_id": "spring"})
    put(client, at, q["q_point"], {"feature_id": feat(client, at, q["q_point"], "POINT (0.03 0.03)", area_id)["id"]})
    put(client, at, q["q_numeric"], {"value": -500, "unit": "m"})
    res = client.post(f"/api/v1/attempts/{at['id']}/submit", json={"allow_unconfirmed": True}).json()
    by = {x["key"]: x for x in res["questions"]}
    assert by["q_dropdown"]["status"] == "INCORRECT"
    assert by["q_point"]["status"] == "INCORRECT" and by["q_point"]["details"]["distance_m"] > 500
    assert by["q_numeric"]["status"] == "INCORRECT"


def test_submission_locks_everything_and_snapshot_is_immutable(client, demo):
    at, q, _ = answer_all_correctly(client, demo)
    fid = next(a for a in client.get(f"/api/v1/attempts/{at['id']}").json()["answers"] if a["question_key"] == "q_point")["value"]["feature_id"]
    client.post(f"/api/v1/attempts/{at['id']}/submit", json={})
    assert client.post(f"/api/v1/attempts/{at['id']}/submit", json={}).status_code == 409
    r = client.put(f"/api/v1/attempts/{at['id']}/answers/{q['q_text']['id']}", json={"value": {"text": "y"}})
    assert r.status_code == 409
    assert client.patch(f"/api/v1/features/{fid}", json={"wkt": "POINT (0.04 0.04)"}).status_code == 409
    assert client.delete(f"/api/v1/features/{fid}").status_code == 409
    assert client.get(f"/api/v1/features/{fid}").json()["properties"]["locked"] is True
    r = client.post("/api/v1/features", json={"role": "student_answer", "label": "x", "wkt": "POINT (0.03 0.03)",
                                              "properties": {"attempt_id": at["id"], "question_key": "q_point"}})
    assert r.status_code == 409

    # a later exercise version does not change the submitted grading
    body = {"name": "v2", "simulation_area_id": demo["area"]["id"],
            "questions": [{"key": "q_dropdown", "type": "dropdown", "title": "t", "prompt": "p",
                           "options": [{"id": "x", "label": "x"}, {"id": "y", "label": "y"}],
                           "grading": {"correct_option_id": "y"}}]}
    assert client.post(f"/api/v1/exercises/{demo['exercise']['id']}/versions", json=body).status_code == 201
    res = client.get(f"/api/v1/attempts/{at['id']}/results").json()
    assert len(res["questions"]) == 8 and res["score"] == 7
    assert client.post(f"/api/v1/attempts/{at['id']}/results/verify").json()["reproducible"] is True


def test_results_require_submission(client, demo):
    at, _ = start(client, demo)
    assert client.get(f"/api/v1/attempts/{at['id']}/results").status_code == 409


def test_invalid_grading_definition_rejected_at_creation(client, demo):
    body = {"name": "t", "simulation_area_id": demo["area"]["id"],
            "questions": [{"key": "p", "type": "select_point", "title": "t", "prompt": "p",
                           "grading": {"accepted_point": {"lon": 0.03, "lat": 0.03}}}]}  # no tolerance → refused
    r = client.post("/api/v1/exercises", json=body)
    assert r.status_code == 422 and r.json()["error"]["code"] == "invalid_exercise_definition"
    assert "tolerance_m" in " ".join(r.json()["error"]["details"])


def test_answer_with_several_objects(client, demo):
    """Question config "multiple": the answer is several points / polygons; graded together (engine 1.2.0)."""
    area_id = demo["area"]["id"]
    body = {"name": "רב-אובייקטים", "simulation_area_id": area_id, "questions": [
        {"key": "pts", "type": "select_point", "title": "שתי נקודות", "prompt": "p", "multiple": True,
         "grading": {"accepted_points": [{"lon": 0.03, "lat": 0.03}, {"lon": 0.04, "lat": 0.04}], "tolerance_m": 20}},
        {"key": "polys", "type": "draw_polygon", "title": "שני שטחים", "prompt": "p", "multiple": True,
         "grading": {"reference_wkt": "MULTIPOLYGON (((0.02 0.02, 0.025 0.02, 0.025 0.025, 0.02 0.025, 0.02 0.02)),"
                                      " ((0.04 0.02, 0.045 0.02, 0.045 0.025, 0.04 0.025, 0.04 0.02)))",
                     "min_iou": 0.9}},
        {"key": "one", "type": "draw_line", "title": "קו אחד", "prompt": "p",
         "grading": {"reference_wkt": "LINESTRING (0.02 0.02, 0.03 0.03)", "buffer_m": 20, "min_coverage": 0.9}},
    ]}
    r = client.post("/api/v1/exercises", json=body)
    assert r.status_code == 201, r.text
    at = client.post("/api/v1/attempts", json={"exercise_id": r.json()["id"], "participant_name": "נ"}).json()
    q = {x["key"]: x for x in at["exercise_version"]["questions"]}
    assert q["pts"]["config"]["multiple"] is True

    p1, p2 = (feat(client, at, q["pts"], w, area_id)["id"] for w in ("POINT (0.04 0.04)", "POINT (0.03 0.03001)"))
    put(client, at, q["pts"], {"feature_ids": [p1, p2]})
    a = feat(client, at, q["polys"], "POLYGON ((0.02 0.02, 0.025 0.02, 0.025 0.025, 0.02 0.025, 0.02 0.02))", area_id)
    b = feat(client, at, q["polys"], "POLYGON ((0.04 0.02, 0.045 0.02, 0.045 0.025, 0.04 0.025, 0.04 0.02))", area_id)
    put(client, at, q["polys"], {"feature_ids": [a["id"], b["id"]]})
    # a single-object question refuses several objects
    l1 = feat(client, at, q["one"], "LINESTRING (0.02 0.02, 0.03 0.03)", area_id)["id"]
    l2 = feat(client, at, q["one"], "LINESTRING (0.02 0.021, 0.03 0.031)", area_id)["id"]
    r = client.put(f"/api/v1/attempts/{at['id']}/answers/{q['one']['id']}",
                   json={"value": {"feature_ids": [l1, l2]}, "status": "CONFIRMED"})
    assert r.status_code == 422
    put(client, at, q["one"], {"feature_ids": [l1]})

    res = client.post(f"/api/v1/attempts/{at['id']}/submit", json={}).json()
    by = {x["key"]: x for x in res["questions"]}
    assert by["pts"]["status"] == "CORRECT" and by["pts"]["details"]["missing_points"] == 0
    assert by["polys"]["status"] == "CORRECT" and all(p["iou"] > 0.99 for p in by["polys"]["details"]["pairs"])
    assert by["one"]["status"] == "CORRECT"
    assert client.post(f"/api/v1/attempts/{at['id']}/results/verify").json()["reproducible"] is True


def _line_and_points(demo):
    q = next(x for x in demo["exercise"]["version"]["questions"] if x["key"] == "q_line_points")
    return q["config"]["line_feature_id"], q["config"]["line_point_ids"]


def test_mixed_answer_points_lines_polygons(client, demo):
    """draw_mixed: any combination of points / lines / polygons, scored per kind (engine 1.3.0)."""
    area_id = demo["area"]["id"]
    ref = ("GEOMETRYCOLLECTION (POINT (0.03 0.03), LINESTRING (0.02 0.02, 0.03 0.03), "
           "POLYGON ((0.04 0.02, 0.045 0.02, 0.045 0.025, 0.04 0.025, 0.04 0.02)))")
    grading = {"reference_wkt": ref, "points_full_m": 10, "points_zero_m": 100, "lines_full_m": 10, "lines_zero_m": 100,
               "polygons_full_iou": 0.9, "polygons_zero_iou": 0.2}
    body = {"name": "משולב", "simulation_area_id": area_id, "questions": [
        {"key": "mix", "type": "draw_mixed", "title": "t", "prompt": "p", "grading": grading}]}
    r = client.post("/api/v1/exercises", json=body)
    assert r.status_code == 201, r.text
    bad = {**body, "questions": [{**body["questions"][0], "grading": {"reference_wkt": ref}}]}  # no thresholds
    assert client.post("/api/v1/exercises", json=bad).status_code == 422

    def attempt(*wkts):
        at = client.post("/api/v1/attempts", json={"exercise_id": r.json()["id"], "participant_name": "נ"}).json()
        q = at["exercise_version"]["questions"][0]
        ids = [feat(client, at, q, w, area_id)["id"] for w in wkts]
        put(client, at, q, {"feature_ids": ids})
        return client.post(f"/api/v1/attempts/{at['id']}/submit", json={}).json()["questions"][0]

    full = attempt("POINT (0.03 0.03)", "LINESTRING (0.02 0.02, 0.03 0.03)",
                   "POLYGON ((0.04 0.02, 0.045 0.02, 0.045 0.025, 0.04 0.025, 0.04 0.02))")
    assert full["status"] == "CORRECT" and set(full["details"]["kinds"]) == {"points", "lines", "polygons"}
    part = attempt("POINT (0.03 0.03)", "LINESTRING (0.02 0.02, 0.03 0.03)")  # polygon missing
    assert part["status"] == "PARTIAL" and abs(part["score"] - 2 / 3) < 1e-6


def test_several_points_on_a_line_and_a_question_per_point(client, demo):
    area_id = demo["area"]["id"]
    line_id, lp_ids = _line_and_points(demo)
    opts = [{"id": "a", "label": "תלול"}, {"id": "b", "label": "מתון"}]
    body = {"name": "קו", "simulation_area_id": area_id, "questions": [
        {"key": "pts", "type": "point_on_line", "title": "t", "prompt": "p", "line_feature_id": line_id, "multiple": True,
         "grading": {"accepted_feature_ids": lp_ids[:2], "tolerance_m": 50}},
        {"key": "pq", "type": "line_point_questions", "title": "t", "prompt": "p", "line_feature_id": line_id,
         "given_feature_ids": [line_id],
         "point_questions": [{"point_id": lp_ids[0], "prompt": "שיפוע כאן?", "options": opts},
                             {"point_id": lp_ids[1], "prompt": "ומה כאן?", "options": opts}],
         "grading": {"correct": {lp_ids[0]: "a", lp_ids[1]: "b"}, "scoring": "per_point"}},
    ]}
    r = client.post("/api/v1/exercises", json=body)
    assert r.status_code == 201, r.text
    at = client.post("/api/v1/attempts", json={"exercise_id": r.json()["id"], "participant_name": "נ"}).json()
    q = {x["key"]: x for x in at["exercise_version"]["questions"]}
    assert q["pq"]["config"]["given_feature_ids"] == [line_id]
    lps = client.get(f"/api/v1/simulation-areas/{area_id}/features").json()
    wkt = {f["id"]: f["geometry_wkt"] for f in lps}
    mine = [feat(client, at, q["pts"], wkt[i], area_id, parent_feature_id=line_id, snap_to_parent=True,
                 properties={"attempt_id": at["id"], "question_key": "pts", "kind": "line_point"})["id"] for i in lp_ids[:2]]
    put(client, at, q["pts"], {"feature_ids": mine})
    r2 = client.put(f"/api/v1/attempts/{at['id']}/answers/{q['pq']['id']}",
                    json={"value": {"answers": {lp_ids[0]: "a"}}, "status": "CONFIRMED"})
    assert r2.status_code == 422  # every point must be answered
    put(client, at, q["pq"], {"answers": {lp_ids[0]: "a", lp_ids[1]: "a"}})
    res = {x["key"]: x for x in client.post(f"/api/v1/attempts/{at['id']}/submit", json={}).json()["questions"]}
    assert res["pts"]["status"] == "CORRECT"
    assert res["pq"]["status"] == "PARTIAL" and abs(res["pq"]["score"] - 0.5) < 1e-6
