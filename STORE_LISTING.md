# Chrome Web Store submission notes

Copy-paste text for the Developer Dashboard (https://chrome.google.com/webstore/devconsole).
One-time $5 developer registration fee applies.

## Package
Upload `dist/rtc-stats-overlay-<version>.zip` (built with `./build.sh`). `manifest.json` must sit at the root of the zip, which the script does.

## Store listing
**Category:** Developer Tools
**Language:** English

**Short description** (from manifest, 127/132 chars):
Live WebRTC overlay: packet loss, dropped frames, freezes, and sent/received frame size for every RTCPeerConnection in the tab.

**Detailed description:**
RTC Stats Overlay shows a live, draggable panel on any page that uses WebRTC (video calls, streaming, screen share) so you can see call quality as it happens without opening chrome://webrtc-internals.

For every peer connection in the tab, updated every second:
• Sent and received video frame size, with the resolution the stream started at (highlighted when it changes)
• FPS, bitrate, and why the encoder is limiting quality (CPU / bandwidth)
• Packet loss, last second and total, on both the sending side (as reported by the receiver) and receiving side
• NACKs, retransmissions, FEC, discarded packets, PLI/FIR key-frame requests
• Dropped frames, video freezes and freeze duration, pauses
• Jitter, round-trip time, and the browser's bandwidth estimate
• Audio loss and concealment

Alt+Shift+R toggles the panel. Lines prefixed [RTC Stats] in the DevTools console log stream start resolutions and freezes.

No data leaves your browser. No network requests, no storage, no tracking.

**Screenshot:** `docs/screenshot.png` (1280×800).
**Icon:** `icons/icon128.png`.

## Privacy practices tab
**Single purpose:**
Display live WebRTC call-quality statistics (packet loss, frame drops, freezes, resolution) for the current tab in an on-page overlay.

**Host permission justification** (for the `<all_urls>` content script):
WebRTC calls can run on any website (Meet, Teams, Zoom web, Discord, custom apps). The content script must run at document_start on the page to observe RTCPeerConnection objects the site creates, and it only reads their getStats() output to draw the overlay. It does not read page content, make network requests, or store anything.

**Remote code:** No, I am not using remote code.

**Data usage:** tick none of the data categories. Certify all three disclosures (no selling, no unrelated use, no creditworthiness use).

**Privacy policy URL:** link to `PRIVACY.md` in your GitHub repo, e.g.
`https://github.com/<you>/rtc-stats-overlay/blob/main/PRIVACY.md`

## Expect
`<all_urls>` content scripts get an in-depth review, which can take several days longer than usual.
