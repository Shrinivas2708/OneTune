# OneTune on your own PC (Docker + k3d + Argo CD + Cloudflare Tunnel)

Run the whole OneTune backend on your Windows PC instead of Render. Kubernetes runs the pods, Argo CD deploys from git, and a Cloudflare Tunnel gives the app a public HTTPS URL with **zero open ports** on your router.

---

## 1. What runs where

```
 Phone app / admin site
          |
          | https://api.onetune.shribuilds.in
          v
   Cloudflare edge (TLS, WAF, rate limits)
          ^
          | outbound-only tunnel (your PC dials out; nothing dials in)
          |
 ┌────────┴──────────── Your PC: Docker Desktop -> k3d cluster "onetune" ─────────────┐
 │  ns onetune:  cloudflared x2 -> api -> extractor / jiosaavn / spotify             │
 │                                  \-> mongodb (StatefulSet) <- nightly backup job  │
 │  ns argocd:   Argo CD  -- pulls --> github.com/Shrinivas2708/OneTune (deploy/k8s)│
 └────────────────────────────────────────────────────────────────────────────────────┘
          ^
          | images
   GitHub Actions -> ghcr.io/shrinivas2708/onetune-*  (and bumps tags in deploy/k8s)
```

**Deploy flow:** push to `main` -> Actions builds 4 images -> Actions commits new tags to `deploy/k8s/kustomization.yaml` -> Argo CD (polls every ~3 min) syncs -> new pods roll out.

### Frontend: keep it on Vercel (recommended)

| | Vercel (current) | In your cluster |
|---|---|---|
| Up when your PC is off | Yes | No |
| APK download page reachable | Always | Only while PC is on |
| CDN / bandwidth | Global, free | Your home upload |
| Ops work | None | Extra image, extra tunnel route |

The website is static and the admin panel only calls the API, so there is no benefit to hosting it at home. Keep `website/` on Vercel with `VITE_API_URL=https://api.onetune.shribuilds.in`.

---

## 2. Read before you start

- **Domain on Cloudflare:** `shribuilds.in` must use Cloudflare nameservers (free plan is fine). If it doesn't, add the site in Cloudflare and change nameservers at your registrar first.
- **Cloudflare and audio:** YouTube audio is proxied through the API (`/v1/stream/media`), so it passes through the tunnel. Cloudflare's CDN terms restrict serving video and other large files on Free/Pro/Business plans, and tunnel public hostnames fall under those terms. Light household use is unlikely to be noticed, but it is a real risk. JioSaavn streams and all downloads go direct from provider to phone, so they don't touch the tunnel. If it ever becomes a problem, switch to **Tailscale** (private network; each phone joins your tailnet) where this restriction doesn't apply.
- **Uptime = your PC's uptime.** If the PC sleeps, reboots, or loses internet, the app is down.
- **All commands below run in WSL Ubuntu** (Docker Desktop with WSL integration turned on), from the repo root, unless marked *PowerShell*.

---

## 3. Prepare Windows (once)

**Docker Desktop**
- Settings > General: **Start Docker Desktop when you sign in** = ON
- Settings > General: **Expose daemon on tcp://localhost:2375 without TLS** = OFF
- Settings > Resources > WSL integration: ON for your Ubuntu distro

**Limit WSL memory** so the cluster can't starve Windows. Create `%UserProfile%\.wslconfig`:

```ini
[wsl2]
memory=10GB
processors=6
```

Then *PowerShell:* `wsl --shutdown` and restart Docker Desktop.

**Never sleep on AC power** (*PowerShell as admin*):

```powershell
powercfg /change standby-timeout-ac 0
powercfg /change hibernate-timeout-ac 0
```

**Disk encryption:** turn on BitLocker (Pro) or Device encryption (Home). Mongo data and YouTube cookies live on this disk.

**Router:** no port forwarding needed. Turn UPnP off if your router allows.

---

