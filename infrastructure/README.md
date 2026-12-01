# Infrastructure

| Folder         | Status                   | What it is                                                                                                                                                                                                                     |
| -------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `backup/`      | **in production**        | Pre-deploy backup command `/usr/local/bin/inrent-backup`; runs `scripts/backup-db.sh --pre-deploy` (see [docs/deployment.md](../docs/deployment.md#database-backups))                                                          |
| `cloudflared/` | **in production**        | Cloudflare Tunnel config; `config.server.yml` is used by the `cloudflared` compose service                                                                                                                                     |
| `proxmox/`     | tested with all 6 images | Cloud VPS template builder (`build-template.sh`) and a refresh script (`refresh-templates.sh`, run by hand, e.g. monthly), run as root on the Proxmox node; see [docs/cloud-vps.md](../docs/cloud-vps.md#images-and-templates) |
| `prometheus/`  | optional                 | Prometheus config and alert rules (compose profile `observability`)                                                                                                                                                            |
| `grafana/`     | optional                 | Grafana provisioning and dashboards (compose profile `observability`)                                                                                                                                                          |
| `litellm/`     | optional                 | LiteLLM proxy config (compose profile `litellm`)                                                                                                                                                                               |
| `kubernetes/`  | **experimental**         | kustomize manifests. Not used in production and not applied by CI                                                                                                                                                              |
| `terraform/`   | **experimental**         | A written plan only. There are no Terraform modules yet                                                                                                                                                                        |

Production runs on Docker Compose (`docker-compose.yml` + `docker-compose.prod.yml`) on one VM.
[docs/deployment.md](../docs/deployment.md) covers deploys, rollback, backups and monitoring.
