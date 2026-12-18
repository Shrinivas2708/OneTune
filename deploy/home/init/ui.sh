#!/bin/sh
# Keeps Argo CD and Grafana port-forwarded to this PC's localhost.
# Restarts each forward if the pod behind it restarts.
set -u

until [ -f /output/kubeconfig.yaml ]; do sleep 3; done
sed 's#https://127.0.0.1:6443#https://k3s:6443#' /output/kubeconfig.yaml >/tmp/kubeconfig
export KUBECONFIG=/tmp/kubeconfig

forward() { # namespace service local:remote
  while true; do
    kubectl -n "$1" port-forward --address 0.0.0.0 "svc/$2" "$3" >/dev/null 2>&1
    sleep 5 # service not there yet, or pod restarted
  done
}

forward argocd argocd-server 8080:443 &
forward monitoring vmks-grafana 3001:80 &
echo "ui: Argo CD https://localhost:8080 | Grafana http://localhost:3001"
wait
