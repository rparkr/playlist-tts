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

    def fake_extract(html, mode="focused"):
        seen["mode"] = mode
        return "Example Article", "focused markdown", "focused"

    monkeypatch.setattr(main, "fetch_url_bytes", fake_fetch)
    monkeypatch.setattr(main, "extract_article_with_mode", fake_extract)
    resp = client.post("/fetch", json={"url": "https://example.com/article"})
    assert resp.status_code == 200
    assert seen["mode"] == "focused"
    assert resp.json()["articleFocusApplied"] is True
    assert resp.json()["articleMode"] == "focused"


def test_fetch_article_without_focus_applies_light_cleanup(monkeypatch):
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
    assert data["articleMode"] == "light"
    assert "Navigation menu junk" not in data["markdown"]
    assert "first real paragraph" in data["markdown"]


def test_fetch_article_full_mode_keeps_page_chrome(monkeypatch):
    async def fake_fetch(url, max_bytes, accept="text/html"):
        return ARTICLE_HTML, "text/html; charset=utf-8", url

    monkeypatch.setattr(main, "fetch_url_bytes", fake_fetch)
    resp = client.post(
        "/fetch",
        json={"url": "https://example.com/article", "articleFocus": False, "mode": "full"},
    )
    assert resp.status_code == 200
    data = resp.json()
    assert data["articleFocusApplied"] is False
    assert data["articleMode"] == "full"
    assert "Navigation menu junk" in data["markdown"]
    assert "first real paragraph" in data["markdown"]


def test_fetch_article_rejects_unknown_mode():
    resp = client.post("/fetch", json={"url": "https://example.com/article", "mode": "everything"})
    assert resp.status_code == 422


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
    # The fallback chain stops at light cleanup when it yields Markdown.
    _, markdown, applied_mode = main.extract_article_with_mode(html, "focused")
    assert applied_mode == "light"
    assert "- One" in markdown


def _long_paragraph(needle, words=45):
    return "<p>" + " ".join(["filler"] * (words - 1) + [needle]) + "</p>"


def test_light_cleanup_removes_site_chrome_around_article():
    html = """<!doctype html><html><head><title>Real Title</title></head><body>
      <header>Site header junk</header>
      <nav>Navigation junk</nav>
      <main><article>
        <header><h1>Real Title</h1><p>Byline stays here.</p></header>
        <p>First real paragraph of the piece.</p>
        <p>Second real paragraph of the piece.</p>
      </article></main>
      <aside>Sidebar junk</aside>
      <footer>Footer junk</footer>
    </body></html>"""
    _title, markdown, applied_mode = main.extract_article_with_mode(html, "light")
    assert applied_mode == "light"
    assert markdown.count("First real paragraph") == 1
    assert "Second real paragraph" in markdown
    # A header inside the article holds the title/byline: kept.
    assert "Byline stays here" in markdown
    for junk in ("Site header junk", "Navigation junk", "Sidebar junk", "Footer junk"):
        assert junk not in markdown


def test_light_cleanup_removes_non_content_forms_embeds_and_hidden():
    html = """<!doctype html><html><head><title>T</title>
      <script>var headScriptNeedle = 1;</script><style>.x{color:headStyleNeedle}</style></head>
      <body>
      <script>var bodyScriptNeedle = 1;</script>
      <style>.y{content:"bodyStyleNeedle"}</style>
      <noscript>noscriptNeedle text</noscript>
      <template><p>templateNeedle text</p></template>
      <form action="/search"><p>Search form labelNeedle</p><input value="inputNeedle"><button>buttonNeedle</button></form>
      <iframe src="https://example.com/embed">iframeNeedle fallback</iframe>
      <div hidden>hiddenAttrNeedle text</div>
      <div style="display: none">hiddenStyleNeedle text</div>
      <div aria-hidden="true">hiddenAriaNeedle text</div>
      <article><p>The real article paragraph survives cleanup.</p>
      <p><input type="checkbox" class="margin-toggle">A sidenote whose label text stays.</p></article>
      </body></html>"""
    _, markdown, applied_mode = main.extract_article_with_mode(html, "light")
    assert applied_mode == "light"
    assert "real article paragraph survives" in markdown
    assert "sidenote whose label text stays" in markdown
    for junk in (
        "headScriptNeedle",
        "headStyleNeedle",
        "bodyScriptNeedle",
        "bodyStyleNeedle",
        "noscriptNeedle",
        "templateNeedle",
        "Search form labelNeedle",
        "buttonNeedle",
        "iframeNeedle",
        "hiddenAttrNeedle",
        "hiddenStyleNeedle",
        "hiddenAriaNeedle",
    ):
        assert junk not in markdown


def test_light_cleanup_removes_ads_inside_article_only():
    html = """<!doctype html><html><head><title>T</title></head><body>
      <article>
        <p>Paragraph before the ad block.</p>
        <ins class="adsbygoogle" data-ad-client="ca-pub-1" data-ad-slot="42">adInsNeedle</ins>
        <div class="sponsored-box"><p>sponsoredNeedle copy</p></div>
        <p>Paragraph after the ad block.</p>
      </article>
    </body></html>"""
    _, markdown, _ = main.extract_article_with_mode(html, "light")
    assert "Paragraph before the ad block" in markdown
    assert "Paragraph after the ad block" in markdown
    assert "adInsNeedle" not in markdown
    assert "sponsoredNeedle" not in markdown


