#!/bin/sh
# Stands in for /opt/hermes/.venv/bin/hermes in scripts/image-test.sh. It reports what run-hermes
# set up for the real one: identity, capabilities, writable dirs and TLS trust.
set -eu

if [ "$#" -ne 2 ] || [ "$1" != "-z" ]; then
  echo "fake-hermes: expected -z <prompt>" >&2
  exit 2
fi

echo "uid=$(/usr/bin/id -u) gid=$(/usr/bin/id -g) groups=$(/usr/bin/id -G)"
/bin/grep -E '^(NoNewPrivs|CapInh|CapPrm|CapEff|CapBnd|CapAmb):' /proc/self/status
echo "cwd=$(pwd) home=${HOME}"
/usr/bin/touch "$HERMES_HOME/probe" && echo "hermes_home_writable=yes"
/usr/bin/touch "$XDG_RUNTIME_DIR/probe" && echo "xdg_runtime_writable=yes"
[ -r "$CONTAINERS_CA" ] && echo "containers_ca_readable=yes" || echo "containers_ca_readable=no"
[ -w /etc/hermes-cloud/tls/ca-bundle.pem ] && echo "bundle_writable=yes" || echo "bundle_writable=no"

# Real handshakes against a server whose leaf is signed by the test CA (mounted as CONTAINERS_CA).
cd / && /opt/hermes/.venv/bin/python -I - <<'PY'
import socket
import ssl
import threading

import certifi

server = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
server.load_cert_chain("/test-tls/leaf.crt", "/test-tls/leaf.key")
listener = socket.create_server(("127.0.0.1", 0))
port = listener.getsockname()[1]


def serve():
    while True:
        conn, _ = listener.accept()
        try:
            with server.wrap_socket(conn, server_side=True) as tls:
                tls.recv(1)
        except (ssl.SSLError, OSError):
            pass


threading.Thread(target=serve, daemon=True).start()


def handshake(ctx):
    with socket.create_connection(("127.0.0.1", port), timeout=10) as raw:
        with ctx.wrap_socket(raw, server_hostname="localhost") as tls:
            tls.sendall(b"x")


# The default context reads SSL_CERT_FILE; httpx and requests use certifi.where().
handshake(ssl.create_default_context())
print("tls_ok=ssl_cert_file")
handshake(ssl.create_default_context(cafile=certifi.where()))
print("tls_ok=certifi")
try:
    handshake(ssl.create_default_context(cafile="/etc/hermes-cloud/tls/certifi-base.pem"))
except ssl.SSLCertVerificationError:
    print("tls_rejected_without_containers_ca=yes")
else:
    raise SystemExit("the base bundle trusted the test CA: the handshake checks prove nothing")
PY

echo "prompt=$2"
