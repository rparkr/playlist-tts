"""Playlist TTS companion server.

Endpoints:
  GET  /health          liveness + whether batch TTS / LiteParse are installed
  POST /fetch           article URL -> cleaned Markdown (or kind=pdf)
  GET  /fetch-pdf?url=  remote PDF bytes (for client-side LiteParse)
  POST /parse-pdf       PDF/image bytes (or {"url": ...}) -> Markdown via LiteParse
  POST /youtube         YouTube URL -> transcript as Markdown
  POST /tts/batch       segment texts -> concatenated audio + X-Manifest
  POST /tts/batch-stream segment texts -> NDJSON progress + done lines, then raw audio
  GET  /voices          Phonon voice catalog (names/languages) for batch TTS

Fetching is SSRF-guarded: only http/https, every redirect hop is
re-validated, private/loopback addresses are refused (unless
PLAYLIST_TTS_ALLOW_PRIVATE_URLS=1 for local dev), and response sizes are capped.
If PLAYLIST_TTS_TOKEN is set, all but /health require an X-PTTS-Token header.
"""

from __future__ import annotations

import asyncio
import io
import ipaddress
import json
import logging
import os
import re
import socket
import threading
import time
import wave
from typing import TYPE_CHECKING, Literal
from urllib.parse import quote, urljoin, urlparse

if TYPE_CHECKING:
    import numpy as np

import httpx2
from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import Response, StreamingResponse
from pydantic import BaseModel, Field

logger = logging.getLogger(__name__)

USER_AGENT = "PlaylistTTS/0.1 (+https://github.com/)"
ARTICLE_MAX_BYTES = 10 * 1024 * 1024
PDF_MAX_BYTES = 50 * 1024 * 1024
FETCH_TIMEOUT = 20.0
MAX_BATCH_SEGMENTS = 2000
MAX_BATCH_CHARS = 500_000

app = FastAPI(title="Playlist TTS server", version="0.1.0")


def _cors_origins() -> list[str]:
    raw = os.getenv("PLAYLIST_TTS_CORS_ORIGINS", "*").strip()
    return [o.strip() for o in raw.split(",") if o.strip()] or ["*"]


app.add_middleware(
    CORSMiddleware,
    allow_origins=_cors_origins(),
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["Content-Type", "X-PTTS-Token"],
    expose_headers=["X-Manifest"],
)


# --- Auth --------------------------------------------------------------------


async def _require_token(request: Request) -> None:
    """Reject the request when PLAYLIST_TTS_TOKEN is configured but not supplied."""
    token = os.getenv("PLAYLIST_TTS_TOKEN", "").strip()
    if token and request.headers.get("X-PTTS-Token") != token:
        raise HTTPException(status_code=401, detail="Missing or invalid X-PTTS-Token.")


# --- URL fetching (SSRF-guarded) ----------------------------------------------


def _allow_private() -> bool:
    return os.getenv("PLAYLIST_TTS_ALLOW_PRIVATE_URLS", "") == "1"


async def _validate_url(url: str) -> str:
    """Validate scheme/host and that every resolved address is public."""
    parsed = urlparse(url)
    if parsed.scheme not in ("http", "https"):
        raise HTTPException(status_code=400, detail="Only http:// and https:// URLs are allowed.")
    host = parsed.hostname
    if not host:
        raise HTTPException(status_code=400, detail="URL has no host.")
    if parsed.port not in (None, 80, 443):
        raise HTTPException(status_code=400, detail="Non-standard ports are not allowed.")
    try:
        infos = await asyncio.get_running_loop().getaddrinfo(host, parsed.port or 443)
    except socket.gaierror as exc:
        raise HTTPException(status_code=400, detail=f"Cannot resolve host: {host}") from exc
    if not _allow_private():
        for info in infos:
            ip = ipaddress.ip_address(info[4][0])
            if not ip.is_global:
                raise HTTPException(
                    status_code=400,
                    detail="Refusing to fetch a non-public address (SSRF guard). "
                    "Set PLAYLIST_TTS_ALLOW_PRIVATE_URLS=1 for local development.",
                )
    return url


async def fetch_url_bytes(url: str, max_bytes: int, accept: str = "text/html") -> tuple[bytes, str, str]:
    """Fetch `url` manually following ≤5 redirects, re-validating each hop.

    Returns `(body, content_type, final_url)`. Raises HTTPException on any
    failure; size is enforced while streaming.
    """
    current = url
    async with httpx2.AsyncClient(
        timeout=FETCH_TIMEOUT,
        follow_redirects=False,
        headers={"User-Agent": USER_AGENT, "Accept": accept},
    ) as client:
        for _ in range(6):
            await _validate_url(current)
            try:
                async with client.stream("GET", current) as resp:
                    if resp.status_code in (301, 302, 303, 307, 308):
                        location = resp.headers.get("Location")
                        if not location:
                            raise HTTPException(status_code=502, detail="Redirect without Location.")
                        current = urljoin(current, location)
                        continue
                    if resp.status_code != 200:
                        raise HTTPException(status_code=502, detail=f"Upstream returned {resp.status_code}.")
                    body = bytearray()
                    async for chunk in resp.aiter_bytes(64 * 1024):
                        body.extend(chunk)
                        if len(body) > max_bytes:
                            raise HTTPException(status_code=413, detail="Remote file is too large.")
                    return bytes(body), resp.headers.get("Content-Type", ""), current
            except httpx2.TimeoutException as exc:
                raise HTTPException(status_code=504, detail="Upstream timed out.") from exc
            except httpx2.HTTPError as exc:
                raise HTTPException(status_code=502, detail=f"Fetch failed: {exc}") from exc
    raise HTTPException(status_code=502, detail="Too many redirects.")


