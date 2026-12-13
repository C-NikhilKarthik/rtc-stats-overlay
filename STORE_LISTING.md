# Chrome Web Store submission notes

Copy-paste text for the Developer Dashboard (https://chrome.google.com/webstore/devconsole).
One-time $5 developer registration fee applies.

## Package
Upload `dist/rtc-stats-overlay-<version>.zip` (built with `./build.sh`). `manifest.json` must sit at the root of the zip, which the script does.

## Store listing
**Category:** Developer Tools
**Language:** English

**Short description** (from manifest, 116/132 chars):
Live WebRTC overlay: call quality at a glance, a timed log of data-channel messages, and response-time measurements.

**Detailed description:**
RTC Stats Overlay shows a live, draggable panel on any page that uses WebRTC (video calls, streaming, screen share, AI avatars) so you can see call quality as it happens without opening chrome://webrtc-internals. One panel per tab, over the whole page, even when the call runs inside an iframe.

Summary: call quality in plain words (video, audio, your upload, network) with an overall Good / Fair / Poor, and how long each reply takes: from the end of your speech to the transcript, the answer's first text and the other side's voice.

Timeline: every JSON message sent and received over the call's data channels (LiveKit included) and its setup WebSocket, with millisecond times, plain-English meanings and the gap between them. Copy it as a log in one click.

Details, for every peer connection in the tab, updated every second:
• Sent and received video frame size, with the resolution the stream started at (highlighted when it changes)
• FPS, bitrate, and why the encoder is limiting quality (CPU / bandwidth)
• Packet loss, last second and total, on both the sending side (as reported by the receiver) and receiving side
• NACKs, retransmissions, FEC, discarded packets, PLI/FIR key-frame requests
• Dropped frames, video freezes and freeze duration, pauses
• Jitter, round-trip time, and the browser's bandwidth estimate
• Audio loss and concealment

Alt+Shift+R toggles the panel. Lines prefixed [RTC Stats] in the DevTools console log connections and freezes.

No data leaves your browser. No network requests, no storage, no tracking.

**Screenshot:** `docs/screenshot.png` (1280×800).
**Icon:** `icons/icon128.png`.

## Privacy practices tab
**Single purpose:**
Display live WebRTC call quality for the current tab in an on-page overlay: statistics (packet loss, frame drops, freezes, resolution), the call's data-channel messages with their timing, and response times.

**Host permission justification** (for the `<all_urls>` content script):
WebRTC calls can run on any website (Meet, Teams, Zoom web, Discord, custom apps). The content script must run at document_start on the page to observe RTCPeerConnection objects the site creates, and reads their getStats() output, the messages sent over their data channels (and over the page's WebSockets once a call has started) and the call's audio levels, only to draw the overlay. It makes no network requests and stores nothing.

**Remote code:** No, I am not using remote code.

**Data usage:** the extension reads call messages (which can include a transcript) and audio levels only to show them in the page; nothing is collected or sent anywhere. Review whether "Website content" must be ticked under the current Web Store definitions before submitting: 1.1 ticked none. Certify all three disclosures (no selling, no unrelated use, no creditworthiness use).

**Privacy policy URL:** link to `PRIVACY.md` in your GitHub repo, e.g.
`https://github.com/<you>/rtc-stats-overlay/blob/main/PRIVACY.md`

## Expect
`<all_urls>` content scripts get an in-depth review, which can take several days longer than usual.
