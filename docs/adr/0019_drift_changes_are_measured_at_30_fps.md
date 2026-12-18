# ADR 0019: Drift controller changes are measured at 30 fps before they ship; the 15 ms settle band stays

Status: Accepted (2026-12-18)

## Context

Issue #37 asked that a corrected viewer rest near zero instead of at the edge of the 15 ms settle band. #40 ended a correction at the zero crossing instead. It passed every unit test, which mostly modelled 60 fps players, and then failed CI in 2 of 5 runs (#46): the test media is 30 fps (`tests/global-setup.ts`), and `Html5Adapter` re-anchors its position on each painted frame, so a reading can be up to a frame (33 ms) off. The crossing was seen late, past the 15 ms start threshold, and a new correction started at once. #47 reverted it.

A redesign (`docs/superpowers/specs/2026-12-18-drift-settle-redesign.md`) kept the zero crossing stop and added a hold against restarts and a stricter start loss measurement. The owner approved it on condition that a simulator confirm the settle times first.

## Decision

* **A pure drift simulator** (`packages/sync-core/test/drift-sim.ts`) runs any controller version against three player models (floored to the frame grid, re-anchored per frame, Firefox style noise) at 24, 25, 30 and 60 fps, with the Chromium start loss, stalls, clock steps and skipped ticks. `drift-matrix.test.ts` prints the full table on demand (`DRIFT_MATRIX=1`, `DRIFT_IMPL=<path to another drift.ts>` to compare versions).
* **An always on regression gate** (`drift-regression.test.ts`) runs a 30 fps grid of 288 cases per player model in under a second, with the re-anchored model at four redraw rates (0, 0.3, 0.6, 1) because the real rate is not measured yet. It checks for hunting (more than 2 starts per case for the re-anchored player, more than 3 for the floored one) and settle budgets of 6 s and 8 s. The 15 ms band controller passes every check; #40 fails three (re-anchored at redraw 0.3 and 1: 16 and 32 cases with more than 2 starts; floored: 11 cases over 8 s, up to 6 starts). Any change to `drift.ts` must pass it, and should be compared on the full matrix in its PR.
* **The 15 ms settle band stays.** The redesign failed the measurement (on the full matrix, re-anchored player at 30 fps: 320 of 960 cases over 5 s and 704 restarts, against 80 and 256 for the band) and, like every version measured, still rests about one frame off. A reading cannot resolve drift below one frame step, so the controller alone cannot deliver #37. Issue #37 is closed as a known limit: a viewer within 15 ms of the host is not visible to people watching.

## Alternatives considered

* **Ship the redesign or the debugger's dead reckoning fix.** Both were measured or argued worse than the band at 30 fps, and dead reckoning cannot tell a frame stalled reading from a player that ignores the rate.
* **Fix the reading in the adapter** (smooth the per frame re-anchoring). It could resolve drift below a frame, but only for the HTML5 adapter, not YouTube or other site adapters, and it needs a capture of real Chromium and Firefox readings first. Deferred; reopen #37 if a real need appears.
* **Measurement only, no gate.** It would not have stopped #40, which was reviewed four times.

## Consequences

* Simulator results depend on its player models. They rank controllers the way CI did (#40 worse than the band), but absolute settle times do not match CI: the simulation counts from the moment the drift appears, a test from when it starts waiting, and the redraw rate is a guess. That is why the gate checks hunting and generous budgets, not the 5 s J1 budget. A change that passes the gate still needs the browser runs: J1 and `tests/e2e/party.spec.ts:116` repeated.
* Two checks sit at their limits on the band: the floored one (6 cases with exactly 3 starts) and the re-anchored one at redraw 0.6 (96 cases with exactly 2 starts). The gate is deterministic (seeded), so this cannot flake, but a controller change may need its limit argued in the PR.
* Calibrating `redraw` from a capture of real readings would let the gate check the 5 s budget too.
* The 300 ms stall case needs about 9 s to settle for every version: that is the 5 % rate span, not a defect.
* Low frame rate restarts (#41) are visible in the matrix and remain open.
