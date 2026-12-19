# onetune-cluster: ONE image that runs the whole home stack.
#
# k3s (Kubernetes) + bootstrap manifests. On start it installs Argo CD, and
# Argo CD deploys VictoriaMetrics + Grafana and the OneTune backend from git.
#
# Build:  docker build -f docker/cluster.Dockerfile -t ghcr.io/shrinivas2708/onetune-cluster:main .
# Run:    see deploy/home/compose.yaml

# Static busybox with base64 (the k3s image's busybox doesn't include it).
FROM busybox:1.37-musl AS busybox

FROM rancher/k3s:v1.34.13-k3s1

COPY --from=busybox /bin/busybox /opt/onetune/bin/busybox
COPY deploy/cluster/manifests/ /opt/onetune/manifests/
COPY deploy/cluster/entrypoint.sh /opt/onetune/entrypoint.sh

# Kubernetes API (localhost only via compose) and Traefik ingress for the UIs.
EXPOSE 6443 80

VOLUME /var/lib/rancher/k3s

ENTRYPOINT ["/opt/onetune/bin/busybox", "sh", "/opt/onetune/entrypoint.sh"]
CMD []
