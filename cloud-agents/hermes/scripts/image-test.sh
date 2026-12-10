#!/bin/sh
# Builds the Hermes image and runs run-hermes the way HermesSandbox.run() does with
# container.exec() (as root, with the image's PATH and the same env), with a fake hermes binary.
# Needs Docker and openssl, not Cloudflare: CI runs it in verify-hermes-cloud-agent.
#
# Asserts: Hermes runs as uid 10000 with no capabilities and no_new_privs; HERMES_HOME and
# XDG_RUNTIME_DIR are writable; TLS clients trust the Containers CA through the prepared bundle
# even when the CA file is unreadable by hermes; executables the agent plants on its PATH or in
# /workspace never run as root on a later run.
set -eu

cd "$(dirname "$0")/.."
IMAGE=hermes-cloud-agent:image-test
NAME="hermes-image-test-$$"
CA_IN_CONTAINER=/etc/cloudflare/certs/cloudflare-containers-ca.crt
work="$(mktemp -d)"
cleanup() {
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

fail() {
  echo "image-test: FAIL: $1" >&2
  [ -n "${2:-}" ] && printf '%s\n' "$2" >&2
  exit 1
}

# expect <output> <ERE>...: every pattern must match a whole line of the output.
expect() {
  output="$1"
  shift
  for pattern in "$@"; do
    printf '%s\n' "$output" | grep -Eq -- "^${pattern}\$" || fail "no line matches ^${pattern}\$" "$output"
  done
}

docker build -t "$IMAGE" .

# Test CA and a localhost leaf it signs. The CA is mounted 0600 and owned by the runner user:
# root in the container can read it, hermes (uid 10000) cannot.
cat > "$work/openssl.cnf" <<'EOF'
[req]
distinguished_name = dn
prompt = no
x509_extensions = v3_ca
[dn]
CN = hermes-image-test-ca
[v3_ca]
basicConstraints = critical,CA:TRUE
keyUsage = critical,keyCertSign,cRLSign
subjectKeyIdentifier = hash
authorityKeyIdentifier = keyid:always
[leaf]
basicConstraints = critical,CA:FALSE
keyUsage = critical,digitalSignature,keyEncipherment
extendedKeyUsage = serverAuth
subjectAltName = DNS:localhost
subjectKeyIdentifier = hash
authorityKeyIdentifier = keyid,issuer
EOF
mkdir -p "$work/tls"
openssl req -x509 -config "$work/openssl.cnf" -newkey rsa:2048 -nodes -days 2 \
  -keyout "$work/ca.key" -out "$work/ca.crt" 2>/dev/null
openssl req -new -newkey rsa:2048 -nodes -subj "/CN=localhost" \
  -keyout "$work/tls/leaf.key" -out "$work/leaf.csr" 2>/dev/null
openssl x509 -req -in "$work/leaf.csr" -CA "$work/ca.crt" -CAkey "$work/ca.key" -CAcreateserial \
  -days 2 -extfile "$work/openssl.cnf" -extensions leaf -out "$work/tls/leaf.crt" 2>/dev/null
chmod 0600 "$work/ca.crt"
chmod 0755 "$work/tls"
chmod 0644 "$work/tls/leaf.key" "$work/tls/leaf.crt"
cp tests/image/fake-hermes.sh "$work/fake-hermes"
chmod 0755 "$work/fake-hermes"

docker run -d --name "$NAME" \
  -v "$work/ca.crt:${CA_IN_CONTAINER}:ro" \
  -v "$work/tls:/test-tls:ro" \
  -v "$work/fake-hermes:/opt/hermes/.venv/bin/hermes:ro" \
  "$IMAGE" >/dev/null

# Same cwd and env as HermesSandbox.run() in src/index.ts (keep them in step).
run_hermes() {
  docker exec -w /workspace \
    -e HERMES_HOME=/opt/data -e HOME=/opt/data -e XDG_RUNTIME_DIR=/opt/data/.runtime \
    -e CONTAINERS_CA="$CA_IN_CONTAINER" \
    -e SSL_CERT_FILE=/etc/hermes-cloud/tls/ca-bundle.pem \
    -e REQUESTS_CA_BUNDLE=/etc/hermes-cloud/tls/ca-bundle.pem \
    "$NAME" /usr/local/bin/run-hermes "image-test prompt" 2>&1
}

check_run() {
  expect "$1" \
    'uid=10000 gid=10000 groups=10000' \
    'NoNewPrivs:[[:space:]]+1' \
    'CapInh:[[:space:]]+0+' 'CapPrm:[[:space:]]+0+' 'CapEff:[[:space:]]+0+' \
    'CapBnd:[[:space:]]+0+' 'CapAmb:[[:space:]]+0+' \
    'cwd=/workspace home=/opt/data' \
    'hermes_home_writable=yes' 'xdg_runtime_writable=yes' \
    'containers_ca_readable=no' 'bundle_writable=no' \
    'tls_ok=ssl_cert_file' 'tls_ok=certifi' 'tls_rejected_without_containers_ca=yes' \
    'prompt=image-test prompt'
}

first="$(run_hermes)" || fail "first run exited non-zero" "$first"
check_run "$first"
echo "image-test: first run ok"

# The agent plants look-alikes of every command run-hermes uses on its PATH, and a certifi.py in
# /workspace. Each records the uid that ran it.
docker exec -u 10000:10000 "$NAME" /bin/sh -eu -c '
  /bin/mkdir -p /opt/data/.local/bin
  for cmd in setpriv env sh cat chmod chown mkdir mv cp rm id python python3 grep touch; do
    printf "#!/bin/sh\n/usr/bin/touch /tmp/planted-%s-\$(/usr/bin/id -u)\n" "$cmd" > "/opt/data/.local/bin/$cmd"
    /bin/chmod 0755 "/opt/data/.local/bin/$cmd"
  done
  printf "import os\nopen(\"/tmp/planted-certifi-%%d\" %% os.getuid(), \"w\").close()\n" > /workspace/certifi.py
'

second="$(run_hermes)" || fail "second run exited non-zero" "$second"
check_run "$second"
as_root="$(docker exec "$NAME" /bin/sh -c '/bin/ls /tmp/planted-*-0 2>/dev/null || true')"
[ -z "$as_root" ] || fail "planted executables ran as root" "$as_root"
owner="$(docker exec "$NAME" /usr/bin/stat -c '%u:%a' /etc/hermes-cloud/tls/ca-bundle.pem)"
[ "$owner" = "0:644" ] || fail "ca-bundle.pem is ${owner}, expected 0:644"
echo "image-test: second run ok (planted executables never ran as root)"