# --- URL classification -------------------------------------------------------


YOUTUBE_HOSTS = ("youtube.com", "www.youtube.com", "m.youtube.com", "youtu.be", "www.youtube-nocookie.com")


def is_youtube_url(url: str) -> bool:
    """Return True when the URL points at a YouTube watch page/short."""
    return (urlparse(url).hostname or "") in YOUTUBE_HOSTS


def looks_like_pdf(url: str, content_type: str = "") -> bool:
    """Return True for `.pdf` paths or PDF content types."""
    return urlparse(url).path.lower().endswith(".pdf") or "application/pdf" in content_type


def parse_qs(query: str) -> dict[str, str]:
    """Tiny query-string parser (avoids urllib.parse.parse_qs list values)."""
    from urllib.parse import parse_qsl

    return dict(parse_qsl(query))


def extract_youtube_id(url: str) -> str | None:
    """Extract a YouTube video id from common URL shapes, or None."""
    parsed = urlparse(url)
    host = parsed.hostname or ""
    if host == "youtu.be":
        vid = parsed.path.strip("/").split("/")[0]
        return vid or None
    if "v" in parse_qs(parsed.query):
        return parse_qs(parsed.query)["v"] or None
    for prefix in ("/shorts/", "/embed/", "/live/", "/v/"):
        if parsed.path.startswith(prefix):
            return parsed.path[len(prefix) :].split("/")[0] or None
    return None


# --- Article extraction -------------------------------------------------------
#
# Three modes, from most to least aggressive:
#   "focused" readability-lxml picks the main article candidate (default)
#   "light"   conservative DOM pruning of obvious page chrome, keeping every
#             prose-bearing subtree (used when article focus is toggled off)
#   "full"    the whole page, minus non-content elements (script/style/…)
# Focused/light extraction that yields no Markdown falls back toward "full"
# rather than failing an otherwise fetchable article.

ArticleMode = Literal["focused", "light", "full"]

# Elements whose text is never meant to be read aloud. These are decomposed
# (removed with their text) before markdownify runs in every mode — passing
# them via markdownify's `strip=` would only unwrap the tags and keep the
# JS/CSS text, which is exactly the leakage light cleanup exists to prevent.
_NON_CONTENT_TAGS = frozenset({"script", "style", "noscript", "template", "head"})
_FORM_TAGS = frozenset({"form", "input", "select", "textarea", "button"})
_EMBED_TAGS = frozenset({"iframe", "object", "embed"})
_LANDMARK_TAGS = frozenset({"header", "footer", "nav", "aside", "search"})
_LANDMARK_ROLES = frozenset({"banner", "contentinfo", "navigation", "complementary", "search"})
_HEADING_TAGS = frozenset({"h1", "h2", "h3", "h4", "h5", "h6"})
# Never heuristic-prune page roots or the main/article containers themselves.
_PROTECTED_TAGS = frozenset({"html", "body", "main", "article"})
# Block containers considered by the link-heavy / related-section heuristics.
_BLOCK_TAGS = frozenset({"div", "section", "aside", "ul", "ol", "nav", "header", "footer", "search"})
# Tokens that mark a block as interface chrome wherever they appear (still
# subject to the prose guard below, so a substantial block is kept).
_ANYWHERE_CHROME_TOKENS = frozenset(
    {
        "ad",
        "ads",
        "advert",
        "advertisement",
        "adsbygoogle",
        "sponsored",
        "promo",
        "cookie",
        "consent",
        "modal",
        "popup",
        "dialog",
        "share",
        "sharing",
        "newsletter",
        "subscribe",
        "subscription",
        "signup",
        "login",
        "signin",
        "breadcrumb",
        "breadcrumbs",
        "pagination",
        "paginator",
        "pager",
    }
)
# Ambiguous tokens only treated as chrome outside <article>/<main> content,
# where a site header/footer or a comments/related block is far more likely
# than article prose (and again subject to the prose guard).
_OUTSIDE_CHROME_TOKENS = frozenset(
    {"header", "footer", "related", "recommended", "recommendations", "comment", "comments"}
)
# Multi-word chrome labels that single-token matching would miss or overreach on.
_CHROME_PHRASES = (
    "advertisement",
    "follow us",
    "social media",
    "social links",
    "social share",
    "social sharing",
    "you may also like",
    "most read",
    "most popular",
    "sign up",
)
_RELATED_HEADING_PHRASES = ("you may also like", "most read", "most popular")

# Prose-guard thresholds: a heuristic removal never prunes a subtree holding
# this much real content, however chrome-like its class names look.
_GUARD_MIN_WORDS = 300
_GUARD_MIN_LONG_PARAGRAPHS = 2
_GUARD_LONG_PARAGRAPH_WORDS = 40
_GUARD_HEADING_WORDS = 100
# Link-heavy blocks: mostly link text and modest in size (menus, link farms).
_LINK_HEAVY_MAX_CHARS = 1000
_LINK_HEAVY_MIN_RATIO = 0.6
_RELATED_MIN_LINK_RATIO = 0.5


