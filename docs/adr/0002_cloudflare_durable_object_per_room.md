# ADR 0002: Cloudflare Workers with one Durable Object per room

Status: Proposed (2026-12-09). Stack approved by the user; this records the reasoning and constraints.

## Context

A room is a small, short lived, strongly consistent state machine: playback state, members, settings, a few recent chat messages. Every control action must be serialized (last writer wins) and fanned out to all members within tens of milliseconds. Rooms never need to share state with each other. Load is spiky and mostly idle (people watch for two hours, then nothing). Budget is near zero while private.

## Decision

* One Cloudflare Worker routes `/v1/*` and `/health/*`. Each room is one Durable Object (SQLite backed storage class) addressed by `idFromName(roomId)`.
* The DO owns the authoritative playback state and is the only writer of it. All clients are followers.
* WebSockets use the Hibernation API (`ctx.acceptWebSocket`, `webSocketMessage`, `serializeAttachment`) so idle rooms cost nothing for duration and DO memory can be evicted.
* Anything the DO needs after hibernation lives in storage or in the per socket attachment (max 2 KB). In memory fields (rate limit buckets, caches) are treated as disposable.
* One alarm per DO is multiplexed: the DO stores several "due at" timestamps (idle expiry, host grace, buffering grace, auto resume timeout) and arms the alarm for the earliest.
* The same Worker serves the web app through Workers static assets, so the app and API share one origin.

## Alternatives considered

* **Node server (Fastify and ws) on a VM or Fly.io, Redis for fan out.** Rejected: needs sharding and sticky routing by room, an always on cost, and manual scaling. Lower tail latency control but no better median.
* **Managed pub/sub (Ably, Pusher).** Rejected: no authoritative state machine; we would still need a server to serialize commands, and per message pricing is worse at our fan out.
* **Peer to peer (WebRTC data channels, host as hub).** Rejected: NAT traversal failures, host dependence, and no authority when the host leaves.
* **Hosting in a single region with a plain DB.** Rejected for the same reason as the Node server and because it gives no edge proximity.

## Consequences

* Horizontal scaling is free: rooms are independent DOs. The practical limit per room (about 16 members) is far below DO capacity.
* A DO lives in one location (near its first request). Viewers far from it see higher RTT; this affects the scheduling lead, not correctness (ADR 0003). `locationHint` can be set from the creator's region.
* `Date.now()` in Workers advances only across I/O. This is fine for millisecond stamps on message receipt, but the code must never busy wait on time.
* Billing counts incoming WebSocket messages at a reduced ratio and duration only while active. Pings every 10 seconds per member keep a room warm but cheap. Numbers must be re checked against the live pricing page before launch.
* Platform lock in: protocol and sync logic stay in portable TypeScript packages, and the DO class is a thin adapter, so a Node host remains possible.
* DO class renames or deletions need wrangler `migrations`; storage records carry a `schemaVersion` and migrate lazily on wake.
