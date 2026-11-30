# apps/doc-parser: Docling behind a small internal HTTP API (docs/BUILD-PLAN.md section 9).
# Docling pulls native/ML wheels, so the image is Debian slim + Python 3.11 (the plan's floor and
# what apps/doc-parser/README.md documents; keep the two in step if either moves).
# No credentials are baked in: INTERNAL_TOKEN is passed at run time and the service refuses to
# start without it. Nothing is written to disk except a per-request temp dir that is deleted.
FROM python:3.11-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    HOST=0.0.0.0 \
    PORT=4500

# Docling's OCR/PDF stack expects these shared libraries in slim images.
RUN apt-get update \
 && apt-get install -y --no-install-recommends libgl1 libglib2.0-0 libgomp1 \
 && rm -rf /var/lib/apt/lists/*

WORKDIR /srv

COPY requirements.txt ./
RUN pip install --no-cache-dir -r requirements.txt

COPY server.py docling_engine.py ./
COPY tests ./tests

# Run as an unprivileged user; the service only needs a writable temp dir.
RUN useradd --system --uid 10001 --home /tmp docparser \
 && chown -R docparser /srv
USER docparser

EXPOSE 4500
HEALTHCHECK --interval=30s --timeout=5s --start-period=120s \
  CMD python -c "import os,urllib.request; urllib.request.urlopen('http://127.0.0.1:'+os.environ.get('PORT','4500')+'/health', timeout=4)"

CMD ["python", "server.py"]