def _tokenize(value: str) -> list[str]:
    """Split an attribute value into lowercase tokens on separators and case boundaries.

    Splits on non-alphanumerics, `-`/`_`/whitespace, and camelCase humps, so
    `relatedPosts`, `related-posts`, and `related_posts` all yield a `related`
    token while `ahead` never yields a spurious `head`/`header` substring match.
    """
    spaced = re.sub(r"(?<=[a-z0-9])(?=[A-Z])", " ", value)
    spaced = re.sub(r"(?<=[A-Z])(?=[A-Z][a-z])", " ", spaced)
    return re.findall(r"[a-z0-9]+", spaced.lower())


def _element_phrases(el) -> list[str]:
    """Return ordered token phrases built from an element's identity attributes.

    Considers `class`, `id`, `role`, `aria-label`, and `data-*` attributes
    (both the attribute name and its value), each as its own phrase so
    multi-word labels like `follow us` can be matched in order.
    """
    phrases: list[str] = []
    for name in ("class", "id", "role", "aria-label"):
        raw = el.get(name)
        if isinstance(raw, list):
            phrases.extend(" ".join(_tokenize(str(part))) for part in raw)
        elif isinstance(raw, str):
            phrases.append(" ".join(_tokenize(raw)))
    for name, raw in el.attrs.items():
        if not name.startswith("data-"):
            continue
        value_tokens = _tokenize(raw) if isinstance(raw, str) else []
        phrases.append(" ".join(_tokenize(name[5:]) + value_tokens))
        if value_tokens:
            phrases.append(" ".join(value_tokens))
    return [p for p in phrases if p]


def _decompose(el) -> None:
    """Remove an element and its subtree from the tree, tolerating repeat calls."""
    if not getattr(el, "decomposed", False):
        el.decompose()


def _remove_non_content(soup) -> None:
    """Decompose script/style/etc. elements whose text must never be read aloud."""
    for el in soup.find_all(list(_NON_CONTENT_TAGS)):
        _decompose(el)


def _to_markdown(source: str) -> str:
    """Convert HTML to Markdown, dropping non-content elements first.

    Non-content elements are decomposed rather than passed to markdownify's
    `strip=` option, which unwraps tags but keeps their (JS/CSS) text.
    """
    from bs4 import BeautifulSoup
    from markdownify import markdownify

    soup = BeautifulSoup(source, "lxml")
    _remove_non_content(soup)
    converted = markdownify(str(soup), heading_style="ATX", bullets="-")
    return re.sub(r"\n{3,}", "\n\n", converted).strip()


def _has_substantive_content(el) -> bool:
    """Return True when a subtree holds prose/structure that must never be pruned.

    A subtree is substantive when it contains a table, pre, blockquote, or
    figure; at least two paragraphs of ~40+ words; ~300+ words of text; or
    multiple headings with real prose beneath them.
    """
    if el.name in ("table", "pre", "blockquote", "figure"):
        return True
    if el.find(["table", "pre", "blockquote", "figure"]):
        return True
    long_paragraphs = 0
    for paragraph in el.find_all("p"):
        if len(paragraph.get_text(" ", strip=True).split()) >= _GUARD_LONG_PARAGRAPH_WORDS:
            long_paragraphs += 1
            if long_paragraphs >= _GUARD_MIN_LONG_PARAGRAPHS:
                return True
    words = len(el.get_text(" ", strip=True).split())
    if words >= _GUARD_MIN_WORDS:
        return True
    return words >= _GUARD_HEADING_WORDS and len(el.find_all(list(_HEADING_TAGS))) >= 2


def _is_inside(el, tag_names: frozenset[str]) -> bool:
    """Return True when any ancestor of `el` has a tag name in `tag_names`."""
    return any(getattr(ancestor, "name", None) in tag_names for ancestor in el.parents)


def _is_hidden(el) -> bool:
    """Return True for elements hidden via attribute, ARIA, or inline style."""
    if "hidden" in el.attrs:
        return True
    if str(el.get("aria-hidden", "")).strip().lower() == "true":
        return True
    style = re.sub(r"\s+", "", str(el.get("style", "")).lower())
    return "display:none" in style or "visibility:hidden" in style


def _link_text_ratio(el, text: str) -> float:
    """Return the share of an element's visible text that sits inside links."""
    if not text:
        return 0.0
    link_chars = sum(len(link.get_text(" ", strip=True)) for link in el.find_all("a"))
    return link_chars / len(text)


def _has_related_heading(el) -> bool:
    """Return True when a descendant heading reads like a related-links section."""
    for heading in el.find_all(list(_HEADING_TAGS)):
        text = " ".join(heading.get_text(" ", strip=True).split()).lower()
        if set(_tokenize(text)) & {"related", "recommended"}:
            return True
        if any(phrase in text for phrase in _RELATED_HEADING_PHRASES):
            return True
    return False


def _is_ad_element(el, tokens: set[str]) -> bool:
    """Return True for ad-network elements (`ins.adsbygoogle`, `data-ad-*`, …)."""
    if "data-ad-slot" in el.attrs or "data-ad-client" in el.attrs:
        return True
    return bool(tokens & {"ad", "ads", "advert", "advertisement", "adsbygoogle", "sponsored", "promo"})


