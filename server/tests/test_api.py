"""Tests for the Playlist TTS companion server (network/TTS mocked)."""

import json
from urllib.parse import unquote

import pytest
from fastapi.testclient import TestClient

from app import main

client = TestClient(main.app)

ARTICLE_HTML = b"""<!doctype html>
<html><head><title>Example Article</title></head>
<body>
  <nav>Navigation menu junk</nav>
  <article>
    <h1>Example Article</h1>
    <p>This is the first real paragraph of the article body.</p>
    <p>And a second paragraph with <a href="https://example.com">a link</a>.</p>
  </article>
</body></html>"""


@pytest.fixture(autouse=True)
def _clean_env(monkeypatch):
    monkeypatch.delenv("PLAYLIST_TTS_TOKEN", raising=False)
    monkeypatch.delenv("PLAYLIST_TTS_ALLOW_PRIVATE_URLS", raising=False)


def test_health():
    resp = client.get("/health")
    assert resp.status_code == 200
    data = resp.json()
    assert data["status"] == "ok"
    assert isinstance(data["batchTts"], bool)
    assert isinstance(data["pdfParsing"], bool)


def test_fetch_blocks_private_addresses():
    resp = client.post("/fetch", json={"url": "http://127.0.0.1/admin"})
    assert resp.status_code == 400
    assert "SSRF" in resp.json()["detail"]


def test_fetch_blocks_non_http():
    resp = client.post("/fetch", json={"url": "file:///etc/passwd"})
    assert resp.status_code == 400


def test_fetch_article(monkeypatch):
    async def fake_fetch(url, max_bytes, accept="text/html"):
        assert url == "https://example.com/article"
        return ARTICLE_HTML, "text/html; charset=utf-8", "https://example.com/article"

    monkeypatch.setattr(main, "fetch_url_bytes", fake_fetch)
    resp = client.post("/fetch", json={"url": "https://example.com/article"})
    assert resp.status_code == 200
    data = resp.json()
    assert data["kind"] == "article"
    assert "Example Article" in data["title"]
    assert "first real paragraph" in data["markdown"]


def test_fetch_article_defaults_to_focus(monkeypatch):
    seen = {}

    async def fake_fetch(url, max_bytes, accept="text/html"):
        return ARTICLE_HTML, "text/html; charset=utf-8", url

    def fake_extract(html, focus=True):
        seen["focus"] = focus
        return "Example Article", "focused markdown", focus

    monkeypatch.setattr(main, "fetch_url_bytes", fake_fetch)
    monkeypatch.setattr(main, "extract_article", fake_extract)
    resp = client.post("/fetch", json={"url": "https://example.com/article"})
    assert resp.status_code == 200
    assert seen["focus"] is True
    assert resp.json()["articleFocusApplied"] is True


def test_fetch_article_without_focus_keeps_page_chrome(monkeypatch):
    async def fake_fetch(url, max_bytes, accept="text/html"):
        return ARTICLE_HTML, "text/html; charset=utf-8", url

    monkeypatch.setattr(main, "fetch_url_bytes", fake_fetch)
    resp = client.post(
        "/fetch",
        json={"url": "https://example.com/article", "articleFocus": False},
    )
    assert resp.status_code == 200
    data = resp.json()
    assert data["articleFocusApplied"] is False
    assert "Navigation menu junk" in data["markdown"]
    assert "first real paragraph" in data["markdown"]


def test_extract_article_falls_back_when_focused_extraction_empty():
    html = (
        "<!doctype html><html><head><title>List Page</title></head>"
        "<body><ul><li>One</li><li>Two</li></ul></body></html>"
    )
    title, markdown, applied_focus = main.extract_article(html, focus=True)
    assert title == "List Page"
    assert applied_focus is False
    assert "- One" in markdown
    assert "- Two" in markdown


