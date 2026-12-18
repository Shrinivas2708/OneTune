#!/usr/bin/env bash
# One-command setup for the OneTune home cluster. Safe to re-run: every step
# skips itself if it's already done.
#
#   ./deploy/scripts/bootstrap.sh
#
# Creates: k3d cluster -> namespaces -> secrets (you type or it generates) ->
# Argo CD -> root app (which deploys onetune + VictoriaMetrics/Grafana).
set -euo pipefail

ARGOCD_VERSION="${ARGOCD_VERSION:-stable}"
CLUSTER=onetune
CTX="k3d-${CLUSTER}"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$REPO_ROOT"

bold() { printf '\n\033[1m%s\033[0m\n' "$*"; }
ok() { printf '  \033[32m✓\033[0m %s\n' "$*"; }
warn() { printf '  \033[33m!\033[0m %s\n' "$*"; }
die() { printf '  \033[31m✗\033[0m %s\n' "$*" >&2; exit 1; }

secret_exists() { kubectl -n "$1" get secret "$2" >/dev/null 2>&1; }
rand_hex() { openssl rand -hex "$1"; }

# ── 0. Tools ──────────────────────────────────────────────────────────────────
bold "0/6 Checking tools"
for bin in docker kubectl k3d openssl base64; do
  command -v "$bin" >/dev/null || die "$bin not found. See deploy/README.md section 4."
done
docker info >/dev/null 2>&1 || die "Docker isn't running. Start Docker Desktop first."
ok "docker, kubectl, k3d, openssl present"

# ── 1. Cluster ────────────────────────────────────────────────────────────────
bold "1/6 Cluster"
VOLUME_EXISTED=false
docker volume inspect onetune-storage >/dev/null 2>&1 && VOLUME_EXISTED=true

if k3d cluster get "$CLUSTER" >/dev/null 2>&1; then
  ok "cluster '${CLUSTER}' already exists"
  k3d cluster start "$CLUSTER" >/dev/null 2>&1 || true
else
  k3d cluster create --config deploy/k3d/cluster.yaml
  ok "cluster created"
fi
kubectl config use-context "$CTX" >/dev/null
for node in $(docker ps --format '{{.Names}}' | grep "^k3d-${CLUSTER}-"); do
  policy=$(docker inspect -f '{{.HostConfig.RestartPolicy.Name}}' "$node")
  if [ "$policy" != "unless-stopped" ] && [ "$policy" != "always" ]; then
    docker update --restart unless-stopped "$node" >/dev/null
  fi
done
ok "cluster containers restart automatically after reboot"
kubectl wait --for=condition=Ready node --all --timeout=120s >/dev/null
ok "node Ready"

# ── 2. Namespaces ─────────────────────────────────────────────────────────────
bold "2/6 Namespaces"
kubectl apply -f deploy/k8s/namespace.yaml >/dev/null
kubectl create namespace monitoring --dry-run=client -o yaml | kubectl apply -f - >/dev/null
kubectl label namespace monitoring pod-security.kubernetes.io/enforce=privileged --overwrite >/dev/null
ok "onetune, monitoring"

# ── 3. Secrets ────────────────────────────────────────────────────────────────
bold "3/6 Secrets (never stored in git)"
SHOW_CREDS=()

if secret_exists onetune mongodb-secrets && secret_exists onetune api-secrets; then
  ok "mongodb-secrets, api-secrets already exist"
else
  MONGO_PASS=""
  if $VOLUME_EXISTED; then
    warn "Existing data volume found: Mongo needs the ORIGINAL password."
    read -rsp "  Mongo password (from your password manager): " MONGO_PASS; echo
    [ -n "$MONGO_PASS" ] || die "Password required when reusing existing data."
  else
    MONGO_PASS=$(rand_hex 24)
    SHOW_CREDS+=("MongoDB user 'onetune' password: ${MONGO_PASS}")
  fi

  read -rsp "  JWT_SECRET to reuse from Render (Enter = generate new): " JWT_SECRET; echo
  if [ -z "$JWT_SECRET" ]; then JWT_SECRET=$(openssl rand -base64 48 | tr -d '\n'); fi
  [ "${#JWT_SECRET}" -ge 32 ] || die "JWT_SECRET must be at least 32 characters."

  kubectl -n onetune create secret generic mongodb-secrets \
    --from-literal=MONGO_INITDB_ROOT_USERNAME=onetune \
    --from-literal=MONGO_INITDB_ROOT_PASSWORD="$MONGO_PASS" \
    --dry-run=client -o yaml | kubectl apply -f - >/dev/null
  kubectl -n onetune create secret generic api-secrets \
    --from-literal=JWT_SECRET="$JWT_SECRET" \
    --from-literal=MONGODB_URI="mongodb://onetune:${MONGO_PASS}@mongodb:27017/OneTune?authSource=admin" \
    --dry-run=client -o yaml | kubectl apply -f - >/dev/null
  unset MONGO_PASS JWT_SECRET
  ok "mongodb-secrets, api-secrets created"
