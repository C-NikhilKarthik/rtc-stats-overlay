# Privacy Policy — RTC Stats Overlay

RTC Stats Overlay does not collect, store, or transmit any data.

- It reads WebRTC connection statistics (`RTCPeerConnection.getStats()`) inside the tab you are viewing and draws them in an on-page overlay.
- Nothing leaves your browser: the extension makes no network requests, has no background service, uses no storage, and contains no analytics or tracking.
- It never reads or records the audio/video content of your calls, only numeric transport statistics (packet counts, frame sizes, bitrates and similar).
- Stats are kept in memory only while the page is open and are discarded when the tab is closed or reloaded.

Questions: open an issue on the project's GitHub repository.
