# ADR 0006: LiveKit for voice, webcam and tab broadcast

Status: Proposed (2026-12-09)

## Context

Voice and webcam are v1 features, and tab broadcast needs a one to many media path from the host's browser. Doing mesh WebRTC does not scale past about four participants and makes the host upload N copies of a screen share. We need an SFU, ideally open source so self hosting stays possible.

## Decision

* Use LiveKit (Apache 2.0). Start on LiveKit Cloud's free plan; self host `livekit-server` (plus TURN) on a small VPS when limits are reached or cost matters.
* The room Worker mints LiveKit access tokens (JWT) on request over the authenticated room socket. Token properties: identity equals memberId, room name equals a hash derived from roomId (never the raw invite id), TTL 10 minutes (enough to connect; reconnects mint a new one), grants limited to join, publish and subscribe in that one room; hosts and members publish microphone and camera, only the host (or a member the host promotes later) may publish screen share. The API key and secret exist only as Worker secrets.
* The Worker code depends on a small internal `MediaProvider` interface (`mintToken(room, member, grants)`), with LiveKit as the only implementation. Token signing uses `livekit-server-sdk` if it bundles and runs under `wrangler dev` and workerd (to be proven in a spike in PR 10), otherwise `jose` directly (HS256 with the LiveKit claim layout).
* Media plane state (who is speaking, track mute) is read from LiveKit client events; the room DO only stores that a member has voice enabled for presence display, reported by the client.

## Alternatives considered

* **Mesh WebRTC with our own signaling.** Free but collapses beyond 4 participants and for screen share; we would own TURN and NAT problems.
* **Cloudflare Calls (RealtimeKit/SFU).** Fits the platform, but a lower level API and lock in; LiveKit's client SDKs, ecosystem and self hosting option win.
* **Daily, Twilio, Agora.** Closed source, per minute pricing, no self hosting path.
* **mediasoup or Janus self hosted from day one.** Operationally heavy for a private first product.

## Consequences

* Free tier limits matter: reported as roughly 5,000 WebRTC minutes per month and 100 concurrent participants (to be confirmed on the live pricing page). At 8 friends and a 2 hour movie, 5,000 minutes is only about five or six evenings, so the budget question is real (open question). Mitigations: audio only by default with camera opt in; self host path documented; usage alert at 80 percent.
* The LiveKit server URL is configuration, so moving from Cloud to self hosted is a deploy time change.
* Tab broadcast video is subject to the host's upload bandwidth (one 1080p30 stream, about 3 to 5 Mbps) and the SFU does the fan out.
* Tab audio capture works on Chromium desktop only; the host of a tab broadcast needs Chrome or Edge on desktop. Guests may use any modern browser, including mobile.