def test_fetch_pdf_bytes(monkeypatch):
    async def fake_fetch(url, max_bytes, accept="text/html"):
        return b"%PDF-1.7 fake-bytes", "application/pdf", url

    monkeypatch.setattr(main, "fetch_url_bytes", fake_fetch)
    resp = client.get("/fetch-pdf", params={"url": "https://arxiv.org/pdf/2401.00001.pdf"})
    assert resp.status_code == 200
    assert resp.headers["content-type"] == "application/pdf"
    assert resp.content.startswith(b"%PDF")


def test_fetch_pdf_rejects_html(monkeypatch):
    async def fake_fetch(url, max_bytes, accept="text/html"):
        return b"<html>nope</html>", "text/html", url

    monkeypatch.setattr(main, "fetch_url_bytes", fake_fetch)
    resp = client.get("/fetch-pdf", params={"url": "https://example.com/not-a-pdf"})
    assert resp.status_code == 415


def _parse_lines(resp) -> list[dict]:
    return [json.loads(line) for line in resp.text.splitlines() if line.strip()]


def test_parse_pdf_from_bytes(monkeypatch):
    monkeypatch.setattr(main, "_liteparse_available", lambda: True)

    def fake_events(data):
        assert data.startswith(b"%PDF")
        yield {"type": "progress", "progress": {"phase": "preparing-models"}}
        yield {
            "type": "progress",
            "progress": {"phase": "parsing", "startPage": 1, "endPage": 1, "totalPages": 2, "etaMs": 45000},
        }
        yield {"type": "done", "markdown": "# Parsed\n\nBody text."}

    monkeypatch.setattr(main, "_parse_pdf_events", fake_events)
    resp = client.post(
        "/parse-pdf",
        content=b"%PDF-1.7 fake-bytes",
        headers={"Content-Type": "application/octet-stream"},
    )
    assert resp.status_code == 200
    assert resp.headers["content-type"] == "application/x-ndjson"
    events = _parse_lines(resp)
    assert events[0] == {"type": "progress", "progress": {"phase": "preparing-models"}}
    assert events[1]["progress"]["etaMs"] == 45000
    assert events[-1] == {"type": "done", "markdown": "# Parsed\n\nBody text."}


def test_parse_pdf_from_url(monkeypatch):
    monkeypatch.setattr(main, "_liteparse_available", lambda: True)

    async def fake_fetch(url, max_bytes, accept="text/html"):
        assert url == "https://arxiv.org/pdf/2401.00001.pdf"
        return b"%PDF-1.7 fake-bytes", "application/pdf", url

    monkeypatch.setattr(main, "fetch_url_bytes", fake_fetch)
    monkeypatch.setattr(
        main, "_parse_pdf_events", lambda data: iter([{"type": "done", "markdown": "url markdown"}])
    )
    resp = client.post("/parse-pdf", json={"url": "https://arxiv.org/pdf/2401.00001.pdf"})
    assert resp.status_code == 200
    assert _parse_lines(resp) == [{"type": "done", "markdown": "url markdown"}]


def test_parse_pdf_unavailable_without_liteparse(monkeypatch):
    monkeypatch.setattr(main, "_liteparse_available", lambda: False)
    resp = client.post("/parse-pdf", content=b"%PDF-1.7 fake-bytes")
    assert resp.status_code == 501


def test_parse_pdf_empty_body(monkeypatch):
    monkeypatch.setattr(main, "_liteparse_available", lambda: True)
    resp = client.post("/parse-pdf", content=b"")
    assert resp.status_code == 400


def test_parse_pdf_failure_streams_error_event(monkeypatch):
    monkeypatch.setattr(main, "_liteparse_available", lambda: True)

    def boom(data):
        raise RuntimeError("corrupt document")
        yield {}  # pragma: no cover - makes this a generator function

    monkeypatch.setattr(main, "_parse_pdf_events", boom)
    resp = client.post("/parse-pdf", content=b"%PDF-1.7 fake-bytes")
    # Streaming has begun, so the failure arrives as a final error event.
    assert resp.status_code == 200
    events = _parse_lines(resp)
    assert events[-1]["type"] == "error"
    assert "corrupt document" in events[-1]["detail"]


