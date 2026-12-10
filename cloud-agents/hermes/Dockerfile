# Hermes Agent (Nous Research) for the Cloudflare Container started by src/index.ts.
# Official image, release v1.0.0, pinned by digest so a moved tag cannot change the build.
# (pip-installing the v1.0.0 source on python:3.14-slim fails to resolve; the image ships the
# project's own locked venv in /opt/hermes/.venv.)
FROM docker.io/nousresearch/hermes-agent:v1.0.0@sha256:0e964bd756f03328d591d12e5457259fdc494f014defc800dfe36798f9d392a8

USER root
# Kept outside the /opt/data VOLUME; run-hermes copies it into $HERMES_HOME on each run.
COPY hermes-config.yaml /etc/hermes-cloud/config.yaml
COPY run-hermes.sh /usr/local/bin/run-hermes
RUN chmod 0644 /etc/hermes-cloud/config.yaml \
 && chmod 0755 /usr/local/bin/run-hermes \
 && mkdir -p /workspace \
 && /opt/hermes/.venv/bin/hermes --version

# No s6 supervisor or gateway: the Worker runs one command at a time with container.exec().
ENTRYPOINT []
CMD ["sleep", "infinity"]
