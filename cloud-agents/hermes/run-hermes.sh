#!/bin/sh
# One non-interactive Hermes turn: run-hermes "<prompt>". Called by HermesSandbox.run().
set -eu

if [ "$#" -ne 1 ]; then
  echo "usage: run-hermes <prompt>" >&2
  exit 64
fi

# Outbound HTTPS is re-signed by the Containers CA. Python clients use certifi's bundle, so add
# the CA there once per container run (SSL_CERT_FILE covers clients that honour it).
if [ -n "${CONTAINERS_CA:-}" ] && [ -f "$CONTAINERS_CA" ] && [ ! -f /tmp/.containers-ca-installed ]; then
  bundle="$(python -c 'import certifi; print(certifi.where())')"
  cat "$CONTAINERS_CA" >> "$bundle"
  touch /tmp/.containers-ca-installed
fi

exec hermes -z "$1"
