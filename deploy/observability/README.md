# Observability assets — SLO alerting + the metrics inventory

These files are the *external* half of the reliability system. The application
already measures itself: a per-minute SLI ledger in Postgres, hourly SLO
rollups with burn rates, an in-app SLO console (`/system → Reliability`), and
outside-in probes reported by CI into the same ledger. Prometheus/Alertmanager
take those exported gauges and do the one thing an in-process dashboard cannot:
**shout when nobody is looking at it.**

| File | Purpose |
|---|---|
| `prometheus.yml.example` | Copy to `prometheus.yml`. Three scrape options: fixed private target, EC2/ECS service discovery (per-replica), and blackbox-style outside-in probing. |
| `prometheus-rules.yml` | Recording rules + alert rules: SLO burn rate and error budget, latency vs the 400 ms budget, money path, network defense, and process health. |
| `alertmanager.yml.example` | Routing: `page` vs `ticket`, with inhibition so a paging incident does not also generate noise. |

Placeholders to replace: `<AWS_REGION>`, `<METRICS_TOKEN>`, `<PUBLIC_HOSTNAME>`,
`<PRIVATE_ALB_OR_HOST>`, `<ONCALL_WEBHOOK_HOST>`, `<ONCALL_EMAIL>`,
`<CHAT_WEBHOOK_HOST>`.

## Two sources of truth, on purpose

`pos_slo_*` series are published **by the app**, computed from the SLI ledger in
the database — these are the numbers the published SLA and the credit ladder are
based on. The `pos_slo:*` *recording* rules derive availability independently
from the raw HTTP counters. They should agree. When they do not,
`SloLedgerDisagreesWithScrape` fires, and the honest reading is that the
**measurement** is broken (stale rollup job, an unscraped replica, a cache in
front of `/api/health`) rather than that the platform is fine.

That failure mode — a green dashboard while customers time out — is what the
whole reliability tier exists to prevent, so it gets an alert of its own.

## Metrics exported by `GET /api/metrics`

Token-gated when `METRICS_TOKEN` is set (`Authorization: Bearer <token>`).
Counters are per-process: aggregate across replicas, and scrape replicas
directly rather than only through a load balancer.

| Family | Meaning |
|---|---|
| `pos_http_requests_total`, `pos_http_errors_total`, `pos_http_responses_by_class{class}` | Traffic and 5xx, which feed the availability SLI. |
| `pos_http_request_duration_seconds_{bucket,sum,count}` | Latency histogram; the p95 alert reads this. |
| `pos_http_inflight_requests`, `pos_http_event_loop_delay_seconds` | Live saturation — exactly the two inputs the adaptive rate limiter multiplies when it shrinks ceilings. |
| `pos_http_throttled_total`, `pos_http_probe_total` | 429s issued, and probe traffic (probes are excluded from the availability SLI by design). |
| `pos_payments_total`, `pos_payment_failures_total`, `pos_payments_by_{method,outcome}`, `pos_captures_total`, `pos_refunds_total`, `pos_settled_volume_cents`, `pos_refunded_volume_cents` | The money path, including the payment-terminality SLI. `pos_payment_failures_total` counts attempts lost to infrastructure failure only — a card its issuer refuses is a terminal answer under SLA §1 and shows as `pos_payments_by_outcome{outcome="declined"}`, so a wave of refused cards cannot page anyone. |
| `pos_sync_{received,applied,failed}_total` | Offline register sync backlog. |
| `pos_alert{name}` | The app's own in-process alert state (`ALERT_*` thresholds), so the two alerting layers can be compared. |
| `pos_slo_objective_ratio`, `pos_slo_current_ratio`, `pos_slo_budget_remaining_ratio`, `pos_slo_burn_rate_{short,long}`, `pos_slo_alert{status}` | The rolled-up objectives, per `sli` and `window`. |
| `pos_security_ip_verdicts{level}`, `pos_security_anomaly_alerts{status}`, `pos_security_blocked_responses_total`, `pos_security_escalations_total`, `pos_security_tracked_ips` | The enforcement tier: who is throttled or blocked, how many alerts are open, how much the detectors have moved. |
| `pos_uptime_seconds`, `pos_memory_rss_bytes`, `pos_memory_heap_used_bytes` | Process health. |

## Wiring it up

```bash
# 1. Scrape. METRICS_TOKEN must match the app's, or every target shows up as 401.
promtool check config prometheus.yml

# 2. Rules. The thresholds here mirror the application's own constants
#    (sloDefaults/burnThresholds/adaptiveConfig); change them in one place and
#    change the matching env var (ADAPTIVE_*, ALERT_*, SloTarget) in the other.
promtool check rules prometheus-rules.yml

# 3. Routing.
amtool check-config alertmanager.yml
```

Then confirm, from the SLO console and from `curl -H "Authorization: Bearer $METRICS_TOKEN"
https://<host>/api/metrics`, that `pos_slo_burn_rate_short` is present. If it is
absent, the `slo.rollup` scheduler job has never run — which also means the SLA
has no evidence behind it. Check that exactly one replica is running with
`SCHEDULER_ENABLED=true`.

## Runbook sketch

| Alert | First move |
|---|---|
| `SloBurnRateCritical` | Open the SLO console → which SLI, which window. Correlate with `OutsideInProbesNotArriving` (edge/DNS problem) vs `Http5xxBurst` (code/dependency). Declare an incident in the console so the period is on the record for credits. |
| `ErrorBudgetExhausted` | Stop risky deploys for the window. Review the proposed credits before the month closes; the ladder in the SLA is computed from this number, not from goodwill. |
| `PaymentFailureRateHigh` | Provider status, then credentials, then the payment-methods catalog. Do not restart things until you know whether the provider is refusing or the app is. |
| `ApiLatencyP95OverBudget` + `InflightSaturation` | Scale out. The limiter will shrink ceilings on its own as lag grows; that protects the platform and throttles users, so it is a symptom, not a fix. |
| `NetworkDefenseEscalating` / `ManyAddressesBlocked` | Check the network console for whether the blocked set is an attacker or one office behind a NAT (a shared egress looks identical to a flood). Confirm `scripts/sync-ip-blocklist.mjs` published to the edge, and that allow-listed ranges stayed out of the block set. |
| `ReplicaUnreachable` | Is it down, or is the scrape broken? `up == 0` with the app still serving traffic is a monitoring outage, and it will silently stop feeding the SLI ledger. |

Full operator context (retention, the ledger tables, credit calculation, incident
record) lives in [`../../DEPLOYMENT.md`](../../DEPLOYMENT.md) and the in-app
manual.
