# Drift settle redesign (issues #37, #41, #46)

Status: **rejected after simulation (2026-12-18).** The owner approved it on condition that the simulator confirm the settle times first; it did not. Kept as a record of what was tried. Decision record: `docs/adr/0019_drift_changes_are_measured_at_30_fps.md`.

## Result of the simulation gate

Measured with `packages/sync-core/test/drift-sim.ts` (`DRIFT_MATRIX=1`, see `drift-matrix.test.ts`), stepped player model at 30 fps, starts of +/-30 to 60 ms, 960 cases:

| Controller | Over 5 s | Restarted after settling | Final drift p95 |
|---|---|---|---|
| 15 ms band (2e46e89, kept) | 80 | 256 | 19 ms |
| Zero crossing (#40) | 160 | 384 | 22 ms |
| This design, all rules | 320 | 704 | 28 ms |
| This design, hold only | 128 | 320 | 27 ms |

Times count from the moment the drift appears, so they are longer than a test's wait; the ranking matches CI (#40 worse than the band), the absolute rates do not. Two findings:

1. Rule 6 (learn the start loss only from a quiet baseline) leaves the learned loss at 0 instead of 25 ms, because frame steps rarely leave three quiet samples in a row.
2. The final drift stays about one frame in every version. A reading cannot resolve drift below one frame step, so no controller alone can make a corrected viewer rest closer to zero than the band already does. Issue #37 was closed as a known limit.

The text below is the original proposal, unchanged.

## Problem

`DriftController` (`packages/sync-core/src/drift.ts`) ticks every 333 ms. Pre-#40 it stops a correction when the 3-sample median is inside 15 ms, so a viewer rests up to 15 ms off, at the band edge (#37). #40 stopped at the zero crossing instead, but a reading that jumps past zero lands above the 15 ms start threshold and a new correction starts at once. At 30 fps that gave 7 to 10 starts and up to 26 s to settle (#46). The same level jumps pollute `measureStart`, the learned Chromium rate start loss (about 25 ms), and cause hunting at low frame rates (#41).

## What the position reading really is

`Html5Adapter.getPosition()` already does not floor to the last frame. It returns `mediaTime + (now - expectedDisplayTime) * playbackRate`, re-anchored on every `requestVideoFrameCallback`. The debugger's real Chromium logs (a local capture during #40, not committed) show the consequence. Within one anchor the reading is continuous (12.0 to 12.8 ms over many ticks). Between anchors it takes a level step of about one vsync: raw went -4.8 to +12.3 while the player moved only 1.7 ms per tick. So the error is a hidden, piecewise constant offset that steps by about 17 ms (vsync, 6.9 to 33 ms depending on display and fps), not smooth noise. The earlier simulations that floor the true drift to the frame grid are the pessimistic bound: they step by a whole frame (41.7 ms at 24 fps).

Consequence: below the step size the true drift is unobservable. No stop rule can make every corrected viewer land at true zero. The achievable goals are: stop at the first observed crossing, never restart because of the step the crossing itself produced, and rest within one step of zero.

## Decision

Keep the #40 zero crossing stop, and add hysteresis re-centred on where the crossing left the viewer (controller only). Fix start loss learning against the same steps. No adapter change in this work; the adapter is an optional follow up (see Options).

### Exact behaviour

Per tick, `dt = now - previousNow`, `u = raw - (previousRaw + (previousRate - 1) * dt)` is the step the rate does not explain.

1. **Start** (unchanged): not correcting, `|median| >= threshold`. Threshold ahead is `max(15, loss / 2)`, behind `15 + loss`, both capped at 40. Rate is `1 - clamp(drift / 1000, +/-0.05)` with a floor of 0.005 away from 1. Hard seek at 1500 ms is unchanged.
2. **Stop at crossing** (unchanged from #40): `raw` has the sign opposite to the start direction, or `|raw| < 4` with `|median| < 4`, and the median is under 15 or already past zero with a full 3 sample window. Set rate 1.
3. **Hold** (new). On a crossing stop, record `holdCenter = median`, `holdSide = sign(median)` (or the side opposite the start direction if 0) and `holdUntil = now + 30 000`. Record it only if `|holdCenter| <= max(15, jump + 3)`, where `jump` is the largest `u` of at least 6 ms, in the direction of travel, over the last 3 ticks before the stop (cap 45). A large offset without a matching step is real drift, so no hold.
4. **Start while holding**: on `holdSide`, the threshold becomes `|holdCenter| + 15`, not capped at 40, so a 24 fps step of 42 ms is not chased. On the other side nothing changes. The hold ends at `holdUntil`, on `reset()`, on a hard seek, and when any correction starts. Worst case after expiry is one correction per 30 s, never a loop.
5. **Fallback** (unchanged): `now - correctingSince >= 6000` and `|median| < 15` stops without a hold. A drift farther off is corrected as before.
6. **Start loss learning** (`measureStart`): accept an observation only if the 3 pre-start raw samples span less than 6 ms (no step in the baseline), and the next tick agrees with the rate prediction within 4 ms (no step in the interval). Otherwise drop it. The estimate becomes the median of the last 5 accepted observations (cap 80, floor -10 as today), kept across `reset()` as today. Cost: the loss is known one tick later (333 ms).

### How "player ignores rate" is still detected

I do not dead reckon, so there is no estimate that a frozen reading can fool. A player that ignores `playbackRate` shows `u = -(rate - 1) * dt` every tick: constant raw, never a crossing, never a step in the direction of travel. Rule 5 stops it after 6 s inside the 15 ms band, exactly as the existing test "falls back to the 15 ms band when the drift will not cross zero" asserts, unchanged. A frame stalled reading (a frozen frame clock) looks the same and gets the same treatment: it is not confused with a real crossing because only observed raw crossings stop a correction. A stall in the direction of travel does produce a large `u`, but then `|center|` exceeds 45 or the median is past zero, so rule 3 records no hold and the controller corrects from the other side as today.

## Options considered

- **A. Debugger's proposal (dead reckoning plus 30 s hold).** Rejected. The dead reckoned estimate cannot tell a frame stalled reading from a player ignoring the rate (it broke the existing test), and it trusts a rate the player may not honour. Its 30 s hold is kept in a better form (rule 4, re-centred, with a guard).
- **B. Revert to the pre-#40 15 ms band.** Rejected: reintroduces #37 (rest at the band edge). It stays the rollback path.
- **C. Fix only the adapter (slew the anchor so steps become a slow ramp).** Rejected as the sole fix: the extension's site adapters (YouTube and others) have their own position quantisation and are not covered, and the offset between the frame grid and the clock is unobservable even then. It helps HTML5 a lot, though, so it is a measured follow up (Out of scope).
- **D. Wider stop band (8 ms), lower gain or a longer tick.** Rejected: a step of 17 to 42 ms exceeds any band that still meets the sync gates, and it only moves #37 around.
- **E. Adapter reports its frame period so the controller targets mid frame.** Rejected for now: a new `PlayerAdapter` surface that YouTube cannot fill; the observed step `u` carries the same information generically.

## Failure modes

| Case | Behaviour |
| --- | --- |
| Step on the crossing tick | Stops, hold re-centres, no restart for 30 s. |
| Step on the first tick after a start | Loss observation dropped; the previous estimate stays. |
| Firefox jitter 6 to 16 ms | Median of 3 absorbs most; `jump` may reach about 16, so the hold band widens to about 31. Bounded by the 40 cap logic for new starts. |
| Stall or clock step of 100 ms or more | `past` stop, no hold, correct from the other side, hard seek at 1500 ms. |
| Player ignores rate | Rule 5, 6 s fallback, unchanged. |
| Hold hides real drift on the overshoot side | At most `|center| + 15` for 30 s; the opposite side is untouched. |
| Settle slower than the budgets | Zero crossing costs about 2 s over the 15 ms stop. Settle target is checked in simulation first (below); if short, raise the final approach floor `minRateDeviation` from 0.005 to 0.01 (3.3 ms per tick). |

## Test plan

Unit (pure, `packages/sync-core/test`, a shared simulator replacing `sim`):

- Frame rates 24, 25, 30, 60; 16 frame phases; 10 seeds; starts of +/-20, 30, 45, 60, 90, 150 ms and a start already inside the band.
- Player models: (1) floored to the frame grid (pessimistic), (2) continuous with a 17 ms level step at random ticks (matches c1.json), (3) Firefox noise of 6 to 16 ms.
- Start loss 0 and 25 ms; stall of 30 and 300 ms; clock steps of +/-100 ms; skipped ticks (gap 666 ms).
- Assert: at most 1 start per correction and 0 starts after the first settle within 20 s; rate within 0.0005 of 1 for 1500 ms reached within 4500 ms for starts up to 60 ms and within 7000 ms for up to 150 ms; final true drift under 4.5 ms (model 2 without steps), under one step (model 2) and under one frame (model 1); learned loss within 5 ms of 25 for models 1 and 2; the existing ignore-rate test passes unchanged, plus a variant with level steps while ignoring the rate; hold expiry at 30 s; reset clears the hold.
- Regression: all current `core.test.ts` drift tests pass unchanged. Debugger scripts `settle.mjs`, `scan.mjs` seed the matrix.

E2E: run `tests/chaos/journeys.spec.ts` J1 and `tests/e2e/party.spec.ts:116` with `--repeat-each=20` (zero failures allowed); run the party sync gates and the cross browser Chromium plus Firefox p95 gates once each; run the 30 fps check in a real browser (the global-setup 30 fps media) logging the number of correction starts per settle, which must be 1 or less. Repeat once with a 24 fps clip if cheap to generate.

## Migration and rollout

Public types: `DriftConfig` gains `settleHoldMs` (30000), `holdJumpMinMs` (6), `holdMaxMs` (45), `lossWindow` (5), `lossBaselineMs` (6), `lossConfirmMs` (4). `DEFAULT_DRIFT` supplies them, so callers that pass a partial config are unaffected. `step()` signature, the wire protocol and the extension are unchanged. No data migration. Rollback is reverting the PR (back to the pre-#40 band behaviour).

## Out of scope

Adapter anchor slewing (follow up after a 60 s Chromium and Firefox capture of `currentTime`, frame clock and expected position); exposing a frame period on `PlayerAdapter`; changing the 333 ms tick, rate span or hard seek threshold; the server lead logic; YouTube adapter changes.
