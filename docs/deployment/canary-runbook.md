# API server canary runbook (#1563)

The API server rolls out with Argo Rollouts (`infra/kubernetes/canary/rollout.yaml`),
started by the **Canary deployment** GitHub Actions workflow (`.github/workflows/canary-deploy.yml`).

| Setting | Value |
| --- | --- |
| Canary traffic | 10% (NGINX ingress weight) |
| Minimum canary window | 15 minutes (`canary_duration_minutes`) |
| Automatic rollback | canary 5xx rate > 1% (Prometheus, checked every 30 s, `failureLimit: 0`) |
| Rollback time | under 2 minutes after the threshold is crossed |
| Alert | Slack `#deployments` via the `SLACK_DEPLOYMENTS_WEBHOOK_URL` secret |
| Status | Job summary of the workflow run and `kubectl argo rollouts get rollout soroban-identity` |

## Start a canary

GitHub → Actions → *Canary deployment* → *Run workflow*, or:

```bash
gh workflow run canary-deploy.yml -f image_tag=<tag> -f canary_duration_minutes=15 \
  -f canary_health_url=https://canary.api.example.com/health -f metrics_url=<metrics-json-url>
```

## Watch it

```bash
kubectl argo rollouts get rollout soroban-identity --watch
kubectl argo rollouts list analysisruns   # analysis runs in the background during the canary
```

## Check the 10% split in the access logs

```bash
# Requests that reached each Service over the last 15 minutes, from the ingress-nginx logs
kubectl logs -n ingress-nginx deploy/ingress-nginx-controller --since=15m \
  | grep -oE 'soroban-identity-(stable|canary)-3001' | sort | uniq -c
```

The canary count should be about 10% of the total.

## Promote manually

```bash
kubectl argo rollouts promote soroban-identity          # move to the next step
kubectl argo rollouts promote soroban-identity --full   # skip the remaining steps and analysis
```

## Roll back manually

```bash
kubectl argo rollouts abort soroban-identity   # send all traffic back to stable at once
kubectl argo rollouts undo soroban-identity    # go back to the previous revision
kubectl argo rollouts retry rollout soroban-identity   # retry a canary that was aborted
```

After a manual rollback, post in `#deployments` with the image tag and the reason.