def _should_prune_heuristic(el) -> bool:
    """Return True when light cleanup should prune `el` as obvious page chrome.

    Landmarks and header/footer/related/comments tokens only count outside
    `<article>`/`<main>` content (a `header` inside an article may hold the
    byline); ad/cookie/share/newsletter tokens count anywhere, but only the
    offending node — surrounding paragraphs are separate elements. Every
    removal here is subject to the prose guard in the caller.
    """
    phrases = _element_phrases(el)
    tokens = {token for phrase in phrases for token in phrase.split()}
    inside_article = _is_inside(el, frozenset({"article"}))
    inside_main = inside_article or _is_inside(el, frozenset({"main"}))
    role = str(el.get("role", "")).strip().lower()

    if not inside_main and (el.name in _LANDMARK_TAGS or role in _LANDMARK_ROLES):
        return True
    if _is_ad_element(el, tokens):
        return True
    if tokens & _ANYWHERE_CHROME_TOKENS:
        return True
    if any(chrome in phrase_text for phrase_text in phrases for chrome in _CHROME_PHRASES):
        return True
    if not inside_main and tokens & _OUTSIDE_CHROME_TOKENS:
        return True
    if inside_article or el.name not in _BLOCK_TAGS:
        # Link-heavy TOCs/references inside an article are content, not chrome.
        return False
    text = el.get_text(" ", strip=True)
    if not text or len(text) > _LINK_HEAVY_MAX_CHARS:
        return False
    ratio = _link_text_ratio(el, text)
    if ratio > _LINK_HEAVY_MIN_RATIO:
        return True
    return ratio >= _RELATED_MIN_LINK_RATIO and _has_related_heading(el)


def _light_cleanup_html(html: str) -> str:
    """Return HTML with obvious non-article chrome pruned but all prose kept.

    Deterministic removals (non-content tags, form controls, embeds, hidden
    duplicates) run first. Heuristic removals (landmarks and chrome-token
    blocks outside the article, ads/consent/share blocks anywhere, link-heavy
    and related-link blocks outside the article) then apply, each guarded by
    `_has_substantive_content` so real prose is never pruned on a class name,
    a short length, or a landmark tag alone. Unlike readability, no single
    "main article" candidate is selected — every `<article>`/`<main>` subtree
    survives, which is the point when focus off is meant to keep content that
    focused extraction might have dropped.
    """
    from bs4 import BeautifulSoup

    soup = BeautifulSoup(html, "lxml")
    _remove_non_content(soup)
    for el in soup.find_all(list(_FORM_TAGS | _EMBED_TAGS)):
        if el.name == "form" and el.find(["article", "main"]):
            # A form wrapped around the article itself: drop its controls
            # (visited individually below) but never the prose inside it.
            continue
        _decompose(el)
    for el in soup.find_all(True):
        if el.name in ("html", "body"):
            continue
        if not getattr(el, "decomposed", False) and _is_hidden(el):
            _decompose(el)
    # Ancestors of article/main content are never pruned (precomputed so the
    # walk below stays linear instead of re-scanning subtrees per element).
    contains_article_or_main: set[int] = set()
    for container in soup.find_all(["article", "main"]):
        for ancestor in container.parents:
            if getattr(ancestor, "name", None):
                contains_article_or_main.add(id(ancestor))
    for el in soup.find_all(True):
        if getattr(el, "decomposed", False) or el.name in _PROTECTED_TAGS:
            continue
        if id(el) in contains_article_or_main:
            continue
        if _should_prune_heuristic(el) and not _has_substantive_content(el):
            _decompose(el)
    return str(soup)


def extract_article_with_mode(html: str, mode: ArticleMode = "focused") -> tuple[str, str, str]:
    """Convert HTML to `(title, markdown, applied_mode)` in the requested mode.

    `"focused"` runs readability candidate extraction; `"light"` runs the
    guarded light cleanup; `"full"` converts the whole page (still minus
    script/style/etc. text). Focused extraction that yields no Markdown falls
    back to light cleanup, then to full page; light cleanup that yields no
    Markdown falls back to full page — so a fetchable page never fails here
    just because pruning was over-eager.
    """
    from readability import Document

    if mode not in ("focused", "light", "full"):
        raise ValueError(f"Unknown article extraction mode: {mode!r}")

    doc = Document(html)
    title = (doc.short_title() or doc.title() or "Untitled").strip()
    if mode == "focused":
        markdown = _to_markdown(doc.summary())
        if markdown:
            return title, markdown, "focused"
        mode = "light"
    if mode == "light":
        markdown = _to_markdown(_light_cleanup_html(html))
        if markdown:
            return title, markdown, "light"
    return title, _to_markdown(html), "full"


def extract_article(html: str, focus: bool = True, mode: ArticleMode | None = None) -> tuple[str, str, bool]:
    """Convert HTML to `(title, markdown, applied_focus)` (legacy boolean API).

    With `focus` (the default), readability strips page chrome before
    markdownify runs. Without it, the guarded light cleanup runs instead of
    the old raw full-page conversion: scripts, styles, navigation, ads,
    footers, and other obvious chrome are pruned, but no single readability
    candidate is selected, so content readability might have dropped is kept.
    Pass `mode="full"` for the raw full-page escape hatch. When the requested
    mode yields no Markdown the next-looser mode runs instead, and
    `applied_focus` is True only when focused extraction actually ran, so
    callers can store the mode that actually applied.
    """
    requested: ArticleMode = mode if mode is not None else ("focused" if focus else "light")
    title, markdown, applied_mode = extract_article_with_mode(html, requested)
    return title, markdown, applied_mode == "focused"


# --- YouTube transcripts ------------------------------------------------------


