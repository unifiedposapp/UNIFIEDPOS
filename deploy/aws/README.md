# AWS ECS Fargate — multi-region reference

These files are a **starting reference**, not a turnkey stack. They deploy the same
portable image built from the repo-root [`Dockerfile`](../../Dockerfile) onto ECS
Fargate behind an Application Load Balancer, one stack per region.

| File | Purpose |
|---|---|
| `ecs-task-definition.json` | **Web** task (API + SPA). `SCHEDULER_ENABLED=false`, `SKIP_MIGRATIONS=true`. Scale freely. |
| `ecs-task-definition-scheduler.json` | **Scheduler** task. `SCHEDULER_ENABLED=true`. Run **exactly one** per region so background jobs never fire twice. Not behind the ALB. |
| `ecs-service.json` | Web service: Fargate, 2 tasks, ALB target group, deployment circuit-breaker + auto-rollback. |
| `cloudfront-distribution.json` | Global edge: TLS, WAF association, HTTP/2+3, no caching of the SPA shell or `/api`, one-year caching for content-hashed `/assets`. |
| `waf-web-acl.json` | Layer-7 policy: operator allow-list → platform blocklist → exploit signatures + AWS managed groups → per-IP flood cap. |
| `waf-ip-set-ipv4.json` · `waf-ip-set-ipv6.json` | The two address families of the edge blocklist. Overwritten by [`../../scripts/sync-ip-blocklist.mjs`](../../scripts/sync-ip-blocklist.mjs) from the app's IP verdicts. |
| `waf-ip-set-allow-ipv4.json` | Addresses that must never be throttled or blocked (scraper, probes, escape hatch). Keep identical to `IP_ALLOWLIST_CIDRS`. |
| `scaling-policy.json` | Target tracking on **CPU** (55%). The default: for Node, CPU pressure is what shows up as event-loop lag, and lag is what the adaptive limiter reacts to. |
| `scaling-policy-alb.json` | Target tracking on **ALB requests per target**. Alternative when traffic volume, not CPU, is the observed bottleneck. |

Placeholders to replace before use (the CD workflow does this automatically):
`<AWS_ACCOUNT_ID>`, `<AWS_REGION>`, `<PRIVATE_SUBNET_*>`, `<APP_SECURITY_GROUP>`,
and the target-group `<SUFFIX>`. The edge files add `<WAF_IP_SET_*_ARN>`,
`<WAF_WEB_ACL_ARN>`, `<ACM_CERT_ARN_US_EAST_1>`, `<PUBLIC_HOSTNAME>` and
`<ALB_DNS_NAME>`.

## Topology (per region)

```
Route 53 (latency/geolocation) ─▶ CloudFront + WAF ─▶ ALB (HTTPS, TLS at the edge)
                                                        │
                                          ┌─────────────▼─────────────┐
                                          │ ECS service: web ×2 (Fargate) │  SCHEDULER_ENABLED=false
                                          └─────────────┬─────────────┘
                                          ECS service: scheduler ×1        SCHEDULER_ENABLED=true
                                                        │ Prisma
                                          ┌─────────────▼─────────────┐
                                          │ RDS/Aurora PostgreSQL 16   │ + RDS Proxy (pooler)
                                          │ Multi-AZ, private subnets  │
                                          └────────────────────────────┘
```

Run **one of these stacks per region** (e.g. `us-east-1`, `eu-central-1`,
`ap-northeast-1`), each with its **own database** and its own
`CORS_ORIGIN`/`APP_BASE_URL`. Route tenants to their home region at Route 53 for
data residency. Do not share a single primary DB across regions.

## One-time setup (per region)