## 4. Install tools in WSL (once)

```bash
# kubectl
curl -LO "https://dl.k8s.io/release/$(curl -Ls https://dl.k8s.io/release/stable.txt)/bin/linux/amd64/kubectl"
sudo install -m 0755 kubectl /usr/local/bin/kubectl && rm kubectl

# k3d
curl -s https://raw.githubusercontent.com/k3d-io/k3d/main/install.sh | bash

# check
docker version && kubectl version --client && k3d version
```

---

## 5. Build the images (once, then automatic)

1. Merge this branch into `main` and push.
2. GitHub > Actions > **Build images** > **Run workflow** (first build ~10 min).
3. When it finishes, the bot commits real image tags into `deploy/k8s/kustomization.yaml`. Until then tags say `initial` and pods can't start.
4. GHCR packages start **private**. Pick one:
   - **Public (simplest, repo is already public):** GitHub > your profile > Packages > each `onetune-*` > Package settings > Change visibility > Public. Images contain no secrets (`.dockerignore` keeps `.env` and `secrets/` out).
   - **Private:** create a classic PAT with only `read:packages`, then after step 7:

     ```bash
     read -rs GHCR_PAT
     kubectl -n onetune create secret docker-registry ghcr-pull \
       --docker-server=ghcr.io --docker-username=shrinivas2708 --docker-password="$GHCR_PAT"
     kubectl -n onetune patch serviceaccount default \
       -p '{"imagePullSecrets":[{"name":"ghcr-pull"}]}'
     unset GHCR_PAT
     ```

---

## 6. Create the cluster

```bash
k3d cluster create --config deploy/k3d/cluster.yaml
kubectl get nodes                      # 1 node, Ready

# Make sure the cluster comes back after a reboot
docker inspect -f '{{.HostConfig.RestartPolicy.Name}}' k3d-onetune-server-0
# if it prints "no":
docker update --restart unless-stopped k3d-onetune-server-0
```

What the config does:
- Kubernetes API listens on **127.0.0.1:6445 only** (not on your LAN)
- Secrets are **encrypted at rest** in the k3s datastore
- Traefik and the service load balancer are disabled (nothing is exposed on the host)
- Volumes live in the Docker volume `onetune-storage`, which **survives `k3d cluster delete`**

---

## 7. Create secrets (never in git)

Values are generated or typed with `read -rs`, so they don't land in shell history.

```bash
kubectl create namespace onetune

# MongoDB root user. SAVE THIS PASSWORD IN YOUR PASSWORD MANAGER:
# if you ever recreate the cluster, the existing data volume needs the same one.
MONGO_PASS=$(openssl rand -hex 24)
echo "$MONGO_PASS"   # copy to password manager, then clear the terminal

kubectl -n onetune create secret generic mongodb-secrets \
  --from-literal=MONGO_INITDB_ROOT_USERNAME=onetune \
  --from-literal=MONGO_INITDB_ROOT_PASSWORD="$MONGO_PASS"

# API: JWT secret (>= 32 chars, enforced at startup in production) + Mongo URI
kubectl -n onetune create secret generic api-secrets \
  --from-literal=JWT_SECRET="$(openssl rand -base64 48)" \
  --from-literal=MONGODB_URI="mongodb://onetune:${MONGO_PASS}@mongodb:27017/OneTune?authSource=admin"

unset MONGO_PASS

# Optional: YouTube cookies for yt-dlp (Netscape cookies.txt)
kubectl -n onetune create secret generic extractor-secrets \
  --from-literal=YTDLP_COOKIES_BASE64="$(base64 -w0 secrets/youtube-cookies.txt)"
```

Tip: reuse the `JWT_SECRET` from Render instead of a new one if you want existing logins to keep working after the move.

The tunnel token secret is created in step 9.

---

## 8. Install Argo CD and connect the repo

