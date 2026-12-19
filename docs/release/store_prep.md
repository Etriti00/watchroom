# Store preparation

What the Chrome Web Store and Firefox add-ons (AMO) need before the extension can be distributed beyond developer mode sideloading. Nothing here is submitted yet: store distribution is an owner decision (`docs/ops/owner_checklist.md`, Stores and identity). The store rules were read from the official pages on 2026-12-16. They change, so check them again before submitting.

## What both stores will see

The manifest (built by `apps/extension/wxt.config.ts`, checked by `scripts/check-extension.ts`) asks for:

| Item | Justification to give |
|---|---|
| `storage` | Keeps the current party binding (room id, display name, member token, socket address) in `storage.session` so playback survives the browser stopping the service worker, and which tab shows the party. Cleared when the browser closes. |
| Content script on the Watchroom app origin | Lets the Watchroom web page hand the party to the extension (`bridge.js`). Nothing else runs on that site. |
| Content script on the supported streaming hosts (`SITE_MATCHES` in `apps/extension/src/sites.ts`) | Reads and controls the video player (play, pause, seek, position) and shows the party overlay. Only on these hosts. |
| `http://*/*` and `https://*/*` host access, with a content script (`detect.js`) in every web frame | Finds the main video on any page the host wants to share, including players embedded from another site (ADR 0020). It reads only the size, sound and playback state of media elements. When the user picks one of these videos, it sends that video's picture and sound to the user's own party tab (ADR 0021), which also sees the tab's title and the host names of the tab and its player. Encrypted videos are never sent. It does nothing until the user joins a party, and stops when that party's tab closes or leaves the party. |
| `MAIN` world script on Netflix only | Netflix seeks must go through its player API. Direct `currentTime` writes break its player. |

There is no `tabs`, `cookies`, `webRequest` or `downloads` permission, and no remote code: every script ships in the zip. Broad host access is a factor Chrome names as slowing review, and users see a warning that the extension can read data on all websites. The owner accepted this (ADR 0020). Before a release, check by hand how Firefox asks existing users for the new host access. The policy check fails any build that asks for more.

**Icons:** the manifest ships 16, 32, 48 and 128 px PNGs in `apps/extension/public/icon/`, and the toolbar button uses the same set. They are rendered from the web favicon (`apps/web/public/favicon.svg`) by `node scripts/render-icons.ts`. The 128 px icon has 96 px artwork and 16 px of transparent padding, as the Chrome Web Store asks. `scripts/check-extension.ts` fails the build if any size is missing, the wrong size, or has no alpha channel (it does not inspect the pixels, so check the padding by eye after rerendering). After changing the favicon, rerun the script and commit the PNGs.

## Privacy

The extension's background script opens one WebSocket to the Watchroom room server for each streaming tab bound to a party, and only to the configured app origin (`wsUrlAllowed` in `apps/extension/src/shared.ts`). Over it the extension sends:

* the display name typed for the party, and the member token issued by the server;
* the title being shared: its site id, content id, canonical watch URL and page title;
* play, pause and seek actions with positions, plus the player's sync status, drift and round trip time;
* chat messages and reactions typed in the overlay;
* whether the tab is hidden;
* technical data: the client kind and extension version (in `hello`) and clock timestamps (in `ping`). Like any connection, the server also sees the IP address and the browser's User-Agent. The Worker uses the address (an IPv6 address cut to its /64) in memory for rate limits, the room receives only a keyed hash of it for connection limits, and neither logs it (`workers/room/src/ipkey.ts`, hardening 17c and 17j2).