1. **ECR repo:** `aws ecr create-repository --repository-name unified-pos --region <AWS_REGION>`
2. **Secrets Manager** — create each secret referenced in the task definitions
   (`unified-pos/prod-DatabaseUrl`, `-JwtSecret`, `-EncryptionKey`, `-CorsOrigin`,
   `-AppBaseUrl`, `-ResendApiKey`, `-MetricsToken`, `-StripeSecretKey`,
   `-StripeWebhookSecret`). Generate secrets:
   ```bash
   node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"   # JWT_SECRET
   node -e "console.log(require('crypto').randomBytes(32).toString('base64'))" # ENCRYPTION_KEY
   ```
   **Back up `ENCRYPTION_KEY` in your DR vault** — losing it makes encrypted
   credential rows permanently unreadable.
3. **IAM roles:**
   - `unified-pos-ecs-execution` — trust `ecs-tasks.amazonaws.com`; attach
     `AmazonECSTaskExecutionRolePolicy` + a policy granting `secretsmanager:GetSecretValue`
     on the `unified-pos/prod-*` secrets and `logs:*` on the CloudWatch group.
   - `unified-pos-ecs-task` — trust `ecs-tasks.amazonaws.com`; grant only what the
     app calls at runtime (e.g. S3 media bucket if enabled).
4. **CloudWatch log group:** `aws logs create-log-group --log-group-name /ecs/unified-pos`
5. **RDS PostgreSQL 16** in private subnets, Multi-AZ, with **RDS Proxy**; put
   `DATABASE_URL` (pointing at the proxy endpoint) in Secrets Manager.
6. **ALB + target group** `unified-pos-web` (HTTP:3001, health check `/api/health`),
   TLS terminated at the ALB or CloudFront; WAF in front.

## Migrations

The task definitions set `SKIP_MIGRATIONS=true`, so migrations do **not** run on
every boot. Apply them from a **one-off task** at deploy time (the CD workflow does
this before updating the services):

```bash
aws ecs run-task --cluster unified-pos --region <AWS_REGION> \
  --task-definition unified-pos-web \
  --launch-type FARGATE \
  --network-configuration "awsvpcConfiguration={subnets=[<PRIVATE_SUBNET_1>],securityGroups=[<APP_SECURITY_GROUP>],assignPublicIp=DISABLED}" \
  --overrides '{
    "containerOverrides": [{
      "name": "unified-pos",
      "command": ["node","node_modules/prisma/build/index.js","migrate","deploy","--schema=packages/server/prisma/schema.prisma"],
      "environment": [{"name":"SCHEDULER_ENABLED","value":"false"}]
    }]
  }'
```

Wait for it to reach `STOPPED` with exit code 0 before rolling the services.

## Register / update the services

```bash
# register the (substituted) task definitions
aws ecs register-task-definition --region <AWS_REGION> --cli-input-json file://ecs-task-definition.json
aws ecs register-task-definition --region <AWS_REGION> --cli-input-json file://ecs-task-definition-scheduler.json

# create services (first time)
aws ecs create-service --region <AWS_REGION> --cli-input-json file://ecs-service.json
aws ecs create-service --region <AWS_REGION> --cluster unified-pos \
  --service-name unified-pos-scheduler --task-definition unified-pos-scheduler \
  --desired-count 1 --launch-type FARGATE \
  --network-configuration "awsvpcConfiguration={subnets=[<PRIVATE_SUBNET_1>,<PRIVATE_SUBNET_2>],securityGroups=[<APP_SECURITY_GROUP>],assignPublicIp=DISABLED}"

# roll a new image (deploy): force-new-deployment after pushing :latest (or a pinned tag)
aws ecs update-service --region <AWS_REGION> --cluster unified-pos --service unified-pos-web --force-new-deployment
```

## Edge: CloudFront + WAF + auto-scaling (global, one-time)

A WAF association for CloudFront **must** be created in `us-east-1` with
`--scope CLOUDFRONT`, and the ACM certificate for the distribution must live in
`us-east-1` too. The regional per-stack part stays in `<AWS_REGION>`; only the
edge is global.

