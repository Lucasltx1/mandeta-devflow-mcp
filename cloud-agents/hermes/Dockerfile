# Hermes Agent (Nous Research) for the Cloudflare Container started by src/index.ts.
# Hermes pins its direct deps for Python 3.14 (pyproject.toml), hence this base image.
FROM python:3.14-slim-trixie

# Release v1.0.0 (tag object c53eb4e), pinned by commit so a moved tag cannot change the build.
ARG HERMES_COMMIT=2e0157dd930767521e3f9ed1a7f61a7b59a0576d
RUN pip install --no-cache-dir "https://github.com/NousResearch/hermes-agent/archive/${HERMES_COMMIT}.tar.gz" \
 && hermes --version

ENV HERMES_HOME=/opt/hermes
COPY hermes-config.yaml /opt/hermes/config.yaml
COPY run-hermes.sh /usr/local/bin/run-hermes
RUN chmod 0755 /usr/local/bin/run-hermes && mkdir -p /workspace

# The Worker runs commands with container.exec(); the container itself only stays alive.
CMD ["sleep", "infinity"]
