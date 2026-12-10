#!/bin/sh
# One non-interactive Hermes turn: run-hermes "<prompt>". Called by HermesSandbox.run().
#
# container.exec() starts this as root. Root does only what needs it (the CA bundle and the owner
# of HERMES_HOME), then Hermes runs as the image's `hermes` user: it refuses to run its gateway as
# root inside the official image. The agent controls HERMES_HOME and /workspace between runs, so
# while root this script:
#   - resolves commands only from system dirs: the image's PATH puts /opt/data/.local/bin (writable
#     by hermes) first, and container.exec() inherits it;
#   - runs no Python and nothing from the cwd;
#   - never writes a file inside HERMES_HOME (a planted symlink must not redirect a root write).
set -eu

if [ "$#" -ne 1 ]; then
  echo "usage: run-hermes <prompt>" >&2
  exit 64
fi

AGENT_PATH="${PATH:-/usr/local/bin:/usr/bin:/bin}"
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH
cd /

HERMES_USER=hermes
# Prepared by the Dockerfile: the certifi bundle of the image, and the bundle certifi's
# cacert.pem now links to. Both root-owned and world-readable.
TLS_DIR=/etc/hermes-cloud/tls
HERMES_HOME="${HERMES_HOME:-/opt/data}"
# The image's XDG_RUNTIME_DIR (/tmp/hermes-runtime) is root-only, and root's HOME is not the
# hermes user's: keep both inside HERMES_HOME.
HOME="$HERMES_HOME"
XDG_RUNTIME_DIR="$HERMES_HOME/.runtime"
export HERMES_HOME HOME XDG_RUNTIME_DIR

if [ "$(/usr/bin/id -u)" -ne 0 ]; then
  echo "run-hermes: must start as root to install the Containers CA, then it drops to ${HERMES_USER}" >&2
  exit 1
fi

# Outbound HTTPS is re-signed by the Containers CA, whose file may not be readable by hermes.
# Rebuild the shared bundle (certifi's roots + that CA) on every run; SSL_CERT_FILE and
# REQUESTS_CA_BUNDLE point at it too. The agent cannot change what it trusts.
if [ -n "${CONTAINERS_CA:-}" ]; then
  if [ ! -f "$CONTAINERS_CA" ]; then
    echo "run-hermes: CONTAINERS_CA ${CONTAINERS_CA} not found; outbound HTTPS will fail" >&2
  else
    /bin/cat "$TLS_DIR/certifi-base.pem" "$CONTAINERS_CA" > "$TLS_DIR/ca-bundle.pem.tmp"
    /bin/chmod 0644 "$TLS_DIR/ca-bundle.pem.tmp"
    /bin/mv -f "$TLS_DIR/ca-bundle.pem.tmp" "$TLS_DIR/ca-bundle.pem"
  fi
fi

# Hermes refuses a HERMES_HOME owned by another uid. -h/-R without -L changes symlinks themselves,
# never what they point to.
/bin/mkdir -p "$HERMES_HOME"
/bin/chown -Rh "$HERMES_USER:$HERMES_USER" "$HERMES_HOME"
/bin/chmod 0700 "$HERMES_HOME"

# Drop to hermes with no capabilities (inheritable, ambient and bounding set cleared) and
# no_new_privs, so no setuid binary can give root back. Hermes gets its own PATH back; the
# setup commands below keep absolute paths.
# The venv binary directly: the image's /opt/hermes/bin/hermes shim drops to the s6 user, and no
# s6 supervisor runs here.
exec /usr/bin/setpriv --reuid="$HERMES_USER" --regid="$HERMES_USER" --clear-groups \
  --inh-caps=-all --ambient-caps=-all --bounding-set=-all --no-new-privs \
  -- /usr/bin/env PATH="$AGENT_PATH" /bin/sh -eu -c '
  cd /workspace
  /bin/mkdir -p "$XDG_RUNTIME_DIR"
  /bin/chmod 0700 "$XDG_RUNTIME_DIR"
  /bin/rm -f "$HERMES_HOME/config.yaml"
  /bin/cp /etc/hermes-cloud/config.yaml "$HERMES_HOME/config.yaml"
  exec /opt/hermes/.venv/bin/hermes -z "$1"
' run-hermes "$1"
