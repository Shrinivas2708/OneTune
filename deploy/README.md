# OneTune on your own PC

The whole backend runs on your Windows PC instead of Render. You start **one container** from **one image** (`ghcr.io/shrinivas2708/onetune-cluster`). It runs Kubernetes (k3s), k3s installs Argo CD by itself, and Argo CD pulls everything else from this repo: OneTune, the Cloudflare Tunnel, and VictoriaMetrics + Grafana. The database stays on **MongoDB Atlas**.

You only need **Docker Desktop**. No kubectl, k3d or helm on the PC.

---

## 1. What runs where

```
 Phone app / admin site
          |  https://onetune-api.shribuilds.in
          v
   Cloudflare edge (TLS, WAF, rate limits)
          ^
          |  outbound-only tunnel (your PC dials out; nothing dials in)
 ┌────────┴──────── Docker Desktop: ONE container "onetune" (image onetune-cluster) ──┐
 │  entrypoint -> writes Secrets + Argo CD manifests -> starts k3s (Kubernetes)      │
 │    ns argocd      Argo CD  -- pulls --> github.com/Shrinivas2708/OneTune          │
 │    ns onetune     cloudflared x2 -> api -> extractor / jiosaavn / spotify         │
 │                                     \-> MongoDB Atlas (internet) <- nightly dump  │
 │    ns monitoring  vmagent -> victoria-metrics <- grafana; kube-state-metrics, n-e │
 │  Traefik (one URL, by path): / -> api, /argocd -> Argo CD, /grafana -> Grafana    │
 └───────────────────────────────────────────────────────────────────────────────────┘
          ^ images
   GitHub Actions -> ghcr.io/shrinivas2708/onetune-*  (and bumps tags in deploy/k8s)
```

**Startup chain:** `docker compose up -d` -> entrypoint writes Secrets + manifests -> k3s starts and auto-applies them -> Argo CD installs -> root app -> monitoring + OneTune.

**Deploy flow afterwards:** push to `main` -> Actions builds images -> Actions commits new tags -> Argo CD syncs (checks every ~2 min) -> new pods.

### Every service is its own pod

Each one is a separate Kubernetes Deployment: it starts, restarts, scales and updates on its own, has its own memory limit and health check, and shows up separately in Grafana.

| Namespace | Pod(s) | What it does |
|---|---|---|
| `onetune` | `api` | Bun/Hono API, the only thing the tunnel can reach |
| | `extractor` | yt-dlp (YouTube) |
| | `jiosaavn` | JioSaavn API |
| | `spotify` | Spotify metadata / imports |
| | `cloudflared` x2 | Cloudflare Tunnel connectors |
| | `mongodb-backup-*` | Nightly job: dumps Atlas to a local volume |
| `monitoring` | `victoria-metrics-0` | Stores metrics (app `victoria-metrics`) |
| | `vmagent`, `kube-state-metrics`, `node-exporter` | Scraping (app `victoria-metrics-k8s`) |
| | `grafana` | Dashboards |
| | `kube-state-metrics`, `node-exporter` | Kubernetes and node metrics |
| `argocd` | `argocd-server`, `-repo-server`, `-application-controller`, `-redis`, `-applicationset-controller` | GitOps |

If `extractor` crashes, only `extractor` restarts; search keeps working on JioSaavn and Spotify.

### Frontend: keep it on Vercel

The website is static, the APK download page should work when your PC is off, and Vercel gives you a free CDN. Keep `website/` on Vercel with `VITE_API_URL=https://onetune-api.shribuilds.in`.

---

## 2. Read before you start