```bash
# 0. Confirm the managed rule groups (and their exact names) for your scope.
#    If AWS has renamed one, `create-web-acl` fails with a clear message.
aws wafv2 list-available-managed-rule-groups --scope CLOUDFRONT --region us-east-1 \
  --name-prefix AWSManagedRules

# 1. The three IP sets. Keep the names: sync-ip-blocklist.mjs updates them by
#    name (defaults: unified-pos-blocked-ipv4 / -ipv6 / unified-pos-allowed-ipv4).
#    Each returns an Id and an Arn; the Arn fills the <WAF_IP_SET_*_ARN> slots in
#    waf-web-acl.json. IPv4 and IPv6 cannot share a set - one family per IP set.
aws wafv2 create-ip-set --scope CLOUDFRONT --region us-east-1 --cli-input-json file://waf-ip-set-ipv4.json
aws wafv2 create-ip-set --scope CLOUDFRONT --region us-east-1 --cli-input-json file://waf-ip-set-ipv6.json
aws wafv2 create-ip-set --scope CLOUDFRONT --region us-east-1 --cli-input-json file://waf-ip-set-allow-ipv4.json

# 2. The ACL (its DefaultAction is Allow: rules only refuse what they match).
aws wafv2 create-web-acl --scope CLOUDFRONT --region us-east-1 --cli-input-json file://waf-web-acl.json
# -> put the returned Arn in cloudfront-distribution.json (WebACLId)

# 3. The distribution.
aws cloudfront create-distribution --distribution-config file://cloudfront-distribution.json

# 4. Close the bypass. If the ALB accepts traffic from anywhere, the whole edge
#    policy above is decorative - anyone who finds the ALB DNS name goes straight
#    around the WAF. Scope the ALB security group to the CloudFront managed
#    prefix list only:
aws ec2 describe-managed-prefix-lists --region <AWS_REGION> \
  --query "PrefixLists[?contains(PrefixListName,'cloudfront-origin-facing')].PrefixListId" --output text
aws ec2 revoke-security-group-ingress --group-id <APP_SECURITY_GROUP> --protocol tcp --port 3001 --cidr 0.0.0.0/0
aws ec2 authorize-security-group-ingress --group-id <APP_SECURITY_GROUP> --protocol tcp --port 3001 \
  --prefix-list-id <pl-xxxxxxxx>
```

### Keeping the edge blocklist in sync

The application owns the decision; this repo owns the delivery. Run it by hand
during an incident, and on a timer otherwise:

```bash
node scripts/sync-ip-blocklist.mjs --target=waf --dry-run   # see the diff first
node scripts/sync-ip-blocklist.mjs --target=waf             # publish
node scripts/sync-ip-blocklist.mjs --target=file --out deploy/edge/blocklist.txt   # non-AWS edge
```

It reads `ip_verdicts` (BLOCKED, manual or still inside its auto-block window),
unions the operator-pinned `IP_BLOCKLIST_CIDRS`, and **subtracts**
`IP_ALLOWLIST_CIDRS` so a pinned block can never lock out the scraper or a
monitoring probe. Private/loopback addresses are skipped: blocking those is a
self-inflicted outage that no metric explains. AWS WAF holds 100 addresses per
set per family, oldest verdicts beyond the cap are left to the in-process
limiter and the script says so.

Scheduling options: a host cron/Task Scheduler entry every 5 minutes, or an
EventBridge rule that runs a one-off task of this image with
`--command ["node","scripts/sync-ip-blocklist.mjs","--target=waf"]`. The task
role then needs `wafv2:GetIPSet`, `ListIPSets`, `UpdateIPSet` (and `CreateIPSet`
the first time) on those three sets. **Non-zero exit is the alert** - if the sync
stops running, the edge silently keeps an old list while the app keeps blocking
locally, so page on it.

### Auto-scaling

```bash
# Register the web service as a scalable target (2..12 tasks).
aws application-autoscaling register-scalable-target --service-namespace ecs \
  --scalable-dimension ecs:service:DesiredCount \
  --resource-id service/unified-pos/unified-pos-web \
  --min-capacity 2 --max-capacity 12 --region <AWS_REGION>

# Attach one target-tracking policy (CPU by default; the ALB-request variant uses
# the same command with file://scaling-policy-alb.json and its ResourceLabel).
aws application-autoscaling put-scaling-policy --service-namespace ecs \
  --scalable-dimension ecs:service:DesiredCount \
  --resource-id service/unified-pos/unified-pos-web \
  --policy-type TargetTrackingScaling \
  --target-tracking-scaling-policy-configuration file://scaling-policy.json \
  --region <AWS_REGION>
```

