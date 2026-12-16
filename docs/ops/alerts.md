# Alerts

These are documented alerts, not automated ones (hardening spec section 9, ADR 0016). Nothing evaluates them on a schedule yet. The hourly probe (`docs/ops/probe.md`) is the only automated symptom check. After an incident, or once a week while the service is new, run the queries below by hand. What to do when one fires is in `docs/ops/runbook.md`.

The thresholds come from the parent design. Adjust them after a week of real traffic following the first deploy. A future evaluator (hardening spec section 15) would treat this file as its specification.

| Id | Fires when | Window | Min samples |
|---|---|---|---|
| `hello_failure_rate` | failed hellos over 2 percent | 10 min | 20 |
| `control_lead_p95` | p95 `control` lead over 400 ms | 15 min | 30 |
| `http_5xx_rate` | 5xx responses over 1 percent | 10 min | 50 |
| `abnormal_close_spike` | close codes other than 1000, 1001, 4403, 4404 and 4423 over 3 times the previous 24 hour rate | 10 min | 30 |
| `sync_quality` | more than 25 percent of `web` client time spent outside `in_sync` | 15 min | 50 |
| `join_to_in_sync_p95` | p95 time from joining to first in sync over 2,000 ms | 30 min | 20 |
| `probe_failed` | the hourly probe opens an issue labelled `probe` | each run | n/a |

Below the minimum sample count the alert does not apply: too few events to mean anything.

## Running a query

Send each query to the Analytics Engine SQL API with an API token that has Account Analytics read (owner checklist, Cloudflare):

```sh
curl -s "https://api.cloudflare.com/client/v4/accounts/$CF_ACCOUNT_ID/analytics_engine/sql" \
  -H "Authorization: Bearer $CF_ANALYTICS_TOKEN" --data-binary @query.sql
```

The schema is in `docs/ops/metrics.md`. Every count and quantile is weighted by `_sample_interval`, because Analytics Engine samples under load.

**Unchecked:** these queries were written against the documented schema, before any data existed. Run each once against the first real data. Then fix any that fails, and remove this note.

## Queries

`hello_failure_rate`:

```sql
SELECT sumIf(_sample_interval, startsWith(blob2, 'fail:')) / sum(_sample_interval) AS fail_share,
       sum(_sample_interval) AS hellos
FROM watchroom_metrics
WHERE blob1 = 'hello' AND timestamp > NOW() - INTERVAL '10' MINUTE
```

Fires when `fail_share > 0.02` and `hellos >= 20`. To see the reasons, group by `blob2`.

`control_lead_p95`:

```sql
SELECT quantileExactWeighted(0.95)(double1, _sample_interval) AS p95_lead_ms,
       sum(_sample_interval) AS controls
FROM watchroom_metrics
WHERE blob1 = 'control' AND timestamp > NOW() - INTERVAL '15' MINUTE
```

Fires when `p95_lead_ms > 400` and `controls >= 30`.

`http_5xx_rate`:

```sql
SELECT sumIf(_sample_interval, blob3 = '5xx') / sum(_sample_interval) AS error_share,
       sum(_sample_interval) AS requests
FROM watchroom_metrics
WHERE blob1 = 'http' AND timestamp > NOW() - INTERVAL '10' MINUTE
```

Fires when `error_share > 0.01` and `requests >= 50`. To find the failing route, group by `blob2`.

`abnormal_close_spike`. Run it twice: once with a window of the last 10 minutes, and once with the window between 24 hours ago and 10 minutes ago.

```sql
SELECT sum(_sample_interval) AS abnormal_closes
FROM watchroom_metrics
WHERE blob1 = 'ws_close'
  AND blob2 NOT IN ('1000', '1001', '4403', '4404', '4423')
  AND timestamp > NOW() - INTERVAL '10' MINUTE
```

Fires when the last 10 minutes hold at least 30 closes and more than `3 * previous / 143` (the 24 hour window minus 10 minutes is 143 slots of 10 minutes). To see which codes, group by `blob2`.

`sync_quality`:

```sql
SELECT sumIf(double1 * _sample_interval, blob2 != 'in_sync') / sum(double1 * _sample_interval)
         AS outside_share,
       sum(_sample_interval) AS intervals
FROM watchroom_metrics
WHERE blob1 = 'sync_interval' AND blob3 = 'web' AND timestamp > NOW() - INTERVAL '15' MINUTE
```

Fires when `outside_share > 0.25` and `intervals >= 50`.

`join_to_in_sync_p95`:

```sql
SELECT quantileExactWeighted(0.95)(double1, _sample_interval) AS p95_ms,
       sum(_sample_interval) AS joins
FROM watchroom_metrics
WHERE blob1 = 'join_to_in_sync' AND timestamp > NOW() - INTERVAL '30' MINUTE
```

Fires when `p95_ms > 2000` and `joins >= 20`. To compare web and extension clients, group by `blob2`.

## Quotas (dashboard settings, not queries)

* Cloudflare: a notification at 70 percent of the daily Workers request quota.
* LiveKit: a usage alert at 80 percent of the monthly minutes.

Both are owner actions in `docs/ops/owner_checklist.md`.