def _fetch_transcript_snippets(video_id: str) -> list[dict]:
    """Fetch transcript snippets as dicts with text/start/duration.

    Supports both the current `YouTubeTranscriptApi().fetch()` API and the
    legacy classmethod `get_transcript()` API across library versions.
    """
    from youtube_transcript_api import YouTubeTranscriptApi

    raw = None
    api = None
    try:
        api = YouTubeTranscriptApi()
        raw = api.fetch(video_id, languages=["en", "en-US", "en-GB"])
    except Exception as exc:  # fall back to the legacy API shape
        logger.debug("transcript fetch (new API) failed, trying legacy: %s", exc)
        legacy = getattr(YouTubeTranscriptApi, "get_transcript", None)  # older library versions
        if legacy is None:
            raise HTTPException(status_code=502, detail=f"Could not fetch transcript: {exc}") from exc
        try:
            raw = legacy(video_id)
        except Exception as legacy_exc:
            raise HTTPException(
                status_code=502, detail=f"Could not fetch transcript: {legacy_exc}"
            ) from legacy_exc

    snippets: list[dict] = []
    if raw is None:
        raise HTTPException(status_code=502, detail="No transcript returned.")
    # New API: object with .snippets; legacy: plain list of dicts.
    items = getattr(raw, "snippets", raw)
    for item in items:
        if isinstance(item, dict):
            snippets.append(
                {
                    "text": str(item.get("text", "")).strip(),
                    "start": float(item.get("start", 0.0)),
                    "duration": float(item.get("duration", 0.0)),
                }
            )
        else:
            snippets.append(
                {
                    "text": str(getattr(item, "text", "")).strip(),
                    "start": float(getattr(item, "start", 0.0)),
                    "duration": float(getattr(item, "duration", 0.0)),
                }
            )
    return [s for s in snippets if s["text"]]


async def _fetch_youtube_title(url: str, video_id: str) -> str:
    """Best-effort video title via YouTube's public oEmbed endpoint."""
    try:
        async with httpx2.AsyncClient(timeout=10.0, headers={"User-Agent": USER_AGENT}) as client:
            resp = await client.get(
                "https://www.youtube.com/oembed",
                params={"url": url, "format": "json"},
            )
            if resp.status_code == 200:
                title = str(resp.json().get("title", "")).strip()
                if title:
                    return title
    except Exception as exc:  # noqa: BLE001 - title is best-effort only
        logger.debug("oEmbed title lookup failed: %s", exc)
    return f"YouTube video {video_id}"


def _fmt_timestamp(seconds: float) -> str:
    """Format seconds as m:ss (or h:mm:ss)."""
    total = int(seconds)
    h, rem = divmod(total, 3600)
    m, s = divmod(rem, 60)
    return f"{h}:{m:02d}:{s:02d}" if h else f"{m}:{s:02d}"


def transcript_to_markdown(title: str, snippets: list[dict]) -> str:
    """Group transcript snippets into timestamped sections + paragraphs."""
    lines = [f"# {title}", ""]
    section_start = 0.0
    paragraph: list[str] = []
    paragraph_end = 0.0

    def flush_paragraph() -> None:
        if paragraph:
            lines.append(" ".join(paragraph))
            lines.append("")
            paragraph.clear()

    for snip in snippets:
        start = snip["start"]
        if start - section_start >= 300 and paragraph:
            flush_paragraph()
            section_start = start
            lines.append(f"## Part at {_fmt_timestamp(start)}")
            lines.append("")
        elif paragraph and start - paragraph_end > 4.0:
            flush_paragraph()
        paragraph.append(snip["text"])
        paragraph_end = start + snip.get("duration", 0.0)
    flush_paragraph()
    return "\n".join(lines).strip() + "\n"


# --- Batch TTS (ptts) -----------------------------------------------------------


def _ptts_available() -> bool:
    """Return True when the optional `ptts` package can be imported."""
    try:
        import ptts  # noqa: F401

        return True
    except Exception as exc:  # noqa: BLE001 - any import failure means "not installed"
        logger.debug("ptts import failed: %s", exc)
        return False


_tts_lock = threading.Lock()
_tts_instances: dict[str, object] = {}


def _get_tts(lang: str):
    """Return a cached ptts.TTS instance for `lang` (created on first use)."""
    if lang not in _tts_instances:
        import ptts

        try:
            ptts.set_num_threads(max(1, (os.cpu_count() or 2) - 1))
        except Exception as exc:  # noqa: BLE001 - optional tuning knob
            logger.debug("ptts.set_num_threads failed: %s", exc)
        _tts_instances[lang] = ptts.TTS(lang=lang)
    return _tts_instances[lang]


def _encode_webm_opus(pcm: np.ndarray, sample_rate: int) -> bytes:
    """Encode mono float PCM to WebM/Opus bytes via bundled PyAV (ffmpeg)."""
    import av
    import numpy as np

    buf = io.BytesIO()
    with av.open(buf, mode="w", format="webm") as out:
        stream = out.add_stream("libopus", rate=sample_rate)
        stream.cctx.layout = "mono"
        stream.cctx.bit_rate = 32000
        frame = av.AudioFrame.from_ndarray(
            np.clip(pcm, -1.0, 1.0).reshape(1, -1).astype("float32"),
            format="flt",
            layout="mono",
        )
        frame.sample_rate = sample_rate
        for packet in stream.encode(frame) + stream.encode(None):
            out.mux(packet)
    return buf.getvalue()


