# ADR 0008: Two room modes, Sync and Broadcast, sharing one sync engine

Status: Proposed (2026-12-09)

## Context

DRM protected services (Netflix, Disney+, Prime Video, Hulu, Max, Crunchyroll) cannot be rebroadcast: tab capture of Widevine protected video renders black. For those, every viewer must play their own copy. For non DRM content, we can either also play locally from a URL, or share a tab. These are different technical paths but users should not have to understand them.

## Decision

A room has a `mode` that the host can change while no one objects (members see the change):

1. **Sync mode.** Each viewer plays the title in their own tab with their own subscription. The extension drives the local player through a site adapter. Applies to DRM sites and YouTube.
2. **Broadcast mode** with two sources:
   * **URL source:** the host pastes a direct `https` URL (mp4, m3u8 HLS) or a YouTube link. Every guest's browser loads the URL itself in our web player (native `<video>`, `hls.js`, YouTube IFrame API) and playback is synchronized with the same engine as Sync mode (the web player is simply another `PlayerAdapter`). No media passes through our infrastructure.
   * **Tab share:** the host calls `getDisplayMedia` (video plus tab audio) and publishes via LiveKit; guests subscribe. This is a live stream; no playback synchronization is needed and guests cannot control playback.

The state machine in the DO is mode agnostic: `mediaId` identifies what is playing (`netflix:<id>`, `youtube:<id>`, `url:<hash>`, `livekit:<trackId>`), and control, drift and buffering policy apply to any `mediaId` that has a player. Tab share has `playing` fixed true and no drift control.

Guests in URL source or tab share need no account and no extension. Guests in Sync mode need the extension; the web app shows an install prompt with a one line reason.

## Alternatives considered

* **Always rebroadcast.** Impossible for DRM and expensive in bandwidth for everything else.
* **Sync only, no tab share.** Simplest, but leaves content without a URL (some live streams, sites with no adapter) unsupported. Tab share is the universal fallback for non DRM content.
* **Server side proxy of pasted URLs** (to defeat CORS or hotlink rules). Rejected for v1: legal exposure, bandwidth cost, and SSRF risk. If a URL cannot be loaded by a guest's browser (CORS for HLS, hotlink block), the UI says so and suggests tab share.

## Consequences

* One sync engine, three player adapter families (site adapters in the extension, our web player, YouTube embed). The adapter contract (capabilities, state read, commands, identity, ad and buffering signals) is the main internal API.
* URL source loads third party media in guests' browsers, which reveals their IP to that host. Guests get an explicit "Host wants to play video from <domain>. Allow?" consent once per room per origin.
* YouTube IFrame players expose only discrete playback rates, so rate based drift correction is unavailable there and the controller uses seek only with a larger tolerance; on youtube.com through the extension we control the real `<video>` element and may use fine rates (to be verified in the YouTube spike).
