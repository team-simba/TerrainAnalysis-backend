"""Exam access: one attempt per personal number (resumed, never duplicated) and password-locked exams."""

from __future__ import annotations

import pytest

H = "X-Admin-Token"
POLY_REF = "POLYGON ((0.02 0.02, 0.03 0.02, 0.03 0.03, 0.02 0.03, 0.02 0.02))"


@pytest.fixture()
def exam(client):
    area = client.post("/api/v1/demo/setup").json()["simulation_area"]
    q = {"key": "poly", "type": "draw_polygon", "title": "שטח", "prompt": "סמנו את השטח", "points": 10,
         "grading": {"reference_wkt": POLY_REF, "min_iou": 0.5}}
    r = client.post("/api/v1/exercises", json={"name": "מבחן", "simulation_area_id": area["id"], "questions": [q]})
    assert r.status_code == 201, r.text
    return r.json()


def _start(client, exam, name="ישראל ישראלי", number="1234567", **kw):
    return client.post("/api/v1/attempts", json={"exercise_id": exam["id"], "participant_name": name,
                                                 "participant_number": number, **kw})


def test_personal_number_resumes_the_open_attempt(client, exam):
    first = _start(client, exam)
    assert first.status_code == 201
    # the same personal number with a different (or mistyped) name continues the same attempt
    again = _start(client, exam, name="ישראל")
    assert again.status_code == 200 and again.json()["id"] == first.json()["id"] and again.json()["resumed"]
    assert first.json()["resumed"] is False
    other = _start(client, exam, number="7654321")
    assert other.status_code == 201 and other.json()["id"] != first.json()["id"]
    rows = client.get(f"/api/v1/attempts?exercise_id={exam['id']}").json()
    assert sorted(r["participant_number"] for r in rows) == ["1234567", "7654321"]
    # after submitting, the same number cannot open a second attempt
    assert client.post(f"/api/v1/attempts/{first.json()['id']}/submit", json={"allow_unconfirmed": True}).status_code == 200
    blocked = _start(client, exam)
    assert blocked.status_code == 409 and blocked.json()["error"]["code"] == "already_submitted"


def test_locked_exam_needs_its_password(client, exam):
    r = client.patch(f"/api/v1/admin/exercises/{exam['id']}", json={"access_password": "ab"})
    assert r.status_code == 422  # too short
    r = client.patch(f"/api/v1/admin/exercises/{exam['id']}", json={"access_password": "sod-1234"})
    assert r.status_code == 200 and r.json()["locked"] is True
    # the instructor can look the password up (list and detail); trainees never see it
    assert r.json()["access_password"] == "sod-1234"
    assert client.get(f"/api/v1/exercises/{exam['id']}").json()["access_password"] == "sod-1234"
    token = client.headers.pop(H)  # a trainee
    try:
        assert client.get(f"/api/v1/exercises/{exam['id']}").json()["locked"] is True
        assert client.get(f"/api/v1/exercises/{exam['id']}").json()["access_password"] is None
        assert "sod-1234" not in client.get("/api/v1/exercises").text
        assert _start(client, exam).json()["error"]["code"] == "exam_locked"
        assert _start(client, exam, password="wrong").json()["error"]["code"] == "wrong_exam_password"
        ok = _start(client, exam, password="sod-1234")
        assert ok.status_code == 201
        # resuming needs it too
        assert _start(client, exam).status_code == 403
        assert _start(client, exam, password="sod-1234").json()["id"] == ok.json()["id"]
        # only the instructor changes it
        assert client.patch(f"/api/v1/admin/exercises/{exam['id']}", json={"access_password": ""}).status_code == 401
    finally:
        client.headers[H] = token
    r = client.patch(f"/api/v1/admin/exercises/{exam['id']}", json={"access_password": ""})
    assert r.json()["locked"] is False
    assert _start(client, exam, number="999").status_code == 201


def test_measuring_can_be_switched_off_per_exam(client, exam):
    assert client.get(f"/api/v1/exercises/{exam['id']}").json()["version"]["allow_measure"] is True
    body = client.get(f"/api/v1/exercises/{exam['id']}?include_grading=true").json()
    q = body["version"]["questions"][0]
    new = {"name": body["name"], "simulation_area_id": body["simulation_area_id"], "allow_measure": False,
           "questions": [{"key": q["key"], "type": q["type"], "title": q["title"], "prompt": q["prompt"],
                          "points": q["points"], "grading": q["grading"]}]}
    r = client.post(f"/api/v1/exercises/{exam['id']}/versions", json=new)
    assert r.status_code == 201, r.text
    assert r.json()["version"]["allow_measure"] is False
    assert _start(client, exam).json()["exercise_version"]["allow_measure"] is False
