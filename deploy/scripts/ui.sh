#!/usr/bin/env bash
# Port-forward Argo CD and Grafana to localhost. Ctrl+C stops both.
set -euo pipefail
kubectl config use-context k3d-onetune >/dev/null

kubectl -n argocd port-forward svc/argocd-server 8080:443 >/dev/null &
ARGO_PID=$!
kubectl -n monitoring port-forward svc/vmks-grafana 3001:80 >/dev/null &
GRAFANA_PID=$!
trap 'kill $ARGO_PID $GRAFANA_PID 2>/dev/null' EXIT INT TERM

echo "Argo CD: https://localhost:8080   (user admin)"
echo "Grafana: http://localhost:3001    (user admin, password in your password manager)"
echo "Grafana password, if lost:"
echo "  kubectl -n monitoring get secret grafana-admin -o jsonpath='{.data.admin-password}' | base64 -d"
echo "Ctrl+C to stop."
wait