```bash
kubectl create namespace argocd
kubectl apply -n argocd --server-side --force-conflicts \
  -f https://raw.githubusercontent.com/argoproj/argo-cd/stable/manifests/install.yaml
kubectl -n argocd rollout status deploy/argocd-server

# First-login password
kubectl -n argocd get secret argocd-initial-admin-secret -o jsonpath='{.data.password}' | base64 -d; echo

# UI (localhost only, never exposed)
kubectl -n argocd port-forward svc/argocd-server 8080:443
# open https://localhost:8080  user: admin
```

In the UI: **User Info > Update password**, save it to your password manager, then:

```bash
kubectl -n argocd delete secret argocd-initial-admin-secret
```

Register the project and the app:

```bash
kubectl apply -f deploy/argocd/project.yaml
kubectl apply -f deploy/argocd/application.yaml
kubectl -n argocd get app onetune -w      # wait for Synced / Healthy (cloudflared stays unhealthy until step 9)
kubectl -n onetune get pods
```

The `onetune` project limits Argo CD to your repo and the `onetune` namespace, and blocks it from touching Secrets or RBAC.

**If the repo becomes private later:** add a read-only deploy key on GitHub and register it:

```bash
ssh-keygen -t ed25519 -N '' -f ~/.ssh/onetune_argocd     # add the .pub as a Deploy key (read-only)
kubectl -n argocd create secret generic onetune-repo \
  --from-literal=type=git \
  --from-literal=url=git@github.com:Shrinivas2708/OneTune.git \
  --from-file=sshPrivateKey=$HOME/.ssh/onetune_argocd
kubectl -n argocd label secret onetune-repo argocd.argoproj.io/secret-type=repository
# then change repoURL in project.yaml and application.yaml to the git@ form
```

---

## 9. Cloudflare Tunnel (the public URL)

**Free up the hostname first**
1. Render: api service > Settings > Custom Domains > remove `api.onetune.shribuilds.in`.
2. Cloudflare > `shribuilds.in` > DNS: delete the existing `api.onetune` record.

**Create the tunnel** (Cloudflare dashboard > Zero Trust > Networks > Tunnels)
1. **Create a tunnel** > type **Cloudflared** > name `onetune-home`.
2. On the install screen, copy only the **token** (the long string after `--token`). Skip the install commands.
3. **Public hostname** > Add:
   - Subdomain `api.onetune`, Domain `shribuilds.in`
   - Service type `HTTP`, URL `api.onetune.svc.cluster.local:3000`
4. Save. Cloudflare creates the DNS record for you.

**Give the token to the cluster**

```bash
read -rs TUNNEL_TOKEN     # paste token, press Enter
kubectl -n onetune create secret generic cloudflared-token --from-literal=TUNNEL_TOKEN="$TUNNEL_TOKEN"
unset TUNNEL_TOKEN
kubectl -n onetune rollout restart deploy/cloudflared
kubectl -n onetune logs deploy/cloudflared | grep -i "registered tunnel connection"

curl -s https://api.onetune.shribuilds.in/health
```

**Harden the zone** (Cloudflare dashboard > `shribuilds.in`)
- SSL/TLS > Edge Certificates: **Always Use HTTPS** ON, **Minimum TLS 1.2**
- Security > WAF > **Rate limiting rules**: add one for `URI Path starts with /v1/auth` (e.g. 10 requests per 10 s per IP, action Block). Stops password guessing on login/register/admin-login.
- Security > Bots: leave **Bot Fight Mode OFF**. It challenges non-browser clients and would break the mobile app's API calls.
- If the token ever leaks: Tunnels > `onetune-home` > **Refresh token**, then recreate the `cloudflared-token` secret.

---

## 10. Move data from Atlas

Runs a temporary pod that dumps Atlas and restores into the local Mongo in one stream (the label lets it past the Mongo network policy).

