# ADR 0019: Drift controller changes are measured at 30 fps before they ship; the 15 ms settle band stays

Status: Accepted (2026-12-18)

## Context

Issue #37 asked that a corrected viewer rest near zero instead of at the edge of the 15 ms settle band. #40 ended a correction at the zero crossing instead. It passed every unit test, which mostly modelled 60 fps players, and then failed CI in 2 of 5 runs (#46): the test media is 30 fps (`tests/global-setup.ts`), and `Html5Adapter` re-anchors its position on each painted frame, so a reading can be up to a frame (33 ms) off. The crossing was seen late, past the 15 ms start threshold, and a new correction started at once. #47 reverted it.

A redesign (`docs/superpowers/specs/2026-12-18-drift-settle-redesign.md`) kept the zero crossing stop and added a hold against restarts and a stricter start loss measurement. The owner approved it on condition that a simulator confirm the settle times first.

## Decision

* **A pure drift simulator** (`packages/sync-core/test/drift-sim.ts`) runs any controller version against three player models (floored to the frame grid, re-anchored per frame, Firefox style noise) at 24, 25, 30 and 60 fps, with the Chromium start loss, stalls, clock steps and skipped ticks. `drift-matrix.test.ts` prints the full table on demand (`DRIFT_MATRIX=1`, `DRIFT_IMPL=<path to another drift.ts>` to compare versions).
* **An always on regression gate** (`drift-regression.test.ts`) runs a 30 fps grid of 288 cases per model in under a second. The 15 ms band controller passes it; #40 fails it (32 cases over 5 s, 10 over 8 s, up to 6 starts). Any change to `drift.ts` must pass it, and should be compared on the full matrix in its PR.
* **The 15 ms settle band stays.** The redesign failed the gate (272 of 960 cases over 5 s against 16 for the band) and, like every version measured, still rests about one frame off. A reading cannot resolve drift below one frame step, so the controller alone cannot deliver #37. Issue #37 is closed as a known limit: a viewer within 15 ms of the host is not visible to people watching.

## Alternatives considered

* **Ship the redesign or the debugger's dead reckoning fix.** Both were measured or argued worse than the band at 30 fps, and dead reckoning cannot tell a frame stalled reading from a player that ignores the rate.
* **Fix the reading in the adapter** (smooth the per frame re-anchoring). It could resolve drift below a frame, but only for the HTML5 adapter, not YouTube or other site adapters, and it needs a capture of real Chromium and Firefox readings first. Deferred; reopen #37 if a real need appears.
* **Measurement only, no gate.** It would not have stopped #40, which was reviewed four times.

## Consequences

* Simulator results depend on its player models. They agree with CI so far (1.7 % of settle waits over budget for the band, CI 8 of 8; 13 % for #40, CI 2 of 5), but a change that passes the gate still needs the browser runs: J1 and `tests/e2e/party.spec.ts:116` repeated.
* The gate allows 2 of 288 re-anchored cases over 5 s, so a single aliasing corner does not fail the build.
* The 300 ms stall case needs about 9 s to settle for every version: that is the 5 % rate span, not a defect.
* Low frame rate restarts (#41) are visible in the matrix and remain open.
