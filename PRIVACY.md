# Privacy Policy — RTC Stats Overlay

RTC Stats Overlay does not collect, store, or transmit any data.

- It reads WebRTC connection statistics (`RTCPeerConnection.getStats()`) inside the tab you are viewing and draws them in an on-page panel.
- It reads the messages a page sends and receives over its WebRTC data channels, and over its WebSockets once the page has started a WebRTC call, and lists the ones that contain JSON in the panel. These can include what the call's messages carry, such as a transcript of what was said.
- It measures how loud the call's received audio and your microphone are, every 100 ms, to time when someone starts and stops talking. It does not record or keep any audio or video.
- When the call runs inside an iframe, the iframe passes these statistics and messages to the page's own window (`postMessage`) so that one panel can show them over the whole page.
- Nothing leaves your browser: the extension makes no network requests, has no background service, uses no storage, and contains no analytics or tracking. Everything is kept in memory only while the page is open and is discarded when the tab is closed or reloaded. **Copy log** copies the panel's log to your clipboard only when you click it.

Questions: open an issue on the project's GitHub repository.
