#!/bin/sh
# Entrypoint of the onetune-cluster image: ONE container that runs everything.
#
#   1. Writes Kubernetes Secrets from env vars + mounted files.
#   2. Drops the Argo CD manifests into k3s's auto-deploy folder.
#   3. Starts k3s. k3s installs Argo CD, Argo CD deploys the rest from git:
#      monitoring (VictoriaMetrics + Grafana) and the OneTune backend.
#
# Inputs
#   env  MONGODB_URI   required, MongoDB Atlas connection string
#   env  JWT_SECRET    optional, >= 32 chars (generated once if empty)
#   file /etc/onetune/cloudflared/<tunnel-id>.json   tunnel credentials
#   file /etc/onetune/secrets/youtube-cookies.txt     optional YouTube cookies
set -eu

BB=/opt/onetune/bin/busybox # full busybox (k3s's own lacks base64)
K3S_DIR=/var/lib/rancher/k3s
STATE="$K3S_DIR/onetune" # inside the data volume
MANIFESTS="$K3S_DIR/server/manifests"

log() { echo "onetune: $*"; }
die() { echo "onetune: ERROR: $*" >&2; exit 1; }
b64() { $BB base64 -w0; }
# Use the bundled busybox for every tool, independent of the base image.
for tool in tr head sed cp mkdir chmod basename cat; do
  eval "$tool() { \$BB $tool \"\$@\"; }"
done

# ── 1. Validate input ─────────────────────────────────────────────────────────
MONGODB_URI="$(printf '%s' "${MONGODB_URI:-}" | tr -d '\r')"
case "$MONGODB_URI" in
  mongodb://* | mongodb+srv://*) ;;
  *) die "MONGODB_URI is missing or invalid (expected mongodb+srv://...). Set it in deploy/home/.env" ;;
esac

# ── 2. Values generated once and kept in the data volume ─────────────────────
mkdir -p "$STATE" "$MANIFESTS"
FIRST_RUN=false
if [ ! -f "$STATE/generated.env" ]; then
  FIRST_RUN=true
  gen() { tr -dc "$1" </dev/urandom | head -c "$2"; }
  {
    echo "GRAFANA_PASS=$(gen 'a-f0-9' 32)"
    echo "JWT_GENERATED=$(gen 'A-Za-z0-9' 64)"
  } >"$STATE/generated.env"
  chmod 600 "$STATE/generated.env"
fi
# shellcheck disable=SC1091
. "$STATE/generated.env"

JWT="$(printf '%s' "${JWT_SECRET:-}" | tr -d '\r')"
[ -n "$JWT" ] || JWT="$JWT_GENERATED"
[ "${#JWT}" -ge 32 ] || die "JWT_SECRET must be at least 32 characters"

# ── 3. Secrets manifest (base64 "data", so any characters are safe) ──────────
OUT="$MANIFESTS/onetune-secrets.yaml"
# Create the secrets file private (0600) WITHOUT changing this shell's umask:
# k3s inherits the umask, and 077 makes containerd unpack image layers readable
# by root only, so every non-root container fails ("permission denied").
(umask 077; : >"$OUT")
cat >"$OUT" <<EOF
# Written by the onetune-cluster entrypoint on every start. Not in git.
apiVersion: v1
kind: Namespace
metadata:
  name: onetune
  labels:
    pod-security.kubernetes.io/enforce: baseline
---
apiVersion: v1
kind: Namespace
metadata:
  name: monitoring
  labels:
    pod-security.kubernetes.io/enforce: privileged
---
apiVersion: v1
kind: Secret
metadata:
  name: api-secrets
  namespace: onetune
type: Opaque
data:
  MONGODB_URI: "$(printf '%s' "$MONGODB_URI" | b64)"
  JWT_SECRET: "$(printf '%s' "$JWT" | b64)"
---
apiVersion: v1
kind: Secret
metadata:
  name: grafana-admin
  namespace: monitoring
type: Opaque
data:
  admin-user: "$(printf 'admin' | b64)"
  admin-password: "$(printf '%s' "$GRAFANA_PASS" | b64)"
EOF

CRED_FILE=""
for f in /etc/onetune/cloudflared/*.json; do
  [ -f "$f" ] || continue
  [ -z "$CRED_FILE" ] || die "more than one tunnel .json in deploy/home/cloudflared/, keep only one"
  CRED_FILE="$f"
done
if [ -n "$CRED_FILE" ]; then
  TUNNEL_ID=$(sed -n 's/.*"TunnelID" *: *"\([0-9a-fA-F-]*\)".*/\1/p' "$CRED_FILE")
  [ -n "$TUNNEL_ID" ] || die "$(basename "$CRED_FILE") has no TunnelID; is it a cloudflared credentials file?"
  cat >>"$OUT" <<EOF
---
apiVersion: v1
kind: Secret
metadata:
  name: cloudflared-credentials
  namespace: onetune
type: Opaque
data:
  TUNNEL_ID: "$(printf '%s' "$TUNNEL_ID" | b64)"
  credentials.json: "$(b64 <"$CRED_FILE")"
EOF
  log "tunnel credentials loaded (tunnel $TUNNEL_ID)"
else
  log "no tunnel .json in deploy/home/cloudflared/: public URL stays down until you add one"
fi

if [ -f /etc/onetune/secrets/youtube-cookies.txt ]; then
  cat >>"$OUT" <<EOF
---
apiVersion: v1
kind: Secret
metadata:
  name: extractor-secrets
  namespace: onetune
type: Opaque
data:
  YTDLP_COOKIES_BASE64: "$(b64 </etc/onetune/secrets/youtube-cookies.txt | b64)"
EOF
  log "YouTube cookies loaded"
fi

# ── 4. Argo CD + root app (k3s applies these automatically) ──────────────────
cp /opt/onetune/manifests/*.yaml "$MANIFESTS/"

if $FIRST_RUN; then
  cat <<EOF

=================== SAVE THIS IN YOUR PASSWORD MANAGER ===================
  Grafana  <your-url>/grafana   admin / ${GRAFANA_PASS}
  Argo CD  <your-url>/argocd    admin / see deploy/README.md
  (<your-url> = https://onetune-api.shribuilds.in or http://localhost)
==========================================================================

EOF
fi

# ── 5. Kubernetes ─────────────────────────────────────────────────────────────
log "starting k3s"
umask 022 # explicit: containerd must unpack images with normal permissions
exec /bin/k3s server \
  --node-name=onetune-node \
  --disable=metrics-server \
  --secrets-encryption \
  --tls-san=127.0.0.1 \
  --write-kubeconfig-mode=600 \
  "$@"
