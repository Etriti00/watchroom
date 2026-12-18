# ADR 0004: Versioned compact JSON wire protocol validated with Zod

Status: Proposed (2026-12-09)

## Context

Three kinds of client (web app, extension, future others) speak to the room DO over WebSocket. The extension cannot be force updated instantly (store review lag), so old clients will meet new servers. All input, including from our own clients, is untrusted. Messages are small and frequent (pings, status), with a few larger ones (welcome snapshot).

## Decision

* Text frames containing JSON objects with a discriminating `t` field. Short field names for hot messages, descriptive names elsewhere.
* The protocol version is carried in `hello` (`pv`, client supported range) and `welcome` (`pv`, chosen version). It is not repeated per message. A server that cannot satisfy the range closes with code 4400 and an `error` of kind `unsupported_version` that the UI renders as "Update the extension".
* Schemas live in `packages/protocol` as Zod discriminated unions. Types are inferred, never handwritten. Both ends validate every inbound frame; unknown fields are rejected on client to server messages and ignored on server to client messages (so servers can add fields without breaking old clients).
* Size limits are part of the schema and enforced before parsing (frame length check) and after (string max lengths).
* Compatibility policy: server supports the current and previous protocol version for at least two extension releases.
* Error codes (`ErrorCode` in `packages/protocol`) are additive too, but a client older than the server drops an `error` frame whose code it does not know (the strict enum fails the whole frame). So a new error code must never carry information a client needs: anything it must act on goes in a close code or another message.
* Close codes (`CLOSE` in `packages/protocol`) are additive: a code is never reused or given a new meaning. A client treats a close code it does not know as retryable and reconnects with bounded jittered backoff (at most 10 s), so a new code reaches old clients as a harmless retry loop, not a failure. The client's terminal set (`TERMINAL_CLOSE_CODES`) is 4400, 4401, 4403, 4404, 4409, 4423 and 4503. 4409 (`too many connections`, hardening 17j2) is terminal for the rejected client instance only: the member's other connections keep working. Extension releases are slow, so older extensions that predate 4409 retry instead, which is expected.
* WebSocket subprotocols are optional for both sides. A client offers them only to present a member pass (`watchroom`, `wr.pass.*`); a server echoes `watchroom` only when offered. A client whose socket that offered a pass fails before opening retries without one, so the Worker can be rolled back below the pass without locking clients out.
* JSON Schema documentation is generated from the Zod schemas (`z.toJSONSchema`) and committed under `docs/protocol/` so the contract is visible in PR diffs. The HTTP surface gets an OpenAPI 3.1 file generated from Zod as well.
* MessagePack is deferred. Typical frames are 60 to 300 bytes; JSON parse cost is negligible next to network jitter; JSON is debuggable in devtools. Revisit if measured bandwidth or CPU on the DO shows a problem. `hello` reserves an `enc` field so a binary encoding can be negotiated later without a version break.

## Alternatives considered

* **MessagePack or Protobuf from day one.** Smaller and faster, but adds a codec to the extension bundle, hurts debuggability, and solves a problem we do not have.
* **JSON RPC 2.0 envelope.** Verbose for hot messages; request/response correlation is only needed for a few messages (`id` field is optional here).
* **tRPC or similar.** Couples us to HTTP request/response semantics; not a fit for push heavy sockets.

## Consequences

* Every message type needs a schema, a limit, a rate limit class and an E2E case; the delivery plan reflects this.
* Strict rejection of unknown fields on client messages means client and server must be released in a compatible order: server first, additive only.
* Zod runs inside the extension content script; its size must be tracked in the bundle budget (consider `zod/mini` if needed).