def _synth_batch_events(texts: list[str], lang: str, voice: str | None):
    """Synthesize all segments, yielding progress dicts, then the done dict, then audio bytes.

    Each progress dict is ``{"type": "progress", "done": n, "total": len(texts),
    "charsDone": c}`` emitted after each segment finishes (the `_tts_lock` is
    held across those yields, exactly like `_parse_pdf_events`'s lock).
    The final dict is ``{"type": "done", "format": fmt, "durationsSec": [...]}``
    and the last yielded item is the encoded audio as `bytes`. Encoding prefers
    WebM/Opus via PyAV (`av`, bundled ffmpeg — no system ffmpeg needed) and
    falls back to WAV when PyAV is unavailable or fails.
    """
    import numpy as np

    tts = _get_tts(lang)
    sample_rate = int(getattr(tts, "sample_rate", 24000))
    durations: list[float] = []
    pcm_parts: list[np.ndarray] = []
    chars_done = 0
    with _tts_lock:
        for index, text in enumerate(texts):
            pcm = tts.synth(text, voice=voice) if voice else tts.synth(text)
            arr = np.asarray(pcm, dtype=np.float32).reshape(-1)
            durations.append(len(arr) / sample_rate)
            pcm_parts.append(np.clip(arr, -1.0, 1.0))
            chars_done += len(text)
            yield {"type": "progress", "done": index + 1, "total": len(texts), "charsDone": chars_done}

    pcm_all = np.concatenate(pcm_parts) if pcm_parts else np.zeros(0, dtype=np.float32)

    audio: bytes | None = None
    fmt = "wav"
    try:
        webm = _encode_webm_opus(pcm_all, sample_rate)
        if webm:
            audio, fmt = webm, "webm"
    except Exception as exc:  # noqa: BLE001 - fall back to WAV below
        logger.debug("PyAV WebM encode failed, serving WAV: %s", exc)
    if audio is None:
        buf = io.BytesIO()
        with wave.open(buf, "wb") as wav:
            wav.setnchannels(1)
            wav.setsampwidth(2)
            wav.setframerate(sample_rate)
            wav.writeframes((pcm_all * 32767.0).astype("<i2").tobytes())
        audio = buf.getvalue()

    yield {"type": "done", "format": fmt, "durationsSec": durations}
    yield audio


def _synth_batch(texts: list[str], lang: str, voice: str | None) -> tuple[bytes, str, list[float]]:
    """Synthesize all segments, concat to one file; return (bytes, format, durations).

    Consumes `_synth_batch_events`, discarding its progress dicts.
    """
    audio = b""
    fmt = "wav"
    durations: list[float] = []
    for event in _synth_batch_events(texts, lang, voice):
        if isinstance(event, bytes):
            audio = event
        elif event["type"] == "done":
            fmt = event["format"]
            durations = event["durationsSec"]
    return audio, fmt, durations


# --- PDF parsing (LiteParse) ----------------------------------------------------


def _liteparse_available() -> bool:
    """Return True when the optional `liteparse` package can be imported."""
    try:
        import liteparse  # noqa: F401

        return True
    except Exception as exc:  # noqa: BLE001 - any import failure means "not installed"
        logger.debug("liteparse import failed: %s", exc)
        return False


_models_pulled = False
_models_lock = threading.Lock()
_parse_lock = threading.Lock()


def _ensure_ocria_models() -> None:
    """Pull the OCRia-nano model package once per process (downloads on first use)."""
    global _models_pulled
    with _models_lock:
        if _models_pulled:
            return
        from liteparse import models

        models.pull("ocria-nano")
        _models_pulled = True


OCR_BATCH_PAGES = 1
TEXT_BATCH_PAGES = 25
MIN_ETA_PAGES = 5
ETA_WINDOW_PAGES = 20

_STREAM_END = object()


def _parse_pdf_events(data: bytes):
    """Parse PDF/image bytes batch by batch, yielding progress events.

    Mirrors the client's on-device strategy: a cheap per-page complexity
    check picks the batch size (one page per progress event on documents
    that need OCR, 25 otherwise), then `parse_batches` yields one event
    per completed batch with an ETA timed over a recent page window.

    Yields:
        Dicts shaped like the client's LiteParse progress protocol:
        ``{"type": "progress", "progress": {...}}`` events followed by a
        final ``{"type": "done", "markdown": ...}``.

    Raises:
        ValueError: If no text could be extracted from the document.
    """
    from liteparse import LiteParse

    yield {"type": "progress", "progress": {"phase": "checking-document"}}
    try:
        checker = LiteParse(output_format="markdown")
        needs_ocr = any(page.needs_ocr for page in checker.is_complex(data))
    except Exception as exc:  # noqa: BLE001 - fall back to per-page batches, like the client
        logger.debug("server is_complex failed, assuming OCR needed: %s", exc)
        needs_ocr = True
    yield {"type": "progress", "progress": {"phase": "preparing-models"}}
    _ensure_ocria_models()
    parser = LiteParse(
        output_format="markdown",
        ocr_backend="ocria-nano",
        keep_headers_footers=False,
    )
    batch_size = OCR_BATCH_PAGES if needs_ocr else TEXT_BATCH_PAGES
    texts: list[str] = []
    samples = [(time.monotonic(), 0)]
    with _parse_lock:
        for batch in parser.parse_batches(data, batch_size=batch_size):
            texts.append(batch.result.text)
            now = time.monotonic()
            completed = batch.end_page
            samples.append((now, completed))
            base_index = len(samples) - 1
            while base_index > 0:
                prev_diff = completed - samples[base_index - 1][1]
                if prev_diff > ETA_WINDOW_PAGES and base_index < len(samples) - 1:
                    break
                base_index -= 1
            base_at, base_pages = samples[base_index]
            timed_pages = completed - base_pages
            timed_s = now - base_at
            remaining = batch.total_pages - completed
            progress = {
                "phase": "parsing",
                "startPage": batch.start_page,
                "endPage": batch.end_page,
                "totalPages": batch.total_pages,
            }
            if timed_pages >= MIN_ETA_PAGES and timed_s > 0 and remaining > 0:
                progress["etaMs"] = round(timed_s * 1000 * remaining / timed_pages)
            yield {"type": "progress", "progress": progress}
    text = "\n\n".join(texts).strip()
    if not text:
        raise ValueError("No text could be extracted from this document.")
    yield {"type": "done", "markdown": text}