```bash
read -rs ATLAS_URI    # mongodb+srv://...@cluster0.xxxxx.mongodb.net/OneTune
LOCAL_URI=$(kubectl -n onetune get secret api-secrets -o jsonpath='{.data.MONGODB_URI}' | base64 -d)

kubectl -n onetune run atlas-import --rm -i --restart=Never --image=mongo:7 \
  --labels=app.kubernetes.io/name=mongodb-backup \
  --env="ATLAS_URI=$ATLAS_URI" --env="LOCAL_URI=$LOCAL_URI" \
  -- sh -c 'mongodump --uri="$ATLAS_URI" --archive | mongorestore --uri="$LOCAL_URI" --archive --drop'

unset ATLAS_URI LOCAL_URI
```

Starting fresh instead? Register in the app, then make yourself admin:

```bash
kubectl -n onetune exec -it mongodb-0 -- sh -c \
  'mongosh "mongodb://$MONGO_INITDB_ROOT_USERNAME:$MONGO_INITDB_ROOT_PASSWORD@localhost:27017/OneTune?authSource=admin" \
   --eval "db.users.updateOne({email: \"YOUR_EMAIL\"}, {\$set: {isAdmin: true}})"'
```

**After the app works from home:** suspend the Render services, then rotate or delete the Atlas cluster and its database user.

---

## 11. Point the clients

- **Mobile app:** if your release APK already uses `https://api.onetune.shribuilds.in`, nothing to rebuild. The hostname stays the same; only what's behind it changed.
- **Website / admin (Vercel):** `VITE_API_URL=https://api.onetune.shribuilds.in` (already the default in `website/src/config.ts`).
- **Stop the old local Compose stack** if it's running: `docker compose down`. Its MongoDB publishes port 27017 with no password.

---

## 12. Day-to-day commands

```bash
# Health
kubectl -n onetune get pods
kubectl -n argocd get app onetune
kubectl top pods -n onetune

# Logs
kubectl -n onetune logs deploy/api -f
kubectl -n onetune logs deploy/extractor --since=30m

# Restart one service
kubectl -n onetune rollout restart deploy/extractor

# Deploy now instead of waiting for the ~3 min poll
kubectl -n argocd annotate app onetune argocd.argoproj.io/refresh=hard --overwrite

# Roll back a bad deploy: revert the bot's tag-bump commit, Argo does the rest
git revert <sha-of-"chore(deploy): images -> ..."> && git push

# Refresh YouTube cookies
kubectl -n onetune delete secret extractor-secrets
kubectl -n onetune create secret generic extractor-secrets \
  --from-literal=YTDLP_COOKIES_BASE64="$(base64 -w0 secrets/youtube-cookies.txt)"
kubectl -n onetune rollout restart deploy/extractor

# Pause / resume everything
k3d cluster stop onetune
k3d cluster start onetune
```

### Backups

Nightly at 03:30 IST, last 14 kept. They live on the same disk, so **copy them off the PC every week** (external drive, Google Drive).

```bash
# Run a backup right now
kubectl -n onetune create job --from=cronjob/mongodb-backup backup-now-$(date +%s)

# Copy all backups out of the Docker volume into ./mongo-backups
mkdir -p mongo-backups
docker run --rm -v onetune-storage:/s:ro -v "$PWD/mongo-backups":/out alpine \
  sh -c 'cp /s/*mongodb-backups*/*.archive.gz /out/ && ls -lh /out'

# Restore one (replaces current data)
kubectl -n onetune exec -i mongodb-0 -- sh -c \
  'mongorestore --uri="mongodb://$MONGO_INITDB_ROOT_USERNAME:$MONGO_INITDB_ROOT_PASSWORD@localhost:27017/?authSource=admin" --gzip --archive --drop' \
  < mongo-backups/onetune-YYYYMMDD-HHMMSS.archive.gz
```

Test a restore once, so you know it works before you need it.

### Rebuild the cluster from scratch

Data survives in the `onetune-storage` volume.

