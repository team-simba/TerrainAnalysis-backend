"""Instructor mode: password, protected authoring, results policy, Excel reference rows, grading trials,
point-on-line questions."""

from __future__ import annotations

import io

import pytest
from openpyxl import Workbook

H = "X-Admin-Token"


@pytest.fixture()
def area(client):
    return client.post("/api/v1/demo/setup").json()["simulation_area"]


def _anon(client):
    """A trainee: same app, no instructor token."""
    token = client.headers.pop(H)
    return token


def _exam(area_id, questions, **kw):
    return {"name": "מבחן", "simulation_area_id": area_id, "questions": questions, **kw}


POLY_REF = "POLYGON ((0.02 0.02, 0.03 0.02, 0.03 0.03, 0.02 0.03, 0.02 0.02))"


def _poly_q(**grading):
    return {"key": "poly", "type": "draw_polygon", "title": "שטח", "prompt": "סמנו את השטח", "points": 10,
            "grading": {"reference_wkt": POLY_REF, **grading}}


def test_password_flow(client):
    assert client.get("/api/v1/admin/auth/status").json() == {"configured": True, "authenticated": True}
    assert client.post("/api/v1/admin/auth/setup", json={"password": "x1234"}).status_code == 409
    assert client.post("/api/v1/admin/auth/login", json={"password": "nope"}).status_code == 401
    ok = client.post("/api/v1/admin/auth/login", json={"password": "test-pass"})
    assert ok.status_code == 200 and len(ok.json()["token"]) > 20
    assert client.post("/api/v1/admin/auth/change", json={"current": "test-pass", "new": "ab"}).status_code == 422
    r = client.post("/api/v1/admin/auth/change", json={"current": "test-pass", "new": "new-pass"})
    assert r.status_code == 200
    # changing the password ends all sessions; the returned token is the new one
    assert client.get("/api/v1/admin/attempts").status_code == 401
    client.headers[H] = r.json()["token"]
    assert client.get("/api/v1/admin/attempts").status_code == 200


def test_authoring_requires_instructor(client, area):
    ex = client.post("/api/v1/exercises", json=_exam(area["id"], [_poly_q(full_iou=0.9, zero_iou=0.5)],
                                                     status="DRAFT")).json()
    _anon(client)
    assert client.post("/api/v1/exercises", json=_exam(area["id"], [_poly_q(min_iou=0.5)])).status_code == 401
    assert client.get(f"/api/v1/exercises/{ex['id']}", params={"include_grading": True}).status_code == 401
    assert client.get(f"/api/v1/exercises/{ex['id']}").json()["version"]["questions"][0]["grading"] is None
    assert ex["id"] not in {e["id"] for e in client.get("/api/v1/exercises").json()}  # drafts hidden
    assert client.get("/api/v1/admin/attempts").status_code == 401
    assert client.post("/api/v1/admin/grading/preview", json={
        "type": "draw_polygon", "grading": {"reference_wkt": POLY_REF, "min_iou": 0.5}, "answer_wkt": POLY_REF,
    }).status_code == 401


def _submit_polygon(client, area, ex, wkt, name="נבחן", number="1234567"):
    at = client.post("/api/v1/attempts", json={"exercise_id": ex["id"], "participant_name": name,
                                               "participant_number": number}).json()
    assert at["participant_number"] == number
    q = at["exercise_version"]["questions"][0]
    f = client.post("/api/v1/features", json={
        "role": "student_answer", "label": "t", "wkt": wkt, "simulation_area_id": area["id"],
        "properties": {"attempt_id": at["id"], "question_key": q["key"]}}).json()
    client.put(f"/api/v1/attempts/{at['id']}/answers/{q['id']}", json={"value": {"feature_id": f["id"]},
                                                                        "status": "CONFIRMED"})
    return at, client.post(f"/api/v1/attempts/{at['id']}/submit", json={}).json()


def test_results_after_release(client, area):
    ex = client.post("/api/v1/exercises", json=_exam(area["id"], [_poly_q(full_iou=0.9, zero_iou=0.5)],
                                                     results_policy="after_release")).json()
    assert ex["results_policy"] == "after_release" and ex["results_released"] is False
    token = _anon(client)
    at, res = _submit_polygon(client, area, ex, POLY_REF)
    assert res["results_visible"] is False and res["score"] is None and res["questions"] == []
    assert client.get(f"/api/v1/attempts/{at['id']}/results").json()["results_visible"] is False

    client.headers[H] = token
    full = client.get(f"/api/v1/attempts/{at['id']}/results").json()
    assert full["results_visible"] is True and full["score"] == 10
    rows = client.get("/api/v1/admin/attempts", params={"exercise_id": ex["id"]}).json()
    assert rows[0]["participant_number"] == "1234567" and rows[0]["score"] == 10
    r = client.patch(f"/api/v1/admin/exercises/{ex['id']}", json={"results_released": True})
    assert r.status_code == 200 and r.json()["results_released"] is True

    _anon(client)
    assert client.get(f"/api/v1/attempts/{at['id']}/results").json()["score"] == 10


