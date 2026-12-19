# ADR 0021: Send the video itself before the whole tab

Status: Accepted (2026-12-19). Replaces "capture is the default" in ADR 0020. The rest of ADR 0020 stays.

## Context

Sharing a whole tab sends everything on it, at the size of the window, and the browser has to draw and copy the page first. The owner found that slow and uneven, and wants the party to get only the media.

A browser can hand out the decoded picture and sound of one player (`captureStream`). It refuses for encrypted media, and for a file on another site that does not allow the page to read it.

## Decision

The host picks from the videos the extension found in other tabs. In order of preference:

1. **Direct link.** Guests play the same source themselves. Added separately, with the checks from ADR 0020.
2. **The video itself.** The extension takes the player's picture and sound and sends them to the party tab, which publishes them like a tab share. Guests need nothing new.
3. **Each on their own account**, for encrypted media. The browser's refusal is respected, never worked around.
4. **The whole tab**, when nothing above works.

How the video reaches the party tab:

- **A WebRTC connection between the two tabs**, inside one browser. The background only passes on the messages that set it up, so a stopped worker does not end a running video.
- **The page that plays the video learns nothing about the party**: no token, room or name. It gets a random session id. The party tab only receives, and keeps its network addresses to itself: with camera access the browser no longer hides them. The page still sees the one address the connection uses.
- **The host gets exactly the video that was listed.** Its id names the tab, frame, document and player, and the background accepts messages only from that document. Only the party tab may ask.
- **Encrypted media is refused twice**: by the background, and by the page script, also when keys appear later.
- **The party tab learns the tab's title and the host names of the tab and its player**, to label the video. The browser supplies them, so a page cannot pose as another site. They are not sent to the server or to guests, and no address or media link leaves the page.
- **Sharing stops when the party plays something else**, when the host role moves, or when the call drops. The host is told.

## Alternatives considered

- **Publish to the call server from the video's page.** Saves one encoding step, but puts call credentials into a script that runs on every site.
- **`chrome.tabCapture`.** Still the whole tab, needs another permission, and does not exist in Firefox.
- **Allow reading of any file by changing response headers.** Breaks the rule that requests are only observed, and weakens the protection of every site.

## Consequences

- The video is encoded twice, once for the party tab and once for guests. The first step uses a high bitrate and costs processor time, not upload.
- Guests are still a fraction of a second behind the host, as in any live share. Only a direct link or own accounts play in step.
- Subtitles drawn by the page are not part of the video, so guests do not see them.
- Players that stream in parts (Media Source Extensions) work. A plain file from another site usually does not, and the host is told to share the tab.
- Firefox has no standard `captureStream` on players, so it offers the whole tab.