- **Domain on Cloudflare:** `shribuilds.in` must use Cloudflare nameservers (free plan is fine).
- **Cloudflare and audio:** YouTube audio is proxied through the API, so it passes through the tunnel. Cloudflare's CDN terms restrict serving video and other large files on Free/Pro/Business plans, and tunnel hostnames fall under those terms. Light household use is unlikely to be noticed, but it is a real risk. JioSaavn streams and all downloads go direct to the phone. Fallback if needed: Tailscale.
- **MongoDB Atlas network access:** your home IP changes, so Atlas must allow it. Either keep `0.0.0.0/0` (what Render needed too) with a strong password, or add your current IP and update it when it changes (Atlas > Network Access).
- **Use a dedicated Atlas user:** Atlas > Database Access > Add user with a long random password and only `readWrite` on the `OneTune` database. Don't use an admin user.
- **Uptime = your PC's uptime.**
- **Never run `docker compose down -v`.** The `-v` deletes the volumes that hold your database and passwords. Plain `down` is fine.

---

## 3. Prepare Windows (once)

**Docker Desktop** (Settings)
- General: **Start Docker Desktop when you sign in** = ON
- General: **Expose daemon on tcp://localhost:2375 without TLS** = OFF
- Docker Compose v2.24 or newer (any recent Docker Desktop)

**Give WSL enough memory.** In PowerShell, check your RAM and cores first:

```powershell
"{0:N0} GB RAM, {1} logical cores" -f ((Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory/1GB), $env:NUMBER_OF_PROCESSORS
```

Give WSL about 60% of RAM (16 GB PC: `10GB`, 8 GB PC: `5GB`) and half the cores:

```powershell
@"
[wsl2]
memory=10GB
processors=6
"@ | Set-Content -Path "$env:USERPROFILE\.wslconfig" -Encoding ascii
Get-Content "$env:USERPROFILE\.wslconfig"
wsl --shutdown
```

Then restart Docker Desktop. If you set less than 10GB, also lower `mem_limit` in `deploy/home/compose.yaml` to about 1 GB below it.

**Never sleep on AC power** (PowerShell as admin):

```powershell
powercfg /change standby-timeout-ac 0
powercfg /change hibernate-timeout-ac 0
```

**Disk encryption:** BitLocker (Pro) or Device encryption (Home).

**Router:** no port forwarding needed. Turn UPnP off if you can.

---

## 4. Build the images (once, then automatic)

1. Merge this branch into `main`.
2. GitHub > Actions > **Build images** > **Run workflow**.
3. When it finishes, the bot commits real tags into `deploy/k8s/kustomization.yaml`. Until then tags say `initial` and OneTune pods can't start (Argo CD and monitoring still come up).
4. Make the 4 packages public: GitHub > profile > Packages > each `onetune-*` > Package settings > Change visibility > **Public**. Images contain no secrets (`.dockerignore`).

---

## 5. Cloudflare Tunnel (command line, no Zero Trust signup)

This creates a **locally-managed** tunnel with the `cloudflared` CLI. It works on the normal free Cloudflare account and never opens the Zero Trust billing page. `cloudflared` runs through Docker, so there's nothing to install. Commands are PowerShell, run from `deploy/home`.

**Hostname:** the home API is `onetune-api.shribuilds.in`. Cloudflare's free certificate only covers `shribuilds.in` and one level below it, so a two-level name like `api.onetune.shribuilds.in` would fail with an SSL error. The old `api.onetune` name stays on Render during the switch-over (section 10).

```powershell
cd $env:USERPROFILE\OneTune\deploy\home
```

**1. Log in** (once). It prints a link: open it, sign in to Cloudflare, click `shribuilds.in`, then **Authorize**.

```powershell
docker run --rm -it -v "${PWD}\cloudflared:/home/nonroot/.cloudflared" cloudflare/cloudflared:latest tunnel login
```

This saves `deploy/home/cloudflared/cert.pem`.

**2. Create the tunnel.** Saves `deploy/home/cloudflared/<tunnel-id>.json` (the credentials).

```powershell
docker run --rm -v "${PWD}\cloudflared:/home/nonroot/.cloudflared" cloudflare/cloudflared:latest tunnel create onetune-home
```

**3. Point the hostname at it.** Creates the DNS record `onetune-api` -> `<tunnel-id>.cfargotunnel.com`.