def test_trial_regrades_without_changing_stored_results(client, area):
    ex = client.post("/api/v1/exercises", json=_exam(area["id"], [_poly_q(full_iou=0.95, zero_iou=0.9)])).json()
    near = "POLYGON ((0.02 0.02, 0.029 0.02, 0.029 0.03, 0.02 0.03, 0.02 0.02))"  # IoU 0.9
    at, res = _submit_polygon(client, area, ex, near)
    assert res["questions"][0]["score"] == pytest.approx(0, abs=1e-6)

    preview = client.post("/api/v1/admin/grading/preview", json={
        "type": "draw_polygon", "points": 10, "answer_wkt": near,
        "grading": {"reference_wkt": POLY_REF, "full_iou": 0.95, "zero_iou": 0.85}}).json()
    assert preview["status"] == "PARTIAL" and preview["details"]["iou"] == pytest.approx(0.9, abs=1e-3)
    assert preview["score"] == pytest.approx(5, abs=0.05)

    trial = client.post(f"/api/v1/admin/exercises/{ex['id']}/trial", json={
        "question_key": "poly", "grading": {"reference_wkt": POLY_REF, "full_iou": 0.8, "zero_iou": 0.5}}).json()
    row = trial["rows"][0]
    assert row["participant_name"] == "נבחן" and row["trial"]["score"] == pytest.approx(10)
    assert row["stored_score"] == pytest.approx(0, abs=1e-6)
    assert row["answer_wkt"].startswith("POLYGON")
    # read-only: stored results unchanged
    assert client.get(f"/api/v1/attempts/{at['id']}/results").json()["score"] == pytest.approx(0, abs=1e-6)
    bad = client.post(f"/api/v1/admin/exercises/{ex['id']}/trial",
                      json={"question_key": "poly", "grading": {"reference_wkt": POLY_REF, "full_iou": 0.5}})
    assert bad.status_code == 422


def _upload(client, rows):
    wb = Workbook()
    ws = wb.active
    ws.append([None, "שם", "WKT"])
    for name, wkt in rows:
        ws.append([None, name, wkt])
    buf = io.BytesIO()
    wb.save(buf)
    r = client.post("/api/v1/imports/upload", files={"file": ("ref.xlsx", buf.getvalue())})
    assert r.status_code == 200, r.text
    return r.json()["token"]


def test_reference_rows_and_area_import(client, area):
    token = _upload(client, [("תשובה", POLY_REF), ("שבור", "POLYGON((0 0, 1 1"), ("ציר", "LINESTRING(0.02 0.02, 0.05 0.05)")])
    body = {"token": token, "source_crs": "EPSG:4326"}
    assert client.post("/api/v1/admin/references/rows", json=body).status_code == 422  # CRS must be confirmed
    rows = client.post("/api/v1/admin/references/rows", json={**body, "crs_confirmed": True}).json()
    assert [r["validity"] for r in rows] == ["VALID", "INVALID", "VALID"]
    assert rows[0]["geometry_type"] == "Polygon" and rows[0]["wkt"].startswith("POLYGON")
    assert rows[1]["wkt"] is None and rows[1]["issues"]

    created = client.post(f"/api/v1/admin/areas/{area['id']}/features/import", json={**body, "crs_confirmed": True})
    assert created.status_code == 200, created.text
    feats = created.json()
    assert [f["role"] for f in feats] == ["reference"] * 3
    assert feats[1]["validity"] == "INVALID"  # kept and flagged, never dropped
    assert feats[0]["containment"] == "INSIDE" and feats[0]["source_row"] == 2


def test_point_on_line_question(client, area):
    feats = client.get(f"/api/v1/simulation-areas/{area['id']}/features").json()
    line = next(f for f in feats if f["geometry_type"] == "LineString" and f["role"] == "reference")
    coords = line["geometry_geojson"]["coordinates"]
    target = coords[0]
    q = {"key": "pol", "type": "point_on_line", "title": "נקודה", "prompt": "סמנו", "points": 4,
         "line_feature_id": line["id"],
         "grading": {"accepted_point": {"lon": target[0], "lat": target[1]}, "full_m": 5, "zero_m": 100}}
    bad = dict(q)
    bad.pop("line_feature_id")
    assert client.post("/api/v1/exercises", json=_exam(area["id"], [bad])).status_code == 422
    ex = client.post("/api/v1/exercises", json=_exam(area["id"], [q])).json()
    at = client.post("/api/v1/attempts", json={"exercise_id": ex["id"], "participant_name": "נ"}).json()
    qq = at["exercise_version"]["questions"][0]
    other = client.post("/api/v1/features", json={
        "role": "student_answer", "label": "x", "wkt": f"POINT({target[0]} {target[1]})",
        "simulation_area_id": area["id"], "properties": {"attempt_id": at["id"], "question_key": "pol"}}).json()
    r = client.put(f"/api/v1/attempts/{at['id']}/answers/{qq['id']}", json={"value": {"feature_id": other["id"]}})
    assert r.status_code == 422  # not a point on the question's line
    lp = client.post("/api/v1/features", json={
        "role": "student_answer", "label": "נקודה", "wkt": f"POINT({target[0]} {target[1]})",
        "simulation_area_id": area["id"], "parent_feature_id": line["id"], "snap_to_parent": True,
        "properties": {"attempt_id": at["id"], "question_key": "pol", "kind": "line_point"}}).json()
    r = client.put(f"/api/v1/attempts/{at['id']}/answers/{qq['id']}",
                   json={"value": {"feature_id": lp["id"]}, "status": "CONFIRMED"})
    assert r.status_code == 200, r.text
    res = client.post(f"/api/v1/attempts/{at['id']}/submit", json={}).json()
    assert res["questions"][0]["status"] == "CORRECT" and res["score"] == 4
