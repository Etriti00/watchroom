# ADR 0020: Tab capture by default, with direct links only as a suggestion

Status: Accepted (2026-12-18). Amends the permission rules of ADR 0007 and builds on ADR 0008.

## Context

Hosts want to share video from sites the extension does not know, without pasting a link. A detector can find a page's video, but the first URL it sees is often a pre-roll ad, a dead mirror, or a link tied to the host's IP address, referrer or session. Streaming pages also often put the player in a cross origin iframe, which the parent page cannot inspect.

## Decision

- **Capture is the default.** For media that is not encrypted, the host's main button shares the tab through LiveKit. Guests never need to open the site.
- **Detection only suggests.** A direct link is offered as an extra choice after it passes a check, and the host confirms it. Nothing is published automatically.
- **The check runs in a browser context without cookies, headers or referrer**, not in the Worker. This avoids server side request forgery and applies the browser's CORS rules. It refuses redirects, and checks every URL inside an HLS or DASH manifest by the same rules as the link itself. It still uses the host's IP address, so a link tied to that address can pass and then fail for guests, who are told so.
- **A link that may carry access is never shared, probed or logged.** Any query string, fragment or user info counts, and so does any path part that does not look like an ordinary name. Such media uses capture.
- **Private hosts are refused:** IP addresses, custom ports, local names, and public names that carry an address (such as `plex.direct` or `nip.io`).
- **Encrypted media goes to co-browsing**, where each viewer uses their own login. Capture protection is never worked around.
- **Problems with a running share are named:** a black picture, missing tab audio, or a window or screen share without audio.
- **Playback stays server authoritative** (ADR 0003). Only a playback rate control is added.
- **The extension will request access to all sites and read only `webRequest`** so it can detect media anywhere, including inside iframes. It never reads request headers, response headers or cookies, and never changes a request. URLs it sees stay on the host's device unless the host confirms one. The detector runs only while the tab that joined a party still shows it. Without one, the page scripts wait for a message and read nothing. `webRequest` is added together with the direct link suggestion that needs it, not before. The release check allows exactly the permissions in use, and only the detector script on all sites. Because that script runs everywhere, the background gives the party's token only to the player script on the supported streaming sites.

## Alternatives considered

- **Publish the detected URL automatically.** Fastest when it works, but it fails often and can leak a signed link.
- **Probe from the Worker.** Simple, but it fetches URLs chosen by users and says nothing about CORS in a guest's browser.
- **Ask for access per site.** Fewer permissions and an easier store review, but a click on every new site. The owner chose broad access.
- **Host authoritative sync.** Would replace tested code and tie timing to the host's connection.

## Consequences

- Capture quality depends on the host's upload speed, and LiveKit minutes are used more often (see ADR 0006).
- Some harmless links, such as those with a query string, an id in the path, or a name with accents or brackets, are not offered for direct playback.
- The link check reads only the text of the link. It cannot recognize a token that looks like a word, such as one made only of letters or split into short pieces, or see that a public name resolves to a private address. The host's confirmation is the last step, and the server and the guest's player must repeat the check.
- Users see a broad permission warning, and store review will be stricter.
- A player added to a page that is otherwise quiet is found within about 2 seconds if it sits in a custom element. In a built in element such as a `div`, or beyond the first 200 custom elements, it can take 15 seconds or more.