# --- Endpoints ------------------------------------------------------------------


_voice_catalog_cache: list[dict] | None = None


def _list_catalog_voices() -> list[dict]:
    """Return the Phonon voice catalog (downloaded once, then cached).

    `ptts.catalog_voices()` fetches only the catalog JSONL — no model or
    voice files — so listing voices is cheap. Raises on network failure.
    """
    global _voice_catalog_cache
    if _voice_catalog_cache is None:
        import ptts

        _voice_catalog_cache = ptts.catalog_voices()
    return _voice_catalog_cache


@app.get("/health")
async def health() -> dict:
    """Liveness probe; also reports whether batch TTS / LiteParse are installed."""
    return {"status": "ok", "batchTts": _ptts_available(), "pdfParsing": _liteparse_available()}


@app.get("/voices")
async def voices_endpoint(request: Request) -> dict:
    """List the voices `ptts` batch synthesis can speak with, by name."""
    await _require_token(request)
    if not _ptts_available():
        return {"voices": [], "batchTts": False}
    try:
        voices = await asyncio.to_thread(_list_catalog_voices)
    except Exception as exc:  # noqa: BLE001 - report instead of failing the probe
        logger.debug("voice catalog fetch failed: %s", exc)
        return {"voices": [], "batchTts": True, "error": f"Could not load the voice catalog: {exc}"}
    return {"voices": voices, "batchTts": True}


class UrlRequest(BaseModel):
    """JSON body carrying a single URL."""

    url: str = Field(min_length=1, max_length=4096)


class FetchRequest(UrlRequest):
    """JSON body for `/fetch`.

    `articleFocus=False` requests light cleanup (guarded chrome pruning, no
    readability candidate selection). `mode` overrides `articleFocus` when
    given; `"full"` is the raw full-page escape hatch.
    """

    articleFocus: bool = True
    mode: ArticleMode | None = None


@app.post("/fetch")
async def fetch_endpoint(payload: FetchRequest, request: Request) -> dict:
    """Fetch an article URL and return cleaned Markdown (PDFs return kind=pdf)."""
    await _require_token(request)
    url = payload.url.strip()
    if is_youtube_url(url):
        return await _youtube_response(url)
    body, content_type, final_url = await fetch_url_bytes(url, ARTICLE_MAX_BYTES)
    if looks_like_pdf(final_url, content_type) or body[:4] == b"%PDF":
        return {"kind": "pdf", "sourceUrl": final_url}
    html = body.decode("utf-8", errors="replace")
    requested_mode: ArticleMode = payload.mode or ("focused" if payload.articleFocus else "light")
    try:
        title, markdown, applied_mode = await asyncio.to_thread(
            extract_article_with_mode, html, requested_mode
        )
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Article extraction failed: {exc}") from exc
    if not markdown:
        raise HTTPException(status_code=422, detail="No readable article content found at that URL.")
    return {
        "kind": "article",
        "title": title,
        "markdown": markdown,
        "sourceUrl": final_url,
        "articleFocusApplied": applied_mode == "focused",
        "articleMode": applied_mode,
    }


@app.get("/fetch-pdf")
async def fetch_pdf_endpoint(url: str, request: Request) -> Response:
    """Proxy remote PDF bytes to the client for LiteParse processing."""
    await _require_token(request)
    body, content_type, _final = await fetch_url_bytes(url, PDF_MAX_BYTES, accept="application/pdf,*/*;q=0.8")
    if body[:4] != b"%PDF" and "application/pdf" not in content_type:
        raise HTTPException(status_code=415, detail="URL did not return a PDF.")
    return Response(content=body, media_type="application/pdf")


async def _stream_parse_events(data: bytes):
    """Yield NDJSON lines from `_parse_pdf_events`, one event per line.

    Parse failures after streaming has started become a final
    ``{"type": "error", ...}`` line instead of an HTTP error.
    """
    iterator = _parse_pdf_events(data)
    while True:
        try:
            event = await asyncio.to_thread(next, iterator, _STREAM_END)
        except Exception as exc:  # noqa: BLE001 - surfaced to the client as an error event
            yield json.dumps({"type": "error", "detail": f"PDF parsing failed: {exc}"}) + "\n"
            return
        if event is _STREAM_END:
            return
        yield json.dumps(event) + "\n"