It sends nothing else, and nothing to any other host: there is no other network code except the connection described next. What the video detector finds (media elements, with the tab's title and host names) stays in the memory of the user's browser and is never stored. When the user picks a found video, its picture and sound go straight to the user's own party tab over a connection inside that browser (ADR 0021). To connect, the page that plays the video sends its network addresses to the party tab; the party tab sends none back. The Watchroom page, not the extension, then streams them to the party through the call server, so list audio and video that the user chooses to share in the store's data disclosure and the privacy policy. Firefox cannot do this, so nothing is added to its declared categories. Room data is kept until 24 hours after the room goes idle (parent design, privacy).

**Firefox:** the declared categories are the list `DATA_COLLECTION_REQUIRED` in `scripts/lib/extension-policy.ts` (issue #30). The manifest and the release check both read it, so it is the only place to change. It declares `websiteActivity` (play, pause, seek and sync status), `browsingActivity` (the shared title's watch URL, content id and page title) and `personalCommunications` (chat and reactions). The display name is a party nickname and is not declared as personal information (owner decision). Nothing is optional. Declared categories appear in Firefox's install prompt and must be accepted by the user.

**Chrome:** in the dashboard's Privacy practices tab, give the single purpose ("watch videos on streaming sites in sync with friends in a party"), a justification per permission (table above), "No, I am not using remote code", and tick the data categories that match the list above. The policy requires a privacy policy for any product that handles user data, so one is needed. Its disclosures must match the privacy policy page.

**Privacy policy page:** state the list above, that it goes only to the Watchroom room server, the purpose (running the party), the retention (24 hours after idle), no sale or advertising use, and a contact address. Host it on the app domain, and link it in both dashboards.

## Chrome Web Store

* **Account:** a developer account with a one time registration fee (the amount is shown at sign up) and 2 step verification. The developer email cannot be changed later.
* **Visibility:** unlisted means anyone with the store link can install it, and it is not searchable. Unlisted items go through the same review as public ones.
* **Assets:** the store icon and at least one screenshot are required. Screenshots are 1280x800 (preferred) or 640x400, one to five of them, full bleed with square corners. Optional: a small promo tile (440x280) and a marquee (1400x560).
* **Review:** usually a few days, sometimes a few weeks. Contact support after three weeks. New developers and new items get a closer look. A rejection email names the policy and how to appeal.
* **Upload:** `watchroom-<version>-chrome.zip` from the GitHub release made by `.github/workflows/release-extension.yml`.

## Firefox (AMO)

* **Account:** a Mozilla account. No fee was stated.
* **Distribution:** release Firefox installs only signed add-ons, so even friends need a signed build. A self distributed (unlisted) submission is signed but not listed on AMO. Signing can take up to 24 hours, and any add-on can be picked for manual review at any time.
* **Updates:** a self distributed add-on updates automatically only if the manifest has an `update_url`. Without one, friends install each new version by hand. Decide before the first submission.
* **Add-on id:** `EXTENSION_GECKO_ID` (owner checklist), in the form `name@domain`, at most 80 characters. Manifest V3 requires it, and AMO checks it is unique on first signing. The release check rejects the placeholder.
* **Minimum version:** `strict_min_version` is `140.0`, the first desktop version with the data collection declaration (Firefox for Android needs 142).
* **Source code:** required, because the build bundles and minifies. Upload `watchroom-<version>-sources.zip` from the same release. Reviewers rebuild on Ubuntu 24.04 with Node 24 and npm by default. This repository needs Node 22 or newer and pnpm 12 (`packageManager` in `package.json`), so the submission notes must say: `corepack enable`, then `pnpm install --frozen-lockfile`, then `WXT_APP_ORIGINS=<app origin> WXT_GECKO_ID=<id> pnpm --filter @watchroom/extension exec wxt build -b firefox`. Reviewers diff their build against the zip, so the build must be reproducible. The release workflow checks this for both browsers.

## Before the first submission

1. Settle issue #30 (data categories), and write the privacy policy to match.
2. Icons are done (above). Check the 128 px icon on a light and a dark background in the store preview.
3. Set `APP_ORIGIN` and `EXTENSION_GECKO_ID`, then tag a release (README, Extension release).
4. Run `docs/manual/site_verification.md` on the release build.
5. Take the screenshots from that build.
