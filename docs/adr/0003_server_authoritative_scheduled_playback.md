# ADR 0003: Server authoritative, scheduled playback with a client drift controller

Status: Proposed (2026-12-09)

## Context

The incumbent (TwoSeven) is perceived as glitchy: drift, stalls, conflicting commands. Our promise is millisecond responsiveness. Network latency between viewers is tens to hundreds of milliseconds and differs per viewer, so "apply the command when it arrives" desynchronizes everyone by their latency difference. We need a design whose steady state error does not depend on network latency.

## Decision

1. **Authoritative state in the room DO:** `{mediaId, playing, position, rate, serverTimeAtPosition, revision}`. Every client computes `expected(tServer) = position + max(0, tServer - serverTimeAtPosition) * rate` while playing, else `position`.
2. **Shared timeline via clock offset.** Each client estimates `offset = serverTime - clientTime` with NTP style ping/pong over the room socket (burst of 8 at join, keep the lowest RTT samples, median offset, then one sample every 10 s with outlier rejection and slewing).
3. **Scheduled commands.** A control action is applied at the DO, which sets `serverTimeAtPosition = effectiveAt` where `effectiveAt = serverNow + lead`, `lead = clamp(max(120 ms, p95 one way delay of members + 40 ms), 120 ms, 500 ms)`. All clients, including the sender, execute at `effectiveAt` in their local clock. Late clients jump to the correct expected position.
4. **Revisions and last writer wins.** Each accepted command increments `revision`. Clients ignore any state with `revision <=` their current one. Redundant commands (pause while paused) are acknowledged without a revision bump so double clicks do not cause churn.
5. **Drift controller per client** (every 333 ms): ignore under 40 ms (leaving rate 1 makes an HTML5 player lose 30 to 50 ms at once, issue #2, so correcting smaller drift makes it worse first; a 20 ms threshold was tried and failed the sync gate's smoothness check under CPU load); between 40 ms and the hard seek threshold adjust `playbackRate` within 0.95 to 1.05 proportionally, with hysteresis (enter at 40 ms, exit at 15 ms); above the hard seek threshold (default 1.5 s, per adapter) seek. If the adapter lacks rate control, only seek, with a larger tolerance declared by the adapter.
6. **Intent detection by state diffing.** Local player events are compared with the expected state. Events that match are ignored; events that differ become control commands (or are reverted if the user lacks permission). This avoids echo loops without brittle suppression timers.

## Alternatives considered

* **Host authoritative relay** (host's position is truth, everyone follows). Simpler, but ties the room to one browser's clock and uptime, makes host transfer hard, and still has the "apply on arrival" latency skew.
* **Apply on arrival with periodic position beacons.** What many extensions do. Drift correction is slow and visible; rejected.
* **Optimistic local apply for the sender, scheduled for others.** Gives the sender instant feedback but desynchronizes the sender by `lead`. Rejected; the sender gets immediate visual acknowledgment and playback changes 120 ms later.
* **CRDT or vector clock state.** Overkill for one writer (the DO).

## Consequences

* Steady state error is bounded by clock offset error (typically under 10 ms with min RTT filtering), player timing jitter and `currentTime` granularity, not by one way latency, plus the 40 ms dead band of the drift controller: in the worst case two viewers rest on opposite sides of it, up to 80 ms apart, until rate jumps are compensated (issue #2). Measured p95 is far lower (median 5.5 ms over 30 gate runs). This makes the 50 ms p95 target plausible for HTML5 and YouTube on the same continent. Targets for DRM sites are lower confidence and are measured, not promised.
* Control actions feel about 120 ms later than a local click. Acceptable and common for synchronized playback; the UI acknowledges at once.
* Seeks and rate changes are not always possible on every site; adapters declare capabilities and the controller degrades to seek only.
* `sync-core` must be deterministic and fully unit tested, including multi client simulations with simulated latency, jitter and clock skew.