55% CPU leaves headroom deliberately: the app starts shrinking rate-limit
ceilings when event-loop lag passes `ADAPTIVE_ELAPSED_BUDGET_MS` (120 ms), and a
replica that is already at lag-limit cannot be saved by a policy that only fires
later. The scheduler task is **never** scaled - it must stay at exactly 1.

### DDoS response: which layer does what

| Layer | Owner | What it absorbs |
|---|---|---|
| L3/L4 volume (SYN/UDP floods, amplification) | **AWS Shield Standard** (automatic on CloudFront/Route 53/ALB, nothing to deploy) | Volumetric junk at the AWS edge before it reaches the stack. Shield Advanced (paid, not assumed here) adds cost protection and DRT. |
| L7 request flood | `cloudfront-distribution.json` + `waf-web-acl.json` | `api-flood-cap` blocks an IP above 2000 requests/minute against `/api`; managed groups drop exploit signatures; the blocklist sets refuse known hostiles outright. |
| Per-address abuse | the application (`ipGuard` + `apiRateLimiter`) | Credential stuffing, scan probing, payment abuse and org-hopping - patterns a WAF cannot see because they look like ordinary traffic. |
| Fairness under load | `adaptiveRate` + `dynamicMax` | Lowers each address's ceiling as in-flight/CPU/429 pressure rises, so one noisy client cannot starve the rest. Invisible to AWS. |
| Capacity | `scaling-policy.json` | Rides out a traffic surge that is not malicious. |

WAF rate rules aggregate **per client IP**, so an office behind one NAT egress
looks exactly like a flood. That is why the allow-list IP set exists and why the
sync script subtracts `IP_ALLOWLIST_CIDRS` before publishing.

When a real flood starts:

1. Read the shape at the edge (CloudFront/WAF metrics per rule) before touching
   the origin; `scanner-exploit-paths` versus `api-flood-cap` versus
   `platform-blocklist-*` are three different problems.
2. Refuse the source ranges now: ban them from the network console (manual
   verdicts outrank every automated score and never expire on their own), or pin
   the range in `IP_BLOCKLIST_CIDRS` and roll the tasks - that path refuses
   traffic even if it reaches the ALB directly. Then run the sync script.
3. If the traffic looks legitimate but concentrated, do **not** tighten the WAF.
   Scale out and let the adaptive ceilings do their job; a blunt IP cap during a
   surge also throttles the merchants trying to keep trading.
4. Open an incident in the SLO console so the affected minutes are on the record
   for the SLA, and check afterwards whether the burn-rate alerts fired.
5. Review false positives once it is quiet: any real customer address that ended
   up blocked belongs in `IP_ALLOWLIST_CIDRS` **and** the allow IP set.

## Notes

- **Graceful shutdown:** the app drains on `SIGTERM`; `stopTimeout: 15` (task) and
  the ALB deregistration delay should both be ≥ 10s.
- **`TRUST_PROXY=1`** is set so `req.ip`/rate-limiting see the real client behind
  the ALB.
- **`STRICT_PROD_CONFIG=true`** makes the container refuse to boot if the
  production configuration review fails (missing email provider, placeholder
  secret, CORS wildcard) — surfacing misconfig in CloudWatch instead of degrading.
- **Stripe webhooks:** point Stripe at the ALB `/api/webhooks/stripe` and ensure no
  proxy buffers/rewrites the request body (the raw body is required for HMAC
  signature verification).
- **Metrics:** scrape `/api/metrics` on **every** web task (counters are
  per-replica) with the `METRICS_TOKEN` bearer; aggregate in Prometheus.
