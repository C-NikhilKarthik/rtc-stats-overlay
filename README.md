# RTC Stats Overlay

Chrome/Edge extension (Manifest V3) that shows a live panel for any WebRTC call in a tab: call quality in plain words, a timed log of the messages the page and the other side exchange, and how long each reply takes.

![Overlay during a call with ~7% packet loss](docs/screenshot.png)

## Install (from source)
1. Clone or download this repo.
2. Open `chrome://extensions`, turn on **Developer mode**.
3. **Load unpacked** → pick the repo folder (the one containing `manifest.json`).
4. Reload the tab you want to watch (the hook has to be in place before the page creates its connections).

## One panel per tab
The panel floats over the whole page and can be dragged anywhere in the tab. A call made inside an iframe (a chat widget, for example) is shown in the page's panel, not in a small panel inside the iframe. If the page itself does not run the extension (rare), the iframe draws its own panel.

## Tabs
**Summary**, for testers:
- **Call quality:** a green / amber / red line each for the avatar's video (size, fps, freezes), its audio (clear or choppy), your mic upload and the network (round trip, loss), and one overall Good / Fair / Poor at the top.
- **Response time, last turn:** from the end of what you said to
  - **transcript:** your speech understood (`final`);
  - **answer text (LLM):** the answer's first text (`answer_start` / first `answer_chunk`), roughly the language model's time to first token;
  - **avatar talks:** the avatar's voice actually heard in the tab.
  "Measured from" says where the clock started: the end of your voice on the mic (measured), else the tap release (`flush_turn`), a typed question (`ask`) or the transcript arriving. Green / amber / red: under 0.6 / 1.2 s (transcript), 1.2 / 2.5 s (answer text), 2 / 3.5 s (avatar talks).
- **All turns:** the last 8 turns and the median of each.
- **Call start:** time from the connection to the first video frame, and the greeting's time.

**Timeline**, for debugging: every message sent (→) and received (←) over the call's data channel (LiveKit's included: the JSON inside each packet is shown), the setup WebSocket's messages, and what the tool measures itself (●): first video frame, avatar audio heard / stopped, you started / stopped talking, video freezes. Each line has its time to the millisecond, a plain-English meaning and the gap since the previous line. Click a line for the full message. **Show all** adds the frequent ones (pings, partial transcripts, every answer chunk). **Copy log** copies the turns and every message as JSON lines, to paste into a bug report.

**Details**: the full per-connection stats (packet loss, NACKs, retransmissions, FEC, dropped frames, freezes, jitter, frame sizes, encoder/decoder), as in 1.1.

## How things are measured
- **Avatar audio heard:** the received audio's level, checked every 100 ms (`getSynchronizationSources`). The avatar's audio and video are one stream, so this is also when its face starts talking.
- **Your voice:** the mic track's level, read every 100 ms by a Web Audio analyser that is not connected to the speakers. Before the page has had a click it falls back to the mic's WebRTC stats, which lag by about 0.4 s.
- **Messages:** the times are when the page called `send` or when the message arrived in the tab.

## Controls
Drag the header to move · `–` collapses · `×` hides · **Alt+Shift+R** toggles (also from inside the iframe).

## Limits
- Chromium only as written (`world: "MAIN"` content scripts). Firefox 128+ may load it but doesn't report freeze/pause stats.
- Only messages that contain JSON are listed; binary ones are counted ("non-JSON data packets"). LiveKit messages over 14 KB (sent as text streams in pieces) are not listed.
- Sites that grab `RTCPeerConnection` or `WebSocket` before `document_start` (very rare) won't be seen.

## Build for the Chrome Web Store
```bash
./build.sh   # -> dist/rtc-stats-overlay-<version>.zip
```
Bump `version` in `manifest.json` before each upload. Listing text, permission justification and privacy answers are in [STORE_LISTING.md](STORE_LISTING.md); the privacy policy is [PRIVACY.md](PRIVACY.md).

## Privacy
No data leaves the browser: no network requests, no storage, no analytics. The panel does show the contents of a call's messages (for example the transcript of what you said), and an iframe's messages are passed to its page's window to be drawn there. See [PRIVACY.md](PRIVACY.md).

## License
[MIT](LICENSE)