```powershell
docker run --rm -v "${PWD}\cloudflared:/home/nonroot/.cloudflared" cloudflare/cloudflared:latest tunnel route dns onetune-home onetune-api.shribuilds.in
docker run --rm -v "${PWD}\cloudflared:/home/nonroot/.cloudflared" cloudflare/cloudflared:latest tunnel list
```

**4. Put `cert.pem` somewhere safe.** It can create and delete tunnels and DNS records for the whole account; the cluster doesn't need it (only the `.json`). Move it to your password manager or an encrypted folder, and bring it back only to manage tunnels:

```powershell
Move-Item cloudflared\cert.pem $env:USERPROFILE\Documents\cloudflare-cert.pem
```

Both files are gitignored. On every start, the container's entrypoint turns the `.json` into the `cloudflared-credentials` Secret. The tunnel sends every request to the `api` Service.

**Harden the zone** (`shribuilds.in` dashboard)
- SSL/TLS > Edge Certificates: **Always Use HTTPS** ON, **Minimum TLS 1.2**
- Security > WAF > **Rate limiting rules**: `URI Path starts with /v1/auth`, e.g. 10 requests / 10 s per IP, Block
- Security > Bots: keep **Bot Fight Mode OFF** (it breaks the mobile app's API calls)

---

## 6. Start everything

**Memory:** the whole stack uses about **2.5 GB**. The container is capped at 4 GB (`ONETUNE_MEMORY` in `.env`). Your WSL limit in `.wslconfig` must be at least 1 GB above that.

**Get the image.** After the "Build images" workflow has run once on `main` (section 4), `docker compose` pulls it. Or build it yourself from the repo root:

```powershell
docker build -f docker/cluster.Dockerfile -t ghcr.io/shrinivas2708/onetune-cluster:main .
```

**Configure** (PowerShell):

```powershell
cd deploy\home
Copy-Item .env.example .env
notepad .env
```

- `MONGODB_URI=` **required**: your Atlas connection string, e.g. `mongodb+srv://onetune:PASSWORD@cluster0.xxxxx.mongodb.net/OneTune?retryWrites=true&w=majority` (URL-encode special characters in the password)
- `JWT_SECRET=` optional: Render's value, so existing logins keep working
- `ONETUNE_MEMORY=4g`: lower only if your PC is short on RAM
- Tunnel: the `<tunnel-id>.json` from section 5 in `deploy\home\cloudflared\`
- Optional YouTube cookies: `secrets\youtube-cookies.txt` in the repo root

**Start:**

```powershell
docker compose up -d
docker logs onetune 2>&1 | Select-String "onetune:|Grafana|Argo"    # SAVE the Grafana password (first start only)
```

Wait 5 to 10 minutes on first start (it downloads Argo CD, monitoring and the backend), then open:

Everything is on **one URL**, split by path. The same paths work on the public tunnel URL and on this PC:

| Path | Public (tunnel) | This PC | What |
|---|---|---|---|
| `/` | https://onetune-api.shribuilds.in/health | http://localhost/health | OneTune API |
| `/argocd` | https://onetune-api.shribuilds.in/argocd | http://localhost/argocd | Argo CD, user `admin` |
| `/grafana` | https://onetune-api.shribuilds.in/grafana | http://localhost/grafana | Grafana, user `admin` |

How it's wired: Cloudflare Tunnel -> `cloudflared` -> Traefik -> by path. The DNS record for `onetune-api` (created by `cloudflared tunnel route dns`, section 5) is the only DNS you need.

**Argo CD and Grafana are now on the internet.** They are protected only by their passwords, so change Argo CD's admin password right away (below) and keep Grafana's generated one.

Argo CD's first password:

```powershell
docker exec onetune kubectl -n argocd get secret argocd-initial-admin-secret -o go-template='{{.data.password | base64decode}}'
```

Change it in Argo CD (User Info > Update password), save it, then delete the initial one:

```powershell
docker exec onetune kubectl -n argocd delete secret argocd-initial-admin-secret
```

**Check it worked**

```powershell
docker ps --filter name=onetune                            # Up
docker exec onetune kubectl get pods -A                    # all Running / Completed
docker exec onetune kubectl -n argocd get applications     # root, victoria-metrics, victoria-metrics-k8s, grafana, monitoring-extras, onetune: Synced / Healthy
curl.exe https://onetune-api.shribuilds.in/health
```

### Shortcut for kubectl

```powershell
# PowerShell ($PROFILE)
function k { docker exec -i onetune kubectl @args }
```

```bash
# WSL / Git Bash (~/.bashrc)
alias k='docker exec -i onetune kubectl'
```

---

## 7. What's inside the image

| Part | Job |
|---|---|
| `rancher/k3s:v1.34.13-k3s1` | Kubernetes. Kubernetes API on 127.0.0.1:6443 only, Secrets encrypted at rest, metrics-server off (VictoriaMetrics covers it), Traefik routes `/`, `/argocd`, `/grafana` |
| `deploy/cluster/entrypoint.sh` | Runs on every start: checks `.env`, generates the Grafana password and a fallback JWT **once** (kept in the data volume), writes Namespaces + Secrets, copies the Argo CD manifests, then starts k3s |
| `deploy/cluster/manifests/argocd.yaml` | Argo CD 3.6 via Helm, trimmed for a PC (no Dex, notifications or ApplicationSets; memory limits), served under `/argocd` |
| `deploy/cluster/manifests/ingress.yaml` | Path routing for `/argocd` and `/grafana` (the API's `/` is in `deploy/k8s/ingress.yaml`) |
| `deploy/cluster/manifests/argocd-root.yaml` | The `root` app: points Argo CD at `deploy/argocd/apps` on GitHub |

Everything else comes from git through Argo CD, so most changes are a `git push`, not an image rebuild. Rebuild the image only when `deploy/cluster/` changes (the workflow does it).

| Volume | Holds |
|---|---|
| `data` | Cluster state, generated passwords, every PersistentVolume (VictoriaMetrics, Grafana, Atlas backup copies) |

**Argo CD layout (app of apps)**

```
deploy/cluster/manifests/argocd-root.yaml   creates App "root" -> deploy/argocd/apps
deploy/argocd/apps/
  projects.yaml            (wave -1) AppProjects "onetune" and "platform"
  victoria-metrics.yaml      (wave 0)  App "victoria-metrics": victoria-metrics-single 0.53.0
  victoria-metrics-k8s.yaml  (wave 1)  App "victoria-metrics-k8s": vmagent 0.54.0 + kube-state-metrics 9.2.0 + node-exporter 6.0.1
  grafana.yaml               (wave 1)  App "grafana": grafana 15.5.0 (Grafana 13.4)
  monitoring-extras.yaml     (wave 1)  App "monitoring-extras": OneTune dashboard
  onetune.yaml               (wave 1)  App "onetune": deploy/k8s
```

- `onetune` project: only this repo, only the `onetune` namespace, never Secrets or RBAC.
- `platform` project: only the VictoriaMetrics, prometheus-community and grafana-community Helm repos (+ this repo for values), only `monitoring` / `kube-system`, cluster-wide objects allowed (scrapers need ClusterRoles).
- To add something: drop another Application into `deploy/argocd/apps/` and push.

---

## 8. Monitoring: three separate apps

Each part is its own Argo CD app, so you can sync, roll back or debug one without touching the others. No operator or CRDs.

| Argo CD app | Charts | Pods | Values |
|---|---|---|---|
| `victoria-metrics` | victoria-metrics-single | `victoria-metrics-0`: stores metrics, 7 days, 5 Gi, at `http://victoria-metrics.monitoring.svc:8428` | `deploy/monitoring/victoria-metrics.yaml` |
| `victoria-metrics-k8s` | victoria-metrics-agent, kube-state-metrics, prometheus-node-exporter | `vmagent` (scrapes every 60 s, writes to victoria-metrics), `kube-state-metrics`, `node-exporter` | `vmagent.yaml`, `kube-state-metrics.yaml`, `node-exporter.yaml` |
| `grafana` | grafana | `grafana` at `<your-url>/grafana` | `deploy/monitoring/grafana.yaml` |
| `monitoring-extras` | (kustomize) | OneTune dashboard ConfigMap | `deploy/monitoring/extras/` |

What vmagent scrapes (chart defaults): Kubernetes API server, kubelet, cAdvisor (per-container CPU, memory, network), and every Service or Pod annotated `prometheus.io/scrape: "true"`: kube-state-metrics, node-exporter and the `cloudflared` pods.

Open `<your-url>/grafana` > Dashboards:
- **OneTune** folder > **OneTune / Services** (`deploy/monitoring/extras/onetune-dashboard.json`):
  - ready pods per service, restarts in the last 24 h, pods not Running
  - CPU, memory, memory vs limit, CPU throttling, network in/out, all per pod
  - Cloudflare Tunnel requests, errors and edge connections
  - hours since the last successful Atlas backup
- **Kubernetes** folder: Global, Namespaces, Nodes, Pods (dotdc), Node Exporter Full
- **VictoriaMetrics** folder: VictoriaMetrics single, vmagent (is scraping healthy?)

Lost the Grafana password:

```bash
k -n monitoring get secret grafana-admin -o go-template='{{index .data "admin-password" | base64decode}}'
```

Check what vmagent is scraping:

```bash
k -n monitoring port-forward svc/vmagent 8429:8429   # http://localhost:8429/targets
```

**Choices made for k3s in a container**
- node-exporter skips the host root mount, which fails when the node is a container.
- Grafana gets 768Mi: Grafana 13's first start (database migrations) needs more than the old 256Mi and was OOM-killed in a loop. Its liveness probe waits 120 s.
- Grafana's password comes from the `grafana-admin` Secret so Argo CD doesn't rotate it.
- Dashboards download from GitHub when Grafana starts.
- No alerting yet. Add vmalert + Alertmanager as a fourth app when you want Telegram / Discord alerts.

---

## 9. MongoDB Atlas

The API and the backup job read `MONGODB_URI` from the `api-secrets` Secret, which comes from `deploy/home/.env`. No data moves: the app keeps using the same Atlas database Render used.

**Check the API can reach Atlas**

```bash
k -n onetune logs deploy/api | grep -i mongo
```

**Change the URI** (new user / password): edit `.env`, then

```bash
docker compose up -d
k -n onetune rollout restart deploy/api
```

**Make a user admin:** Atlas > Browse Collections > `OneTune.users` > find your user > set `isAdmin: true`.

After the app works from home: suspend the Render services. If Render had its own Atlas user, delete it.

---

## 10. Switch the clients (no downtime)

Render (old `api.onetune.shribuilds.in`) and the home cluster (new `onetune-api.shribuilds.in`) use the **same Atlas database**, so both can run at once while people update.

1. **Website / admin (Vercel):** Project > Settings > Environment Variables: set `VITE_API_URL=https://onetune-api.shribuilds.in` (or rely on the new default in `website/src/config.ts`), then redeploy.
2. **New APK** pointing at the new host: bump the version, build, tag (see "New app versions" in the main docs). The release workflow updates `release.json`, and the in-app update prompt tells existing users to update.
3. **Watch Render's traffic** drop over a week or two, then suspend Render and delete the `api.onetune` DNS record.
4. **Old dev Compose stack** (repo root `docker-compose.yml`): `docker compose down` there. Its MongoDB publishes 27017 with no password.

---

## 11. Day-to-day

Run from `deploy/home` (or use the `k` alias from the repo root).

```bash
# Start / stop the whole thing (data is kept)
docker compose up -d
docker compose stop
docker compose start

# Status
k get pods -A
k -n argocd get applications
k top pods -n onetune

# Logs
k -n onetune logs deploy/api -f
k -n onetune logs deploy/extractor --since=30m
docker logs onetune --tail=100            # entrypoint + Kubernetes itself

# Restart one service
k -n onetune rollout restart deploy/extractor

# Deploy now instead of waiting ~2 min
k -n argocd annotate app onetune argocd.argoproj.io/refresh=hard --overwrite

# Roll back: revert the bot's "chore(deploy): images -> ..." commit and push
```

**Change a secret** (new tunnel credentials, new cookies, new JWT): edit `.env`, `secrets/youtube-cookies.txt` or `deploy/home/cloudflared/*.json`, then

```bash
docker compose up -d --force-recreate    # entrypoint rewrites Secrets; pods and data are kept
k -n onetune rollout restart deploy/cloudflared deploy/extractor deploy/api
```

### Backups

A job dumps Atlas nightly at 03:30 IST and keeps the last 14 inside the `data` volume. The free Atlas tier has no backups of its own, so these matter. Copy them off the PC weekly.

```bash
# Run one now
k -n onetune create job --from=cronjob/mongodb-backup backup-now-$(date +%s)

# Copy all backups to ./mongo-backups (repo root, gitignore it or move it)
mkdir -p mongo-backups
docker run --rm -v onetune-home_data:/s:ro -v "$PWD/mongo-backups":/out alpine \
  sh -c 'cp /s/storage/*mongodb-backups*/*.archive.gz /out/ && ls -lh /out'

# Restore one INTO ATLAS (replaces current data there). WSL / Git Bash:
read -rs MONGODB_URI   # paste the Atlas URI
docker run --rm -i -e MONGODB_URI mongo:7 \
  sh -c 'mongorestore --uri="$MONGODB_URI" --gzip --archive --drop' \
  < mongo-backups/onetune-YYYYMMDD-HHMMSS.archive.gz
unset MONGODB_URI
```

Test a restore once so you know it works.

### Upgrades

- **Kubernetes:** change the `rancher/k3s` tag in `docker/cluster.Dockerfile` (one minor version at a time), push, then `docker compose pull; docker compose up -d`.
- **Argo CD:** bump `version` in `deploy/cluster/manifests/argocd.yaml`, push (the workflow rebuilds the image), then `docker compose pull; docker compose up -d`.
- **Monitoring:** bump `targetRevision` in `deploy/argocd/apps/monitoring.yaml`, push.
- **cloudflared:** pin a release tag in `deploy/k8s/kustomization.yaml`, push.
- Clean old images: `docker system prune -a --filter "until=168h"` (doesn't touch volumes).

---

## 12. Security checklist

| Area | What's in place | Where |
|---|---|---|
| Inbound exposure | No router ports. Public through the tunnel: API at `/`, Argo CD at `/argocd`, Grafana at `/grafana` (password-protected) | `cloudflared.yaml`, `ingress.yaml` |
| Cluster admin | Kubernetes API only on 127.0.0.1 | `compose.yaml` |
| Pod-to-pod | Default deny. cloudflared -> api -> providers only; monitoring may read cloudflared metrics | `networkpolicies.yaml` |
| Home LAN | OneTune pods can't reach 10/8, 172.16/12, 192.168/16, 169.254/16 (blocks SSRF via import URLs) | `networkpolicies.yaml` |
| Secrets | Generated locally, never in git, encrypted at rest in k3s, Argo CD can't manage them, not in images | `entrypoint.sh`, `projects.yaml`, `.dockerignore` |
| JWT | API refuses to start in production with a default or < 32-char secret | `server-env.ts` |
| Containers | Non-root, no privilege escalation, no capabilities, read-only root FS, seccomp, no SA tokens, memory limits | every manifest |
| Namespace policy | `onetune`: Pod Security baseline enforced, restricted warned | `namespace.yaml` |
| MongoDB Atlas | TLS by default; dedicated `readWrite` user on `OneTune` only; URI only in a local Secret | Atlas, `.env` |
| Debug routes | `NODE_ENV=production` turns off `/v1/internal/*` | `api.yaml` |
| Brute force | Cloudflare rate limit on `/v1/auth/*` | step 5 |
| Deploy chain | Images built in Actions, pinned by commit SHA; every change is a git commit | `build-images.yml` |
| Data | Disk encryption, nightly dumps, weekly off-PC copy | step 3, Backups |

**Known trade-offs**
- The `k3s` container runs `privileged` (Kubernetes needs it). It is reachable only from localhost and runs only images you choose.
- The Atlas URI and generated secrets also sit in `.env` and the `data` Docker volume in plain text. Disk encryption covers this.
- `cors()` in the API allows every origin. Low risk (bearer tokens, not cookies); restrict to the Vercel domain later.

---

## 13. Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| `onetune` container keeps restarting | Bad `.env`, or k3s can't run in Docker Desktop | `docker logs onetune --tail=60`; update Docker Desktop; make sure WSL 2 backend is on |
| PC at ~100% RAM, `kubectl` hangs | Not enough memory for the stack | Raise `memory=` in `.wslconfig` (at least `ONETUNE_MEMORY` + 1 GB), `wsl --shutdown`, restart Docker Desktop |
| `argocd` namespace empty after 5 min | Helm install job failing (network) | `k -n kube-system get pods \| grep helm-install`, then `k -n kube-system logs <pod>` |
| `root` app missing | Argo CD CRDs weren't ready yet; k3s retries the install | wait, or `k -n kube-system delete job helm-install-argocd-root` to retry now |
| OneTune pods `ImagePullBackOff` | Tags still `initial`, or GHCR packages private | Run the workflow (step 4); make packages public |
| `CreateContainerConfigError` on cloudflared | No tunnel credentials yet | Do section 5, then `docker compose up -d` |
| `CrashLoopBackOff` "permission denied" | Image needs to write somewhere as non-root | Check logs; add an `emptyDir` for that path or drop `runAsUser` for that service |
| Logs say "MONGODB_URI is missing" | `.env` not filled | Add the Atlas URI to `deploy/home/.env`, `docker compose up -d` |
| api logs: Atlas timeout / `ServerSelectionError` | Home IP not in Atlas Network Access | Atlas > Network Access > add your IP (or `0.0.0.0/0`) |
| api logs: `bad auth` | Wrong user/password, or special characters not URL-encoded | Fix `MONGODB_URI` in `.env`, `docker compose up -d`, restart api |
| Tunnel down / error 1033 | Credentials don't match the DNS record, or UDP 7844 (QUIC) blocked | `k -n onetune logs deploy/cloudflared`; add `- --protocol` `- http2` before `run` in `cloudflared.yaml` |
| 502 from Cloudflare | api not Ready, or hostname URL typo | URL must be `api.onetune.svc.cluster.local:3000` |
| `/argocd` or `/grafana` gives 404 | Argo CD / Grafana not deployed yet | Wait; `k get ingress -A`; `k get pods -A` |
| http://localhost not loading | Port 80 taken on this PC (IIS, Skype) | Change `127.0.0.1:80:80` to `127.0.0.1:8088:80` in `compose.yaml`, use http://localhost:8088 |
| Grafana dashboards empty | vmagent not scraping yet | Grafana > VictoriaMetrics > vmagent dashboard, or the `/targets` page above |
| Grafana pod restarting | Out of memory, or dashboard download failing | Argo CD > grafana pod > LOGS; raise `resources.limits.memory` in `grafana.yaml` |
| `mongodb-backup` job failing | Atlas IP not allowed, or user lacks rights on the database | Argo CD > onetune > mongodb-backup pod > LOGS; check Atlas Network Access and the user's role |
| node-exporter crashing | Mount not allowed | Confirm `hostRootFsMount.enabled: false` and `monitoring` labeled `enforce=privileged` |
| YouTube "sign in to confirm" | Cookies expired | Replace `secrets/youtube-cookies.txt`, see "Change a secret" |