```bash
k3d cluster delete onetune
k3d cluster create --config deploy/k3d/cluster.yaml
# redo steps 7 (same MONGO_PASS from your password manager!), 8, and the token part of 9
```

### Upgrades (monthly)

- Docker Desktop: update from its menu.
- k3s: rerun the k3d install script from step 4, then follow "Rebuild the cluster from scratch" (a newer k3d ships a newer k3s).
- Argo CD: rerun the `kubectl apply ... install.yaml` line from step 8.
- cloudflared: pin a newer release tag in `deploy/k8s/kustomization.yaml` and push.
- Clean up old images: `docker system prune -a --filter "until=168h"`.

---

## 13. Security checklist

| Area | What's in place | Where |
|---|---|---|
| Inbound exposure | No router ports. Only `api` is public, through the tunnel | `cloudflared.yaml`, Cloudflare dashboard |
| Cluster admin | k8s API on 127.0.0.1; Argo CD UI only via `port-forward` | `k3d/cluster.yaml` |
| Pod-to-pod traffic | Default deny. cloudflared -> api -> providers/mongo only | `networkpolicies.yaml` |
| Home LAN | Pods can't reach 10/8, 172.16/12, 192.168/16, 169.254/16 (blocks SSRF via import URLs) | `networkpolicies.yaml` |
| Secrets | Created by hand, encrypted at rest, Argo CD can't read/manage them, not in images | step 7, `project.yaml`, `.dockerignore` |
| JWT | API refuses to start in production with a default or < 32-char secret | `packages/config/src/server-env.ts` |
| Containers | Non-root, no privilege escalation, all capabilities dropped, read-only root FS, seccomp, no SA tokens, memory limits | every manifest |
| Namespace policy | Pod Security `baseline` enforced, `restricted` warned | `namespace.yaml` |
| MongoDB | Auth on, no host port, reachable only from api + backup | `mongodb.yaml` |
| Debug routes | `NODE_ENV=production` turns off `/v1/internal/*` | `api.yaml` |
| Brute force | Cloudflare rate limit on `/v1/auth/*` | step 9 |
| Deploy chain | Images built in GitHub Actions, pinned by commit SHA; GitOps means every change is a git commit | `build-images.yml` |
| Data | Disk encryption, nightly dumps, weekly off-PC copy | step 3, Backups |

**Still worth doing later**
- `cors()` in `apps/api/src/app.ts` allows every origin. The API uses bearer tokens, not cookies, so this is low risk; restricting it to the Vercel domain is still cleaner (the mobile app isn't affected by CORS).
- Move the in-memory search cache to Redis before scaling `api` past 1 replica.
- Add an image scan (e.g. Trivy) step to `build-images.yml`.

---

## 14. Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| `ImagePullBackOff` | Tags still `initial`, or GHCR packages private | Run the workflow (step 5); make packages public or add `ghcr-pull` |
| `CreateContainerConfigError` | A secret is missing | `kubectl -n onetune describe pod <pod>`, create the named secret |
| `CrashLoopBackOff` with "permission denied" | Image needs root to write somewhere | Check logs; add an `emptyDir` for that path, or remove the `runAsUser` lines for that service |
| Mongo auth failed after rebuilding cluster | New password vs old data volume | Recreate `mongodb-secrets` and `api-secrets` with the original password |
| Tunnel shows Down / 1033 error | Token secret wrong, or UDP 7844 (QUIC) blocked | Check `kubectl -n onetune logs deploy/cloudflared`; add `- --protocol` `- http2` before `run` in `cloudflared.yaml` |
| 502 from Cloudflare | api pod not Ready, or hostname service URL typo | `kubectl -n onetune get pods`; URL must be `api.onetune.svc.cluster.local:3000` |
| YouTube "sign in to confirm" | Cookies expired | Refresh cookies (Day-to-day section) |
| Argo app `OutOfSync` forever | Someone edited live objects; selfHeal reverts them | Change git, not the cluster |
