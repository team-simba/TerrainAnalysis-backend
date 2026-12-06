"""Intro video of an exam: instructor adds / replaces / removes it; trainees stream it (with range requests)."""

from __future__ import annotations

H = "X-Admin-Token"
VIDEO = b"\x00\x00\x00\x18ftypmp42" + bytes(range(256)) * 40  # content is not inspected, only stored / served


def _exam(client):
    area = client.post("/api/v1/demo/setup").json()["simulation_area"]
    return client.get("/api/v1/exercises", params={"simulation_area_id": area["id"]}).json()[0]


def test_upload_stream_replace_delete(client, data_dir):
    ex = _exam(client)
    assert ex["intro_video"] is None
    url = f"/api/v1/admin/exercises/{ex['id']}/intro-video"
    r = client.post(url, files={"file": ("פתיחה.mp4", VIDEO, "video/mp4")})
    assert r.status_code == 200, r.text
    assert r.json() == {"name": "פתיחה.mp4", "content_type": "video/mp4", "size": len(VIDEO)}
    assert client.get(f"/api/v1/exercises/{ex['id']}").json()["intro_video"]["name"] == "פתיחה.mp4"

    # trainees (no admin token) can watch it, including seeking (range requests)
    token = client.headers.pop(H)
    full = client.get(f"/api/v1/exercises/{ex['id']}/intro-video")
    assert full.status_code == 200 and full.content == VIDEO and full.headers["content-type"] == "video/mp4"
    part = client.get(f"/api/v1/exercises/{ex['id']}/intro-video", headers={"Range": "bytes=10-19"})
    assert part.status_code == 206 and part.content == VIDEO[10:20]
    assert client.post(url, files={"file": ("x.mp4", VIDEO, "video/mp4")}).status_code == 401  # instructor only
    client.headers[H] = token

    # replacing removes the old file; unsupported types are refused
    client.post(url, files={"file": ("שני.webm", b"webm-bytes", "video/webm")})
    files = list((data_dir / "media").iterdir())
    assert len(files) == 1 and files[0].suffix == ".webm"
    assert client.post(url, files={"file": ("x.exe", b"MZ", "application/octet-stream")}).status_code == 400

    assert client.delete(url).status_code == 204
    assert list((data_dir / "media").iterdir()) == []
    assert client.get(f"/api/v1/exercises/{ex['id']}/intro-video").status_code == 404
