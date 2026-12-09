# ADR 0005: React and Vite single page app instead of Next.js

Status: Proposed (2026-12-09)

## Context

The global default for TypeScript full stack projects is Next.js (Stack A). Watchroom's web app is one live, stateful screen (the room) plus a landing page and a join prompt. The room page depends on a WebSocket, `<video>`, WebRTC and `getDisplayMedia`, all browser only. There is no database backed content to server render, no SEO critical page beyond a static landing, and no server side secrets in the web app (the Worker holds them). The backend is Cloudflare Workers with a Durable Object, which already is the server.

## Decision

Use React, Vite and TypeScript strict, with Tailwind and Radix UI primitives, built to static assets and served by the same Worker through Workers static assets. Routing with React Router. The landing page is prerendered to static HTML at build time (a Vite build step or plain static HTML) so it is fast and indexable; the room route is a client rendered app.

This is closer to the user's Stack B frontend (React with Vite) than Stack A. The backend is not FastAPI because the realtime core must be the Durable Object.

## Alternatives considered

* **Next.js App Router.** Server Components and server actions add nothing here, deployment on Cloudflare needs an adapter layer (OpenNext) with its own failure modes, and the extra server boundary adds latency and complexity to a product whose value is realtime. Rejected.
* **Next.js static export.** Works, but then it is a Vite app with more machinery. Rejected.
* **SvelteKit or Solid.** Smaller runtimes, but the user's rules, component libraries (Radix, shadcn style) and the ability to share components with the extension overlay favor React.

## Consequences

* Same origin for app and API removes CORS and cookie complexity; strict CSP is simple to define.
* No SSR means the first paint of the room depends on the JS bundle; the route is code split and budgeted (initial JS under 200 KB gzip excluding `livekit-client` and `hls.js`, which load lazily).
* Server state does not use TanStack Query for the socket; the room store is a small external store read with `useSyncExternalStore`. TanStack Query is only added if REST resources appear (accounts later).
* If SEO or accounts pages grow later, a separate marketing site or a framework can be introduced without touching the room.
