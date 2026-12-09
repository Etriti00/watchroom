# ADR 0010: Buffering and ad wait policy

Status: Proposed (2026-12-09)

## Context

When one viewer's player stalls or shows an ad, the room must choose between punishing everyone (pause) and letting that viewer fall behind. Pausing for every hiccup is infuriating; letting someone miss 30 seconds is worse. The policy must be explicit, deterministic, and testable as pure logic.

## Decision

Pure function `evaluateWait(state, members, now, settings) -> Decision` in `sync-core`, executed by the DO whenever a status message arrives or an alarm fires.

Member readiness reported by clients: `ready`, `buffering`, `seeking`, `ad`, `wrong_title`, `no_player`. Only `buffering`, `seeking` and `ad` can block the room.

1. **Short stall, under 3 seconds (`stallGraceMs`):** nothing happens room wide. The stalled member's drift controller catches up on recovery (rate bump, or seek if beyond the hard threshold).
2. **Long stall (3 seconds or more) while the room is playing:** the DO performs an **auto pause** at the expected position, sets `waitingFor = [memberIds]` and `autoPaused = true`. The UI shows "Waiting for Sam" with a spinner.
3. **Ad:** treated as a long stall immediately (no grace), because ads are long and the content position is frozen. Message reads "Waiting for Sam (ad)".
4. **Auto resume:** when every member in `waitingFor` reports `ready` (player can play at least 2 seconds ahead), the DO schedules play at `serverNow + lead + 250 ms` margin so slow members' players are warmed up.
5. **Manual override:** if any permitted member presses pause or play during a wait, `autoPaused` is cleared and the manual action wins. A manual play while waiting resumes immediately and the waiting member catches up.
6. **Timeout:** after 60 seconds (`waitMaxMs`) the DO resumes without the stuck member, marks them `behind`, and offers the host "Skip waiting". Ads use a 5 minute timeout.
7. **Seek buffering:** after a seek everyone briefly reports `seeking`; the same rule applies, but the grace is 5 seconds for seeks because of the fresh buffer fill.
8. **Wrong title or no player** members never block the room; they see an overlay prompt instead.
9. Rules are disabled for members whose connection is down more than 10 seconds (shown as "reconnecting", not blocking).

Defaults are room settings visible to the host (`waitForBuffering: on` by default) and can be turned off for rooms that prefer never pausing.

## Alternatives considered

* **Never pause for others (catch up only).** Good for tiny hiccups, unacceptable for ads and long stalls.
* **Always pause on any buffering event.** Many sites emit brief `waiting` events during normal play; this would flap constantly.
* **Pause only for the host's stalls.** Unfair to guests who then miss content.

## Consequences

* Thresholds are tunable defaults and must be validated with real sites; simulation tests encode the intended behavior and boundary cases (2.9 vs 3.1 seconds, multiple stalled members, manual override, reconnect).
* Ad detection per site is fragile; a missed ad detection degrades to the long stall rule via buffering signals.
* Every auto pause and resume is logged as an event with reason, enabling later tuning.
