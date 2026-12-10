# Metrics

The room Worker writes one Workers Analytics Engine data point per event to the dataset `watchroom_metrics` (binding `METRICS`, see `workers/room/wrangler.jsonc`). The code is `workers/room/src/metrics.ts`; the design is hardening spec section 6.3 and ADR 0014.

## Guarantees

* Emission never throws. Without the binding it does nothing; a failed write is logged once per isolate as `metrics.write`, without the error message.
* No point carries a name, token, URL or room id. Rooms are identified only by `roomHash` (a keyed HMAC of the Durable Object id, ADR 0014). HTTP points use route templates, never raw paths.
* A message or close writes at most three points. The alarm's hello timeout sweep writes one per pending socket, so it is bounded by the pending connection cap of hardening 17j2. Writes past the platform limit of 250 per invocation are dropped and caught, never thrown.
* Client chosen values are bounded: close codes outside the known set become `other`, and drift is clamped to one hour.
* Tests: `METRICS_ECHO=1` prints each point as a `{"metric":...}` log line. It is honoured only when `ENVIRONMENT=local`. Journey J9 (`tests/api/metrics.spec.ts`) checks a scripted session against this schema.

## Schema

| Column | Content |
|---|---|
| `index1` | `roomHash` (sampling key, so a busy room cannot starve others) or `none` for HTTP events |
| `blob1` | event name |
| `blob2` | primary dimension (see table) |
| `blob3` | secondary dimension |
| `double1` | primary value |
| `double2` | secondary value |

| Event (`blob1`) | `blob2` | `blob3` | `double1` | `double2` |
|---|---|---|---|---|
| `http` | route template (`/v1/rooms`, `/v1/rooms/:id`, `ws`, `health`, `/v1/other`) | status class (`2xx` to `5xx`) | latency ms | 0 |
| `ws_close` | close code | client kind (`web`, `ext`, `none`) | socket lifetime ms | 0 |
| `hello` | `ok` or `fail:<reason>` | client kind | ms from open to hello handled | online members after |
| `control` | action | none | lead ms (`control_to_effective_ms`) | online members |
| `wait` | `auto`, `user`, `timeout` | none | wait duration ms | members waited for |
| `rate_limited` | message type | none | 1 | 0 |
| `room` | `created`, `expired`, `unclaimed` | none | room age ms | 0 |
| `sync_interval` | sync class | client kind | ms spent in that class | absolute drift at end |
| `join_to_in_sync` | client kind | none | ms from hello to first `ready` plus `in_sync` status | 0 |
| `room_info_miss` | route (`info` or `ws`) | none | 1 | 0 |
| `peer_silent_close` | none | none | silence ms at close | 0 |
| `pending_evicted` | scope (`source` or `room`) | none | 1 | 0 |
| `member_too_many` | none | none | 1 | 0 |

All `blob2` and `blob3` values come from enums or validated protocol fields. Queries must weight by `_sample_interval`. Retention is three months.

`peer_silent_close`, `pending_evicted` and `member_too_many` are emitted by hardening items 17j1 and 17j2.

## Querying

Use the SQL API (`https://api.cloudflare.com/client/v4/accounts/<account>/analytics_engine/sql`) with an API token that has Account Analytics read. Always weight by `_sample_interval`, for example p95 lead per action over the last hour:

```sql
SELECT blob2 AS action,
       quantileExactWeighted(0.95)(double1, _sample_interval) AS p95_lead_ms,
       sum(_sample_interval) AS controls
FROM watchroom_metrics
WHERE blob1 = 'control' AND timestamp > NOW() - INTERVAL '1' HOUR
GROUP BY action
```
