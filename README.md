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
- **Response time, last turn:** from the widget's `flush_turn` (tap released) to
  - **start_speaking (TTFF):** the avatar's first frame of the reply;
  - **answer text (LLM):** the first `answer_chunk` with text, roughly the language model's time to first token (`answer_start` comes a few ms after `final`, before any text, so it is not used);
  - **transcript:** your speech understood (`final`).
  A typed question starts the clock at `ask`; hands-free (no `flush_turn`) at `final`. The panel names the start in each label. Below the numbers: how long after `start_speaking` the avatar's audio was actually heard in the tab. Green / amber / red: under 2 / 3.5 s (TTFF), 1.2 / 2.5 s (answer text), 0.6 / 1.2 s (transcript).
- **All turns:** the last 8 turns and the median of each.
- **Call start:** time from the connection to the first video frame, and the greeting's `welcome` → `start_speaking`.

**Timeline**, for debugging: every message sent (→) and received (←) over the call's data channel (LiveKit's included: the JSON inside each packet is shown), the setup WebSocket's messages, and what the tool measures itself (●): first video frame, avatar audio heard / stopped, you started / stopped talking, video freezes. Each line has its time to the millisecond, a plain-English meaning and the gap since the previous line. Click a line for the full message. **Show all** adds the frequent ones (pings, partial transcripts, every answer chunk). **Copy log** copies the turns and every message as JSON lines, to paste into a bug report.

**Details**: the full per-connection stats (packet loss, NACKs, retransmissions, FEC, dropped frames, freezes, jitter, frame sizes, encoder/decoder), as in 1.1.

## How things are measured
- **Avatar audio heard:** the received audio's level, checked every 100 ms (`getSynchronizationSources`). The avatar's audio and video are one stream, so this is also when its face starts talking.
- **Your voice** (Timeline only): the mic track's level, read every 100 ms by a Web Audio analyser that is not connected to the speakers. Before the page has had a click it falls back to the mic's WebRTC stats, which lag by about 0.4 s.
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
