# Infrastructure

| Folder         | Status            | What it is                                                                                 |
| -------------- | ----------------- | ------------------------------------------------------------------------------------------ |
| `backup/`      | **in production** | Nightly `pg_dump` script installed on the app VM as `/usr/local/bin/inrent-backup`         |
| `cloudflared/` | **in production** | Cloudflare Tunnel config; `config.server.yml` is used by the `cloudflared` compose service |
| `prometheus/`  | optional          | Prometheus config and alert rules (compose profile `observability`)                        |
| `grafana/`     | optional          | Grafana provisioning and dashboards (compose profile `observability`)                      |
| `litellm/`     | optional          | LiteLLM proxy config (compose profile `litellm`)                                           |
| `kubernetes/`  | **experimental**  | kustomize manifests. Not used in production and not applied by CI                          |
| `terraform/`   | **experimental**  | A written plan only. There are no Terraform modules yet                                    |

Production runs on Docker Compose (`docker-compose.yml` + `docker-compose.prod.yml`) on one VM.
[docs/deployment.md](../docs/deployment.md) covers deploys, rollback, backups and monitoring.