def test_parse_pdf_requires_token_when_configured(monkeypatch):
    monkeypatch.setenv("PLAYLIST_TTS_TOKEN", "s3cret")
    resp = client.post("/parse-pdf", content=b"%PDF-1.7 fake-bytes")
    assert resp.status_code == 401


def test_youtube_transcript_to_markdown(monkeypatch):
    def fake_snippets(video_id):
        assert video_id == "dQw4w9WgXcQ"
        return [
            {"text": "Hello world.", "start": 0.0, "duration": 1.5},
            {"text": "Second line.", "start": 2.0, "duration": 1.0},
            {"text": "Much later part.", "start": 301.0, "duration": 2.0},
        ]

    async def fake_title(url, video_id):
        return "My Video Title"

    monkeypatch.setattr(main, "_fetch_transcript_snippets", fake_snippets)
    monkeypatch.setattr(main, "_fetch_youtube_title", fake_title)
    resp = client.post("/youtube", json={"url": "https://www.youtube.com/watch?v=dQw4w9WgXcQ"})
    assert resp.status_code == 200
    data = resp.json()
    assert data["kind"] == "youtube"
    assert data["title"] == "My Video Title"
    assert "Hello world. Second line." in data["markdown"]
    assert "## Part at 5:01" in data["markdown"]


def test_batch_unavailable_without_ptts(monkeypatch):
    monkeypatch.setattr(main, "_ptts_available", lambda: False)
    resp = client.post("/tts/batch", json={"segments": ["Hello there."], "lang": "en"})
    assert resp.status_code == 501


def test_batch_returns_audio_and_manifest(monkeypatch):
    monkeypatch.setattr(main, "_ptts_available", lambda: True)

    def fake_synth(texts, lang, voice):
        assert texts == ["First segment.", "Second segment."]
        return b"RIFFfake-wav-bytes", "wav", [1.25, 2.5]

    monkeypatch.setattr(main, "_synth_batch", fake_synth)
    resp = client.post("/tts/batch", json={"segments": ["First segment.", "Second segment."], "lang": "en"})
    assert resp.status_code == 200
    assert resp.content == b"RIFFfake-wav-bytes"
    manifest = json.loads(unquote(resp.headers["x-manifest"]))
    assert manifest["format"] == "wav"
    assert manifest["durationsSec"] == [1.25, 2.5]


def test_voices_lists_catalog(monkeypatch):
    monkeypatch.setattr(main, "_ptts_available", lambda: True)
    monkeypatch.setattr(
        main,
        "_list_catalog_voices",
        lambda: [{"name": "Russell", "language": "en", "voice_id": "_6Aslh2DxfmnRLmP"}],
    )
    resp = client.get("/voices")
    assert resp.status_code == 200
    data = resp.json()
    assert data["batchTts"] is True
    assert data["voices"][0]["name"] == "Russell"


def test_voices_empty_when_ptts_missing(monkeypatch):
    monkeypatch.setattr(main, "_ptts_available", lambda: False)
    resp = client.get("/voices")
    assert resp.status_code == 200
    assert resp.json() == {"voices": [], "batchTts": False}


def test_token_required_when_configured(monkeypatch):
    monkeypatch.setenv("PLAYLIST_TTS_TOKEN", "s3cret")
    resp = client.post("/fetch", json={"url": "https://example.com/article"})
    assert resp.status_code == 401
    resp = client.post(
        "/fetch",
        json={"url": "https://example.com/article"},
        headers={"X-PTTS-Token": "s3cret"},
    )
    # Passes auth; fails later only if the network fetch fails in this env.
    assert resp.status_code != 401


def test_extract_youtube_id_shapes():
    assert main.extract_youtube_id("https://www.youtube.com/watch?v=abc123&t=9s") == "abc123"
    assert main.extract_youtube_id("https://youtu.be/xyz789") == "xyz789"
    assert main.extract_youtube_id("https://www.youtube.com/shorts/short1") == "short1"
    assert main.extract_youtube_id("https://example.com/watch?v=nope") == "nope"
