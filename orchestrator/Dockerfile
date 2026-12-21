FROM python:3.12-slim-bookworm@sha256:44cf1793efa7c7a476bb0f2cff81443f4a072c90c1cb127e2924933daa3e8c64

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1

WORKDIR /srv/orchestrator

RUN python -m pip install --no-cache-dir --only-binary=:all: --upgrade pip==26.3.1

COPY pyproject.toml ./
COPY app/auth.py ./app/auth.py
COPY app/main.py ./app/main.py
COPY app/graphs/dev_graph.py ./app/graphs/dev_graph.py
RUN python -m pip install --no-cache-dir --only-binary=:all: .

USER 10001:10001
EXPOSE 8000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
    CMD ["python", "-c", "from urllib.request import urlopen; urlopen('http://127.0.0.1:8000/health', timeout=3).close()"]

CMD ["python", "-m", "uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000", "--lifespan", "on"]
