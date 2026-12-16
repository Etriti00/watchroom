# ADR 0003: Server authoritative, scheduled playback with a client drift controller

Status: Proposed (2026-12-09)

## Context

The incumbent (TwoSeven) is perceived as glitchy: drift, stalls, conflicting commands. Our promise is millisecond responsiveness. Network latency between viewers is tens to hundreds of milliseconds and differs per viewer, so "apply the command when it arrives" desynchronizes everyone by their latency difference. We need a design whose steady state error does not depend on network latency.

## Decision

1. **Authoritative state in the room DO:** `{mediaId, playing, position, rate, serverTimeAtPosition, revision}`. Every client computes `expected(tServer) = position + max(0, tServer - serverTimeAtPosition) * rate` while playing, else `position`.
2. **Shared timeline via clock offset.** Each client estimates `offset = serverTime - clientTime` with NTP style ping/pong over the room socket (burst of 8 at join, keep the lowest RTT samples, median offset, then one sample every 10 s with outlier rejection and slewing).
3. **Scheduled commands.** A control action is applied at the DO, which sets `serverTimeAtPosition = effectiveAt` where `effectiveAt = serverNow + lead`, `lead = clamp(max(120 ms, p95 one way delay of members + 40 ms), 120 ms, 500 ms)`. All clients, including the sender, execute at `effectiveAt` in their local clock. Late clients jump to the correct expected position.
4. **Revisions and last writer wins.** Each accepted command increments `revision`. Clients ignore any state with `revision <=` their current one. Redundant commands (pause while paused) are acknowledged without a revision bump so double clicks do not cause churn.
5. **Drift controller per client** (every 333 ms): adjust `playbackRate` within 0.95 to 1.05 proportionally, with hysteresis, and above the hard seek threshold (default 1.5 s, per adapter) seek and return to rate 1. Leaving rate 1 makes a Chromium player fall about 25 ms behind, once (issue #2: measured 24 to 26 ms for any rate from 0.998 down or 1.01 up, with or without sound; rates within 0.001 of 1 count as 1, and changes between other rates or back to 1 cost nothing). The controller learns that loss per player from the tick after each start, shifts its samples and aims the first rate at the drift the loss leaves, and makes every start at least 0.5 percent away from 1 so the loss really happens. It starts only where that cannot end worse than waiting: ahead from max(15 ms, loss / 2), since the loss moves an ahead player toward sync; behind from 15 ms plus the loss (40 ms in Chromium), which ends better than waiting but is first worse by the loss; never above 40 ms. It stops when the drift crosses zero inside the 15 ms band: the raw sample says when it crossed, and the median must be inside the band too, so one outlier reading cannot end a correction that is still far off (review of #40). The crossing is judged on the raw sample: the median lags a tick, overshot by 3 ms in simulation, and with Firefox's noisier frame clock it settled more slowly and farther off (10 runs with a Chromium host: mean 14.1 ms behind, against 9.9 ms for the raw sample and 15.9 ms with the old 15 ms band), with the rate kept at least 0.5 percent until then so it does not creep toward zero without reaching it (issue #37); before, it stopped below 15 ms and a corrected viewer rested at the edge of that band. A 5 ms band was tried instead and noise kept the controller from ever settling. If the drift has not crossed after 6 s, the old 15 ms band ends the correction, so a player that ignores playbackRate and sits within the band is not corrected forever (one stuck farther off is still corrected, as before). If the adapter lacks rate control, only seek, with a larger tolerance declared by the adapter.
6. **Intent detection by state diffing.** Local player events are compared with the expected state. Events that match are ignored; events that differ become control commands (or are reverted if the user lacks permission). This avoids echo loops without brittle suppression timers.

## Alternatives considered

* **Host authoritative relay** (host's position is truth, everyone follows). Simpler, but ties the room to one browser's clock and uptime, makes host transfer hard, and still has the "apply on arrival" latency skew.
* **Apply on arrival with periodic position beacons.** What many extensions do. Drift correction is slow and visible; rejected.
* **Optimistic local apply for the sender, scheduled for others.** Gives the sender instant feedback but desynchronizes the sender by `lead`. Rejected; the sender gets immediate visual acknowledgment and playback changes 120 ms later.
* **CRDT or vector clock state.** Overkill for one writer (the DO).

## Consequences

* Steady state error is bounded by clock offset error (typically under 10 ms with min RTT filtering), player timing jitter and `currentTime` granularity, not by one way latency, plus the drift controller's dead band: 15 ms ahead and, in Chromium, 40 ms behind, so in the worst case two viewers rest up to 55 ms apart (80 ms before issue #2 was fixed). Measured p95 is far lower (median 5.5 ms over 30 gate runs). This makes the 50 ms p95 target plausible for HTML5 and YouTube on the same continent. Targets for DRM sites are lower confidence and are measured, not promised.
* Control actions feel about 120 ms later than a local click. Acceptable and common for synchronized playback; the UI acknowledges at once.
* Seeks and rate changes are not always possible on every site; adapters declare capabilities and the controller degrades to seek only.
* `sync-core` must be deterministic and fully unit tested, including multi client simulations with simulated latency, jitter and clock skew.
