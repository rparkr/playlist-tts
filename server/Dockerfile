FROM python:3.12-slim

# No system ffmpeg needed: the batch extra pulls in PyAV (`av`), which
# bundles ffmpeg libraries for WebM/Opus encoding.
WORKDIR /srv
COPY pyproject.toml README.md ./
COPY app ./app
RUN pip install --no-cache-dir ".[batch,pdf]"

ENV HF_HOME=/tmp/hf-cache LITEPARSE_MODEL_DIR=/tmp/liteparse-models
EXPOSE 8000

# Cloud Run injects $PORT; default 8000 for local `docker run`.
CMD ["sh", "-c", "uvicorn app.main:app --host 0.0.0.0 --port ${PORT:-8000}"]
