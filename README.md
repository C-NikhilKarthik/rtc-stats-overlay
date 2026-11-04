# RTC Stats Overlay

Chrome/Edge extension (Manifest V3) that shows a live overlay for every `RTCPeerConnection` a tab creates: packet loss, NACKs, retransmissions, dropped frames, freezes, and the sent/received frame size.

![Overlay during a call with ~7% packet loss](docs/screenshot.png)

## Install (from source)
1. Clone or download this repo.
2. Open `chrome://extensions`, turn on **Developer mode**.
3. **Load unpacked** → pick the repo folder (the one containing `manifest.json`).
4. Reload the tab you want to watch (the hook has to be in place before the page creates its connections).

## What it shows (updated every second)
Counters show as `total (+n)`, where `+n` is what happened in the last second. `n/a` means the browser doesn't report that counter for this stream.

- **Connection header:** state, RTT and the browser's outgoing bandwidth estimate.
- **Sending video:** current frame width×height, the size it *started* at (amber if it changed), fps, bitrate, `qualityLimitationReason`, key frames sent, encoder.
- **Sending audio:** bitrate.
- **Loss / recovery, sending side (video and audio):** loss the receiver reports back (last second and from the last RTCP report, plus total packets lost), NACKs received, packets retransmitted (and % of sent), packets sent, remote jitter and RTT, PLI/FIR received (video).
- **Receiving video:** frame size (and start size), fps, bitrate; frames received/decoded/dropped, key frames decoded, freeze count and total freeze time (red when a new freeze happens), pauses, decoder.
- **Receiving audio:** bitrate, concealed audio (last second / total) and concealment events.
- **Loss / recovery, receiving side (video and audio):** packet loss (last second and total, with packet counts), NACKs sent, retransmitted packets received, FEC packets received/discarded, packets discarded (arrived too late for the jitter buffer), jitter, PLI/FIR sent (video).

The console also logs `[RTC Stats]` lines when a connection is created, when sending/receiving video first starts (with its resolution), on every freeze, and on close.

## Controls
Drag the header to move · `–` collapses · `×` hides · **Alt+Shift+R** toggles.

## Limits
- Chromium only as written (`world: "MAIN"` content scripts). Firefox 128+ may load it but doesn't report freeze/pause stats.
- Connections created inside iframes get their own overlay inside that iframe.
- Sites that grab `RTCPeerConnection` before `document_start` (very rare) won't be seen.

## Build for the Chrome Web Store
```bash
./build.sh   # -> dist/rtc-stats-overlay-<version>.zip
```
Bump `version` in `manifest.json` before each upload. Listing text, permission justification and privacy answers are in [STORE_LISTING.md](STORE_LISTING.md); the privacy policy is [PRIVACY.md](PRIVACY.md).

## Privacy
No data leaves the browser: no network requests, no storage, no analytics. See [PRIVACY.md](PRIVACY.md).

## License
[MIT](LICENSE)
