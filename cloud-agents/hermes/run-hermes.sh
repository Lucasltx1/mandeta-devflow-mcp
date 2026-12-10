#!/bin/sh
# One non-interactive Hermes turn: run-hermes "<prompt>". Called by HermesSandbox.run().
set -eu

if [ "$#" -ne 1 ]; then
  echo "usage: run-hermes <prompt>" >&2
  exit 64
fi

HERMES_HOME="${HERMES_HOME:-/opt/data}"
export HERMES_HOME
mkdir -p "$HERMES_HOME"
cp /etc/hermes-cloud/config.yaml "$HERMES_HOME/config.yaml"

# Outbound HTTPS is re-signed by the Containers CA. Python clients use certifi's bundle, so add
# the CA there once per container run (SSL_CERT_FILE covers clients that honour it).
if [ -n "${CONTAINERS_CA:-}" ] && [ -f "$CONTAINERS_CA" ] && [ ! -f /tmp/.containers-ca-installed ]; then
  bundle="$(/opt/hermes/.venv/bin/python -c 'import certifi; print(certifi.where())')"
  cat "$CONTAINERS_CA" >> "$bundle"
  touch /tmp/.containers-ca-installed
fi

# The venv binary directly: the image's /opt/hermes/bin/hermes shim drops to the s6 user, and no
# s6 supervisor runs here.
exec /opt/hermes/.venv/bin/hermes -z "$1"
