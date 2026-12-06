"""Help box: the instructor writes the text and uploads a presentation / video; everyone reads and downloads."""

from __future__ import annotations

H = "X-Admin-Token"


def test_help_text_and_files(client):
    assert client.get("/api/v1/help").json() == {"title": "", "text": "", "contact": "", "presentation": None, "video": None}
    r = client.put("/api/v1/admin/help", json={"title": "עזרה", "text": "  הסבר  ", "contact": "טל' 03-0000000"})
    assert r.status_code == 200 and r.json()["text"] == "הסבר"

    pdf = b"%PDF-1.4 test"
    r = client.post("/api/v1/admin/help/files/presentation", files={"file": ("מצגת הסבר.pdf", pdf, "application/pdf")})
    assert r.status_code == 200 and r.json()["presentation"]["name"] == "מצגת הסבר.pdf"
    assert client.post("/api/v1/admin/help/files/presentation",
                       files={"file": ("x.exe", b"MZ", "application/octet-stream")}).status_code == 400
    assert client.post("/api/v1/admin/help/files/video", files={"file": ("v.mp4", b"", "video/mp4")}).status_code == 400
    assert client.post("/api/v1/admin/help/files/other", files={"file": ("v.mp4", b"1", "video/mp4")}).status_code == 422
    r = client.post("/api/v1/admin/help/files/video", files={"file": ("v.mp4", b"\x00\x01video", "video/mp4")})
    assert r.json()["video"]["size"] == 7

    token = client.headers.pop(H)  # anyone (no instructor) reads and downloads, but cannot change
    try:
        h = client.get("/api/v1/help").json()
        assert h["contact"] == "טל' 03-0000000" and h["presentation"]["size"] == len(pdf)
        d = client.get("/api/v1/help/files/presentation")
        assert d.status_code == 200 and d.content == pdf and "attachment" in d.headers["content-disposition"]
        assert client.get("/api/v1/help/files/video").content == b"\x00\x01video"
        assert client.put("/api/v1/admin/help", json={"text": "x"}).status_code == 401
        assert client.delete("/api/v1/admin/help/files/video").status_code == 401
    finally:
        client.headers[H] = token
    assert client.delete("/api/v1/admin/help/files/video").json()["video"] is None
    assert client.get("/api/v1/help/files/video").status_code == 404
    assert client.get("/api/v1/help").json()["text"] == "הסבר"  # files and text are independent