@app.post("/parse-pdf")
async def parse_pdf_endpoint(request: Request) -> StreamingResponse:
    """Parse a PDF/image with native LiteParse, streaming progress as NDJSON.

    Accepts either raw document bytes as the body, or JSON ``{"url": ...}``
    to fetch a remote PDF server-side first (SSRF-guarded, size-capped).
    Each streamed line is a progress event in the client's LiteParse
    protocol, ending with a ``done`` line carrying the Markdown.
    """
    await _require_token(request)
    if "application/json" in request.headers.get("content-type", ""):
        try:
            payload = await request.json()
        except Exception as exc:
            raise HTTPException(status_code=400, detail="Expected JSON with a url field.") from exc
        url = str(payload.get("url", "")).strip() if isinstance(payload, dict) else ""
        if not url:
            raise HTTPException(status_code=400, detail="Expected JSON with a url field.")
        data, content_type, _final = await fetch_url_bytes(
            url, PDF_MAX_BYTES, accept="application/pdf,*/*;q=0.8"
        )
        if data[:4] != b"%PDF" and "application/pdf" not in content_type:
            raise HTTPException(status_code=415, detail="URL did not return a PDF.")
    else:
        data = await request.body()
        if not data:
            raise HTTPException(status_code=400, detail="Empty request body; send PDF or image bytes.")
        if len(data) > PDF_MAX_BYTES:
            raise HTTPException(status_code=413, detail="Document is too large for server parsing.")
    if not _liteparse_available():
        raise HTTPException(
            status_code=501,
            detail="Server PDF parsing is not installed here (install the `pdf` extra: liteparse). "
            "Parse on the client instead.",
        )
    return StreamingResponse(_stream_parse_events(data), media_type="application/x-ndjson")


async def _youtube_response(url: str) -> dict:
    video_id = extract_youtube_id(url)
    if not video_id:
        raise HTTPException(status_code=400, detail="Could not find a video id in that YouTube URL.")
    snippets = await asyncio.to_thread(_fetch_transcript_snippets, video_id)
    if not snippets:
        raise HTTPException(status_code=422, detail="That video has no transcript available.")
    title = await _fetch_youtube_title(url, video_id)
    markdown = transcript_to_markdown(title, snippets)
    return {"kind": "youtube", "title": title, "markdown": markdown, "sourceUrl": url}


@app.post("/youtube")
async def youtube_endpoint(payload: UrlRequest, request: Request) -> dict:
    """Fetch a YouTube transcript and return it as sectioned Markdown."""
    await _require_token(request)
    return await _youtube_response(payload.url.strip())


class BatchRequest(BaseModel):
    """JSON body for batch TTS: segment texts plus voice/language."""

    segments: list[str] = Field(min_length=1, max_length=MAX_BATCH_SEGMENTS)
    lang: str = "en"
    voice: str | None = None


def _batch_texts(payload: BatchRequest) -> list[str]:
    """Return the non-empty segment texts for a batch request, or raise an HTTP error."""
    texts = [s.strip() for s in payload.segments if s and s.strip()]
    if not texts:
        raise HTTPException(status_code=400, detail="No non-empty segments supplied.")
    if sum(len(t) for t in texts) > MAX_BATCH_CHARS:
        raise HTTPException(status_code=413, detail="Segments are too long for one batch request.")
    if not _ptts_available():
        raise HTTPException(
            status_code=501,
            detail="Server batch TTS is not installed here (install the `batch` extra: ptts). "
            "Use on-device batch generation in the app instead.",
        )
    return texts


async def _stream_batch_events(texts: list[str], lang: str, voice: str | None):
    """Yield `_synth_batch_events` items framed for `/tts/batch-stream`.

    Progress and done dicts become newline-delimited JSON lines; the final
    audio `bytes` item is yielded raw after the done line, so the response
    body is NDJSON up to and including the done line and plain audio after
    it. Synthesis failures after streaming has started become a final
    ``{"type": "error", ...}`` line instead of an HTTP error.
    """
    iterator = _synth_batch_events(texts, lang, voice)
    while True:
        try:
            event = await asyncio.to_thread(next, iterator, _STREAM_END)
        except Exception as exc:  # noqa: BLE001 - surfaced to the client as an error event
            yield json.dumps({"type": "error", "detail": f"Batch synthesis failed: {exc}"}) + "\n"
            return
        if event is _STREAM_END:
            return
        yield event if isinstance(event, bytes) else json.dumps(event) + "\n"


@app.post("/tts/batch")
async def batch_endpoint(payload: BatchRequest, request: Request) -> Response:
    """Batch-generate one item's audio; manifest travels in X-Manifest."""
    await _require_token(request)
    texts = _batch_texts(payload)
    try:
        audio, fmt, durations = await asyncio.to_thread(_synth_batch, texts, payload.lang, payload.voice)
    except Exception as exc:
        raise HTTPException(status_code=502, detail=f"Batch synthesis failed: {exc}") from exc
    manifest = json.dumps({"format": fmt, "durationsSec": durations})
    media_type = "audio/webm" if fmt == "webm" else "audio/wav"
    return Response(
        content=audio,
        media_type=media_type,
        headers={"X-Manifest": quote(manifest, safe="")},
    )


@app.post("/tts/batch-stream")
async def batch_stream_endpoint(payload: BatchRequest, request: Request) -> StreamingResponse:
    """Batch-generate one item's audio, streaming NDJSON progress before the audio bytes.

    Lines are ``{"type": "progress", ...}`` per finished segment (so clients
    can show live progress and an ETA), then a ``{"type": "done", "format": ...,
    "durationsSec": [...]}`` line, then the raw audio bytes to end of body.
    """
    await _require_token(request)
    texts = _batch_texts(payload)
    return StreamingResponse(
        _stream_batch_events(texts, payload.lang, payload.voice),
        media_type="application/vnd.playlist-tts.batch-stream",
    )
