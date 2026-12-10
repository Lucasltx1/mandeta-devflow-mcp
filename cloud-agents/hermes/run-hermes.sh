#!/bin/sh
# One non-interactive Hermes turn: run-hermes "<prompt>". Called by HermesSandbox.run().
#
# container.exec() starts this as root. Root does only what needs it (the CA bundle and the owner
# of HERMES_HOME), then Hermes runs as the image's `hermes` user: it refuses to run its gateway as
# root inside the official image. Root never writes a file inside HERMES_HOME, which the agent
# controls between runs (a planted symlink there must not redirect a root write).
set -eu

if [ "$#" -ne 1 ]; then
  echo "usage: run-hermes <prompt>" >&2
  exit 64
fi

HERMES_USER=hermes
HERMES_HOME="${HERMES_HOME:-/opt/data}"
# The image's XDG_RUNTIME_DIR (/tmp/hermes-runtime) is root-only, and root's HOME is not the
# hermes user's: keep both inside HERMES_HOME.
HOME="$HERMES_HOME"
XDG_RUNTIME_DIR="$HERMES_HOME/.runtime"
export HERMES_HOME HOME XDG_RUNTIME_DIR

if [ "$(id -u)" -ne 0 ]; then
  echo "run-hermes: must start as root to install the Containers CA, then it drops to ${HERMES_USER}" >&2
  exit 1
fi

# Outbound HTTPS is re-signed by the Containers CA. Python clients use certifi's bundle, so add
# the CA there once per container run (SSL_CERT_FILE covers clients that honour it). The bundle
# stays root-owned, so the agent cannot change what it trusts.
if [ -n "${CONTAINERS_CA:-}" ] && [ -f "$CONTAINERS_CA" ] && [ ! -f /tmp/.containers-ca-installed ]; then
  bundle="$(/opt/hermes/.venv/bin/python -c 'import certifi; print(certifi.where())')"
  cat "$CONTAINERS_CA" >> "$bundle"
  touch /tmp/.containers-ca-installed
fi

# Hermes refuses a HERMES_HOME owned by another uid. -h/-R without -L changes symlinks themselves,
# never what they point to.
mkdir -p "$HERMES_HOME"
chown -Rh "$HERMES_USER:$HERMES_USER" "$HERMES_HOME"
chmod 0700 "$HERMES_HOME"

# The venv binary directly: the image's /opt/hermes/bin/hermes shim drops to the s6 user, and no
# s6 supervisor runs here. setpriv clears the supplementary groups and root's capabilities.
exec setpriv --reuid="$HERMES_USER" --regid="$HERMES_USER" --clear-groups -- /bin/sh -eu -c '
  mkdir -p "$XDG_RUNTIME_DIR"
  chmod 0700 "$XDG_RUNTIME_DIR"
  rm -f "$HERMES_HOME/config.yaml"
  cp /etc/hermes-cloud/config.yaml "$HERMES_HOME/config.yaml"
  exec /opt/hermes/.venv/bin/hermes -z "$1"
' run-hermes "$1"