fi

if secret_exists onetune extractor-secrets; then
  ok "extractor-secrets already exists"
elif [ -f secrets/youtube-cookies.txt ]; then
  kubectl -n onetune create secret generic extractor-secrets \
    --from-literal=YTDLP_COOKIES_BASE64="$(base64 -w0 secrets/youtube-cookies.txt)" >/dev/null
  ok "extractor-secrets created from secrets/youtube-cookies.txt"
else
  warn "No secrets/youtube-cookies.txt: extractor runs without YouTube cookies (optional)"
fi

if secret_exists onetune cloudflared-token; then
  ok "cloudflared-token already exists"
else
  echo "  Cloudflare tunnel token (Zero Trust > Networks > Tunnels > your tunnel)."
  read -rsp "  Paste token (Enter = skip, tunnel stays down until added): " TUNNEL_TOKEN; echo
  if [ -n "$TUNNEL_TOKEN" ]; then
    kubectl -n onetune create secret generic cloudflared-token \
      --from-literal=TUNNEL_TOKEN="$TUNNEL_TOKEN" >/dev/null
    ok "cloudflared-token created"
  else
    warn "Skipped. Rerun this script later to add it."
  fi
  unset TUNNEL_TOKEN
fi

if secret_exists monitoring grafana-admin; then
  ok "grafana-admin already exists"
else
  GRAFANA_PASS=$(rand_hex 16)
  kubectl -n monitoring create secret generic grafana-admin \
    --from-literal=admin-user=admin \
    --from-literal=admin-password="$GRAFANA_PASS" >/dev/null
  SHOW_CREDS+=("Grafana login: admin / ${GRAFANA_PASS}")
  unset GRAFANA_PASS
  ok "grafana-admin created"
fi

# ── 4. Argo CD ────────────────────────────────────────────────────────────────
bold "4/6 Argo CD"
kubectl create namespace argocd --dry-run=client -o yaml | kubectl apply -f - >/dev/null
kubectl apply -n argocd --server-side --force-conflicts \
  -f "https://raw.githubusercontent.com/argoproj/argo-cd/${ARGOCD_VERSION}/manifests/install.yaml" >/dev/null
kubectl -n argocd rollout status deploy/argocd-server --timeout=300s >/dev/null
kubectl -n argocd rollout status deploy/argocd-repo-server --timeout=300s >/dev/null
kubectl -n argocd rollout status statefulset/argocd-application-controller --timeout=300s >/dev/null
ok "Argo CD ${ARGOCD_VERSION} running"
if secret_exists argocd argocd-initial-admin-secret; then
  ARGO_PASS=$(kubectl -n argocd get secret argocd-initial-admin-secret -o jsonpath='{.data.password}' | base64 -d)
  SHOW_CREDS+=("Argo CD login: admin / ${ARGO_PASS} (change it in the UI, then delete argocd-initial-admin-secret)")
  unset ARGO_PASS
fi

# ── 5. Root app ───────────────────────────────────────────────────────────────
bold "5/6 Deploying apps (root -> projects, vmks monitoring, onetune)"
kubectl apply -f deploy/argocd/root.yaml >/dev/null
ok "root app applied"

echo "  Waiting up to 10 min for apps to become Healthy..."
deadline=$((SECONDS + 600))
while :; do
  status=$(kubectl -n argocd get applications -o \
    jsonpath='{range .items[*]}{.metadata.name}={.status.sync.status}/{.status.health.status}{" "}{end}' 2>/dev/null || true)
  printf '\r  %-100s' "$status"
  healthy=$(echo "$status" | tr ' ' '\n' | grep -c 'Synced/Healthy' || true)
  total=$(echo "$status" | tr ' ' '\n' | grep -c '=' || true)
  if [ "$total" -ge 3 ] && [ "$healthy" -eq "$total" ]; then echo; ok "all apps Synced/Healthy"; break; fi
  if [ $SECONDS -ge $deadline ]; then
    echo; warn "Not all healthy yet. Check: kubectl -n onetune get pods; kubectl -n monitoring get pods"
    warn "Common causes: image tags still 'initial', GHCR packages private, cloudflared token skipped."
    break
  fi
  sleep 10
done

# ── 6. Summary ────────────────────────────────────────────────────────────────
bold "6/6 Done"
if [ ${#SHOW_CREDS[@]} -gt 0 ]; then
  echo "  SAVE THESE IN YOUR PASSWORD MANAGER NOW (shown once):"
  for line in "${SHOW_CREDS[@]}"; do echo "    $line"; done
fi
cat <<'EOF'

  Open the UIs (localhost only):
    ./deploy/scripts/ui.sh
      Argo CD  -> https://localhost:8080
      Grafana  -> http://localhost:3001   (Dashboards > Kubernetes / Node Exporter)

  Public API (after the tunnel token is added):
    curl https://api.onetune.shribuilds.in/health
EOF
