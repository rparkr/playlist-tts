FROM python:3.12-slim

# ffmpeg lets batch TTS emit compact WebM/Opus; without it the server
# falls back to WAV.
RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /srv
COPY pyproject.toml README.md ./
COPY app ./app
RUN pip install --no-cache-dir ".[batch]"

ENV HF_HOME=/tmp/hf-cache
EXPOSE 8000

# Cloud Run injects $PORT; default 8000 for local `docker run`.
CMD ["sh", "-c", "uvicorn app.main:app --host 0.0.0.0 --port ${PORT:-8000}"]
