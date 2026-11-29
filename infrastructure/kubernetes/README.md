# Kubernetes (experimental)

> **Experimental. Not used in production.** Production runs on Docker Compose on one VM. See
> [docs/deployment.md](../../docs/deployment.md) and `scripts/deploy-compose.sh`. Nothing in CI applies
> these manifests, and they are not tested against a real cluster.

This folder holds a kustomize base (namespace with Pod Security `restricted`, ConfigMap, migration Job,
Deployments with probes, HPAs, PDB, NetworkPolicies, Ingress) and `staging` / `production` overlays.
It is kept as a starting point for a future move to a cluster.

Known gaps before it could be used:

- There is no Deployment for the console gateway (`apps/console`, the Cloud VPS browser console).
- Images must be built and pushed to a registry first (the CI `docker` job only builds them).
- `deploy.sh` renders an overlay with commit-SHA image tags, applies the migration Job first, then
  rolls out the services. It expects `KUBE_CONFIG` (base64), `ENVIRONMENT` and `GITHUB_SHA`, and is
  run from the repository root.
- PostgreSQL, Redis, an ingress controller with cert-manager, and a secret manager have to be
  provisioned separately (see `../terraform/README.md`, which is also only a plan).