def test_light_cleanup_keeps_substantive_prose_in_misused_landmarks():
    aside = _long_paragraph("asideProseNeedle") + _long_paragraph("secondAsideNeedle")
    html = f"""<!doctype html><html><head><title>T</title></head><body>
      <aside>{aside}</aside>
      <footer><blockquote>footerQuoteNeedle stands as a real quotation.</blockquote></footer>
      <article><p>The article itself is here.</p></article>
    </body></html>"""
    _, markdown, _ = main.extract_article_with_mode(html, "light")
    # Two 40+-word paragraphs guard the aside; a blockquote guards the footer.
    assert "asideProseNeedle" in markdown
    assert "secondAsideNeedle" in markdown
    assert "footerQuoteNeedle" in markdown
    assert "article itself is here" in markdown


def test_light_cleanup_link_heavy_outside_removed_inside_kept():
    html = """<!doctype html><html><head><title>T</title></head><body>
      <div class="toc"><ul>
        <li><a href="#a">Outside Toc Alpha</a></li>
        <li><a href="#b">Outside Toc Beta</a></li>
      </ul></div>
      <article>
        <p>Opening paragraph of the article.</p>
        <div class="toc"><ul>
          <li><a href="#r1">Inside Toc Reference One</a></li>
          <li><a href="#r2">Inside Toc Reference Two</a></li>
        </ul></div>
        <p>Closing paragraph of the article.</p>
      </article>
    </body></html>"""
    _, markdown, _ = main.extract_article_with_mode(html, "light")
    assert "Outside Toc Alpha" not in markdown
    # A link-heavy TOC inside the article is content (references), not chrome.
    assert "Inside Toc Reference One" in markdown
    assert "Closing paragraph" in markdown


def test_light_cleanup_removes_related_and_comments_outside_article():
    html = """<!doctype html><html><head><title>T</title></head><body>
      <section class="related-posts"><h2>Related articles</h2>
        <ul><li><a href="/x">relatedStoryNeedle</a></li></ul></section>
      <div class="comments"><p>commenterJunkNeedle ranting away.</p></div>
      <div class="cookie-banner">cookieJunkNeedle we value your privacy</div>
      <article><p>The article body that must survive.</p>
      <div class="newsletter-box"><p>newsletterJunkNeedle subscribe now</p></div>
      <p>The paragraph after the signup block.</p></article>
    </body></html>"""
    _, markdown, _ = main.extract_article_with_mode(html, "light")
    assert "article body that must survive" in markdown
    assert "paragraph after the signup block" in markdown
    for junk in ("relatedStoryNeedle", "commenterJunkNeedle", "cookieJunkNeedle", "newsletterJunkNeedle"):
        assert junk not in markdown


def test_light_cleanup_preserves_multiple_articles():
    html = """<!doctype html><html><head><title>T</title></head><body>
      <article><p>First article unique text.</p></article>
      <article><p>Second article unique text.</p></article>
    </body></html>"""
    _, markdown, applied_mode = main.extract_article_with_mode(html, "light")
    assert applied_mode == "light"
    assert "First article unique text" in markdown
    assert "Second article unique text" in markdown


def test_light_cleanup_token_matching_respects_boundaries():
    html = """<!doctype html><html><head><title>T</title></head><body>
      <div class="siteHeader">camelCaseHeaderJunk text</div>
      <div class="ahead">aheadKeptNeedle text stays</div>
      <article><p>The article paragraph itself.</p></article>
    </body></html>"""
    _, markdown, _ = main.extract_article_with_mode(html, "light")
    # camelCase splits into a `header` token; `ahead` must not substring-match.
    assert "camelCaseHeaderJunk" not in markdown
    assert "aheadKeptNeedle" in markdown


def test_light_cleanup_falls_back_to_full_when_pruned_empty():
    html = (
        "<!doctype html><html><head><title>Only Nav</title></head>"
        "<body><nav>onlyNavNeedle text</nav></body></html>"
    )
    _, markdown, applied_mode = main.extract_article_with_mode(html, "light")
    assert applied_mode == "full"
    assert "onlyNavNeedle" in markdown


def test_full_mode_keeps_chrome_but_drops_scripts_and_styles():
    html = """<!doctype html><html><head><title>T</title>
      <script>var fullScriptNeedle = 1;</script><style>.z{content:"fullStyleNeedle"}</style></head>
      <body><nav>fullNavJunkNeedle</nav>
      <article><p>The article paragraph in full mode.</p></article></body></html>"""
    _, markdown, applied_mode = main.extract_article_with_mode(html, "full")
    assert applied_mode == "full"
    assert "fullNavJunkNeedle" in markdown
    assert "article paragraph in full mode" in markdown
    assert "fullScriptNeedle" not in markdown
    assert "fullStyleNeedle" not in markdown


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
