// RTC Stats Overlay — runs in the page's MAIN world at document_start so it can
// wrap RTCPeerConnection before the page's own scripts create any connections.
(() => {
  'use strict';
  if (window.__rtcStatsOverlayInstalled) return;
  window.__rtcStatsOverlayInstalled = true;

  const NativePC = window.RTCPeerConnection;
  if (typeof NativePC !== 'function') return;

  const POLL_MS = 1000;
  const CLOSED_LINGER_MS = 15000;
  const TAG = '[RTC Stats]';

  const conns = [];
  let nextId = 1;
  let timer = null;
  let polling = false;

  // ---------- hook ----------
  function track(pc) {
    const entry = {
      id: nextId++,
      pc,
      created: Date.now(),
      prev: new Map(),   // stat id -> previous stat (for per-second deltas)
      start: new Map(),  // stat id -> first resolution seen
      closedAt: null,
      view: null,
      error: null,
    };
    conns.push(entry);
    console.info(`${TAG} pc#${entry.id} created`);
    ensureUI();
    if (!timer) timer = setInterval(pollAll, POLL_MS);
  }

  // A Proxy keeps prototype identity, so `instanceof`, prototype patches and
  // `class X extends RTCPeerConnection` in the page keep working.
  window.RTCPeerConnection = new Proxy(NativePC, {
    construct(target, args, newTarget) {
      const pc = Reflect.construct(target, args, newTarget);
      try { track(pc); } catch (err) { console.error(`${TAG} failed to track connection`, err); }
      return pc;
    },
  });
  if (window.webkitRTCPeerConnection === NativePC) {
    window.webkitRTCPeerConnection = window.RTCPeerConnection;
  }

  // ---------- polling ----------
  const isClosed = (pc) => pc.connectionState === 'closed' || pc.signalingState === 'closed';

  async function pollAll() {
    if (polling) return;
    polling = true;
    try {
      const now = Date.now();
      for (let i = conns.length - 1; i >= 0; i--) {
        const e = conns[i];
        if (isClosed(e.pc)) {
          if (!e.closedAt) { e.closedAt = now; console.info(`${TAG} pc#${e.id} closed`); }
          if (now - e.closedAt > CLOSED_LINGER_MS) conns.splice(i, 1);
          continue;
        }
        try {
          e.view = analyze(e, await e.pc.getStats());
          e.error = null;
        } catch (err) {
          e.error = String((err && err.message) || err);
          console.warn(`${TAG} pc#${e.id} getStats failed:`, err);
        }
      }
      if (!conns.length) { clearInterval(timer); timer = null; }
      render();
    } finally {
      polling = false;
    }
  }

  const has = (v) => v !== undefined && v !== null;
  const delta = (s, p, k) => (p && has(s[k]) && has(p[k]) ? s[k] - p[k] : null);
  const kindOf = (s) => s.kind || s.mediaType;
  // a / b as a ratio, or null when undefined or b is 0.
  const ratio = (a, b) => (has(a) && has(b) && b > 0 ? Math.max(0, a) / b : null);

  function kbps(s, p, key) {
    const d = delta(s, p, key);
    const dt = p ? s.timestamp - p.timestamp : 0; // ms
    return d !== null && dt > 0 ? (8 * d) / dt : null; // bits per ms == kbit/s
  }

  // Common receive-side loss/recovery metrics (same field names for audio and video).
  function inboundLoss(s, p) {
    const dLost = delta(s, p, 'packetsLost');
    const dRecv = delta(s, p, 'packetsReceived');
    return {
      lossNow: dLost !== null && dRecv !== null ? ratio(dLost, Math.max(0, dLost) + dRecv) : null,
      lostNow: dLost,
      lossTotal: has(s.packetsLost) && has(s.packetsReceived) ? ratio(s.packetsLost, s.packetsLost + s.packetsReceived) : null,
      lostTotal: s.packetsLost,
      received: s.packetsReceived,
      nack: s.nackCount, nackNow: delta(s, p, 'nackCount'),
      retx: s.retransmittedPacketsReceived, retxNow: delta(s, p, 'retransmittedPacketsReceived'),
      fec: s.fecPacketsReceived, fecDiscarded: s.fecPacketsDiscarded,
      discarded: s.packetsDiscarded, discardedNow: delta(s, p, 'packetsDiscarded'),
      jitterMs: has(s.jitter) ? s.jitter * 1000 : null,
    };
  }

  // Common send-side loss/recovery metrics, including what the receiver reports back.
  function outboundLoss(s, p, ri, rp) {
    const dSent = delta(s, p, 'packetsSent');
    const dRemoteLost = ri ? delta(ri, rp, 'packetsLost') : null;
    const dRetx = delta(s, p, 'retransmittedPacketsSent');
    return {
      sent: s.packetsSent,
      nack: s.nackCount, nackNow: delta(s, p, 'nackCount'),
      retx: s.retransmittedPacketsSent, retxNow: dRetx,
      retxPct: ratio(dRetx, dSent),
      remoteFraction: ri ? ri.fractionLost : null,          // from last RTCP receiver report
      remoteLossNow: dRemoteLost !== null && dSent ? ratio(dRemoteLost, dSent) : null,
      remoteLostTotal: ri ? ri.packetsLost : null,
      remoteLostNow: dRemoteLost,
      remoteJitterMs: ri && has(ri.jitter) ? ri.jitter * 1000 : null,
      remoteRtt: ri && has(ri.roundTripTime) ? ri.roundTripTime * 1000 : null,
    };
  }

  function analyze(e, report) {
    const stats = new Map();
    report.forEach((s) => stats.set(s.id, s));
    const v = {
      state: e.pc.connectionState || e.pc.iceConnectionState,
      rtt: null,
      availOut: null,
      sentVideo: [],
      sentAudio: [],
      recvVideo: [],
      recvAudio: [],
    };

    // RTT + bandwidth estimate from the selected candidate pair.
    let pair = null;
    for (const s of stats.values()) {
      if (s.type === 'transport' && s.selectedCandidatePairId) { pair = stats.get(s.selectedCandidatePairId); break; }
    }
    if (!pair) {
      for (const s of stats.values()) {
        if (s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded') { pair = s; break; }
      }
    }
    if (pair) {
      if (has(pair.currentRoundTripTime)) v.rtt = pair.currentRoundTripTime * 1000;
      if (has(pair.availableOutgoingBitrate)) v.availOut = pair.availableOutgoingBitrate / 1000;
    }

    for (const s of stats.values()) {
      const p = e.prev.get(s.id);
      const codec = s.codecId && stats.get(s.codecId) ? stats.get(s.codecId).mimeType : null;
      const kind = kindOf(s);

      if (s.type === 'outbound-rtp') {
        const ri = s.remoteId ? stats.get(s.remoteId) : null; // remote-inbound-rtp
        const rp = ri ? e.prev.get(ri.id) : null;
        const base = {
          label: s.rid ? `rid ${s.rid}` : `ssrc ${s.ssrc}`,
          codec,
          kbps: kbps(s, p, 'bytesSent'),
          ...outboundLoss(s, p, ri, rp),
        };
        if (kind === 'video') {
          if (s.frameWidth && !e.start.has(s.id)) {
            e.start.set(s.id, { w: s.frameWidth, h: s.frameHeight });
            console.info(`${TAG} pc#${e.id} started SENDING video ${s.frameWidth}x${s.frameHeight}` +
              (s.rid ? ` (rid ${s.rid})` : '') + (codec ? ` ${codec}` : ''));
          }
          v.sentVideo.push({
            ...base,
            w: s.frameWidth, h: s.frameHeight,
            start: e.start.get(s.id) || null,
            fps: s.framesPerSecond,
            limit: s.qualityLimitationReason,
            active: s.active,
            encoder: s.encoderImplementation,
            pli: s.pliCount, pliNow: delta(s, p, 'pliCount'),
            fir: s.firCount,
            keyFrames: s.keyFramesEncoded,
          });
        } else if (kind === 'audio') {
          v.sentAudio.push(base);
        }
      }

      if (s.type === 'inbound-rtp' && kind === 'video') {
        if (s.frameWidth && !e.start.has(s.id)) {
          e.start.set(s.id, { w: s.frameWidth, h: s.frameHeight });
          console.info(`${TAG} pc#${e.id} started RECEIVING video ${s.frameWidth}x${s.frameHeight}` + (codec ? ` ${codec}` : ''));
        }
        const dFreeze = delta(s, p, 'freezeCount');
        if (dFreeze > 0) console.warn(`${TAG} pc#${e.id} video FREEZE (total ${s.freezeCount}, ${(s.totalFreezesDuration || 0).toFixed(2)}s)`);
        v.recvVideo.push({
          label: `ssrc ${s.ssrc}`,
          codec,
          w: s.frameWidth, h: s.frameHeight,
          start: e.start.get(s.id) || null,
          fps: s.framesPerSecond,
          kbps: kbps(s, p, 'bytesReceived'),
          ...inboundLoss(s, p),
          dropped: s.framesDropped,
          droppedNow: delta(s, p, 'framesDropped'),
          framesRecv: s.framesReceived,
          framesDecoded: s.framesDecoded,
          keyFrames: s.keyFramesDecoded,
          pli: s.pliCount, pliNow: delta(s, p, 'pliCount'),
          fir: s.firCount,
          freezes: s.freezeCount,
          freezeSec: s.totalFreezesDuration,
          newFreeze: dFreeze > 0,
          pauses: s.pauseCount,
          decoder: s.decoderImplementation,
        });
      }

      if (s.type === 'inbound-rtp' && kind === 'audio') {
        v.recvAudio.push({
          label: `ssrc ${s.ssrc}`,
          codec,
          kbps: kbps(s, p, 'bytesReceived'),
          ...inboundLoss(s, p),
          concealed: ratio(s.concealedSamples, s.totalSamplesReceived),
          concealedNow: ratio(delta(s, p, 'concealedSamples'), delta(s, p, 'totalSamplesReceived')),
          concealEvents: s.concealmentEvents,
        });
      }
    }

    e.prev = stats;
    return v;
  }

  // ---------- UI ----------
  let host = null, bodyEl = null, collapsed = false, hidden = false;

  const CSS = `
    :host { all: initial; }
    .panel { position: fixed; top: 12px; right: 12px; z-index: 2147483647; width: 360px; max-height: 80vh;
      display: flex; flex-direction: column; background: rgba(14,16,20,.9); color: #e8e8e8;
      font: 11px/1.45 ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
      border: 1px solid rgba(255,255,255,.15); border-radius: 8px; box-shadow: 0 6px 24px rgba(0,0,0,.4); }
    .hdr { display: flex; align-items: center; justify-content: space-between; padding: 6px 8px;
      cursor: move; user-select: none; border-bottom: 1px solid rgba(255,255,255,.1); }
    .title { font-weight: 700; letter-spacing: .02em; }
    button { all: unset; cursor: pointer; padding: 0 6px; font-size: 14px; color: #aaa; }
    button:hover { color: #fff; }
    .body { overflow: auto; padding: 6px 8px 8px; }
    .pc { margin-bottom: 8px; }
    .pch { font-weight: 700; color: #9cd3ff; margin: 2px 0 4px; }
    .sec { color: #888; text-transform: uppercase; font-size: 10px; margin: 6px 0 2px; }
    .sub { color: #6f7680; font-size: 10px; margin: 3px 0 1px; }
    .stream { border-left: 2px solid rgba(255,255,255,.15); padding-left: 6px; margin-bottom: 4px; }
    .row { display: flex; justify-content: space-between; gap: 8px; }
    .k { color: #999; }
    .ok { color: #7ee787; } .warn { color: #f2cc60; } .bad { color: #ff7b72; font-weight: 700; }
    .muted { color: #777; }
    .hint { color: #666; font-size: 10px; padding: 0 8px 6px; }
  `;

  function ensureUI() {
    if (host) { if (!host.isConnected) attach(); return; }
    host = document.createElement('div');
    host.id = 'rtc-stats-overlay-host';
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `<style>${CSS}</style>
      <div class="panel">
        <div class="hdr"><span class="title">RTC stats</span>
          <span><button data-a="min" title="Collapse">–</button><button data-a="close" title="Hide (Alt+Shift+R to show)">×</button></span>
        </div>
        <div class="body"></div>
        <div class="hint">Alt+Shift+R toggle · drag to move · (+n) = last 1s</div>
      </div>`;
    bodyEl = root.querySelector('.body');
    const panel = root.querySelector('.panel');
    const hint = root.querySelector('.hint');

    root.querySelector('[data-a="min"]').addEventListener('click', () => {
      collapsed = !collapsed;
      bodyEl.style.display = hint.style.display = collapsed ? 'none' : '';
    });
    root.querySelector('[data-a="close"]').addEventListener('click', () => setHidden(true));

    // Drag by header.
    const hdr = root.querySelector('.hdr');
    hdr.addEventListener('pointerdown', (ev) => {
      if (ev.target.closest('button')) return;
      const r = panel.getBoundingClientRect();
      const ox = ev.clientX - r.left, oy = ev.clientY - r.top;
      hdr.setPointerCapture(ev.pointerId);
      const move = (m) => {
        panel.style.left = Math.max(0, m.clientX - ox) + 'px';
        panel.style.top = Math.max(0, m.clientY - oy) + 'px';
        panel.style.right = 'auto';
      };
      const up = () => { hdr.removeEventListener('pointermove', move); hdr.removeEventListener('pointerup', up); };
      hdr.addEventListener('pointermove', move);
      hdr.addEventListener('pointerup', up);
    });

    window.addEventListener('keydown', (ev) => {
      if (ev.altKey && ev.shiftKey && ev.code === 'KeyR') setHidden(!hidden);
    }, true);

    attach();
  }

  function setHidden(h) { hidden = h; if (host) host.style.display = h ? 'none' : ''; }

  function attach() {
    const parent = document.documentElement;
    if (parent) parent.appendChild(host);
    else document.addEventListener('readystatechange', attach, { once: true });
  }

  // ---------- rendering ----------
  const esc = (x) => String(x).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const pct = (x) => (has(x) ? (x * 100).toFixed(1) + '%' : '–');
  const num = (x, d = 0) => (has(x) ? Number(x).toFixed(d) : '–');
  const res = (w, h) => (w && h ? `${w}×${h}` : '–');
  const lossCls = (x) => (!has(x) ? 'muted' : x >= 0.05 ? 'bad' : x >= 0.01 ? 'warn' : 'ok');
  const nowCls = (d) => (d > 0 ? 'warn' : '');
  const row = (k, val, cls = '') => `<div class="row"><span class="k">${esc(k)}</span><span class="${cls}">${val}</span></div>`;
  // "total (+delta)" — delta shown only when positive. "n/a" when the browser doesn't report it.
  const cnt = (total, now) => (has(total) ? `${num(total)}${now > 0 ? ` (+${now})` : ''}` : 'n/a');
  const sub = (t) => `<div class="sub">${esc(t)}</div>`;

  function renderOutLoss(s) {
    return sub('loss / recovery') +
      row('remote loss now', `${pct(s.remoteLossNow)}` + (s.remoteLostNow > 0 ? ` (+${s.remoteLostNow} pkts)` : ''), lossCls(s.remoteLossNow)) +
      row('remote loss (RTCP)', `${pct(s.remoteFraction)} · total ${num(s.remoteLostTotal)}`, lossCls(s.remoteFraction)) +
      row('NACKs received', cnt(s.nack, s.nackNow), nowCls(s.nackNow)) +
      row('retransmitted', cnt(s.retx, s.retxNow) + (s.retxPct > 0 ? ` · ${pct(s.retxPct)} of sent` : ''), nowCls(s.retxNow)) +
      row('packets sent', num(s.sent)) +
      row('remote jitter / rtt', `${has(s.remoteJitterMs) ? num(s.remoteJitterMs, 1) + ' ms' : '–'} / ${has(s.remoteRtt) ? num(s.remoteRtt) + ' ms' : '–'}`);
  }

  function renderInLoss(s) {
    return sub('loss / recovery') +
      row('loss now', `${pct(s.lossNow)}` + (s.lostNow > 0 ? ` (+${s.lostNow} pkts)` : ''), lossCls(s.lossNow)) +
      row('loss total', `${pct(s.lossTotal)} (${num(s.lostTotal)} of ${num(s.received)})`, lossCls(s.lossTotal)) +
      row('NACKs sent', cnt(s.nack, s.nackNow), nowCls(s.nackNow)) +
      row('retransmits recv', cnt(s.retx, s.retxNow)) +
      row('FEC recv / discarded', `${has(s.fec) ? num(s.fec) : 'n/a'} / ${has(s.fecDiscarded) ? num(s.fecDiscarded) : 'n/a'}`) +
      row('packets discarded', cnt(s.discarded, s.discardedNow), nowCls(s.discardedNow)) +
      row('jitter', has(s.jitterMs) ? num(s.jitterMs, 1) + ' ms' : '–');
  }

  function renderSentVideo(s) {
    const resChanged = s.start && (s.start.w !== s.w || s.start.h !== s.h);
    return `<div class="stream">
      ${row(s.label, esc(s.codec || ''), 'muted')}
      ${row('frame size', esc(res(s.w, s.h)) + (s.active === false ? ' (inactive)' : ''))}
      ${row('started at', esc(s.start ? res(s.start.w, s.start.h) : '–'), resChanged ? 'warn' : '')}
      ${row('fps / bitrate', `${num(s.fps)} fps · ${num(s.kbps)} kbps`)}
      ${row('limited by', esc(s.limit || '–'), s.limit && s.limit !== 'none' ? 'warn' : 'ok')}
      ${renderOutLoss(s)}
      ${row('PLI / FIR received', `${cnt(s.pli, s.pliNow)} / ${has(s.fir) ? num(s.fir) : 'n/a'}`, nowCls(s.pliNow))}
      ${row('key frames sent', has(s.keyFrames) ? num(s.keyFrames) : 'n/a')}
      ${s.encoder ? row('encoder', esc(s.encoder), 'muted') : ''}
    </div>`;
  }

  function renderSentAudio(s) {
    return `<div class="stream">
      ${row(s.label, esc(s.codec || ''), 'muted')}
      ${row('bitrate', `${num(s.kbps)} kbps`)}
      ${renderOutLoss(s)}
    </div>`;
  }

  function renderRecvVideo(s) {
    return `<div class="stream">
      ${row(s.label, esc(s.codec || ''), 'muted')}
      ${row('frame size', esc(res(s.w, s.h)) + (s.start ? ` <span class="muted">(start ${esc(res(s.start.w, s.start.h))})</span>` : ''))}
      ${row('fps / bitrate', `${num(s.fps)} fps · ${num(s.kbps)} kbps`)}
      ${renderInLoss(s)}
      ${row('PLI / FIR sent', `${cnt(s.pli, s.pliNow)} / ${has(s.fir) ? num(s.fir) : 'n/a'}`, nowCls(s.pliNow))}
      ${sub('frames')}
      ${row('received / decoded', `${num(s.framesRecv)} / ${num(s.framesDecoded)}`)}
      ${row('dropped', cnt(s.dropped, s.droppedNow), nowCls(s.droppedNow))}
      ${row('key frames decoded', has(s.keyFrames) ? num(s.keyFrames) : 'n/a')}
      ${row('freezes', has(s.freezes) ? `${s.freezes} · ${num(s.freezeSec, 2)}s` : 'n/a', s.newFreeze ? 'bad' : s.freezes > 0 ? 'warn' : 'ok')}
      ${row('pauses', has(s.pauses) ? String(s.pauses) : 'n/a')}
      ${s.decoder ? row('decoder', esc(s.decoder), 'muted') : ''}
    </div>`;
  }

  function renderRecvAudio(s) {
    return `<div class="stream">
      ${row(s.label, esc(s.codec || ''), 'muted')}
      ${row('bitrate', `${num(s.kbps)} kbps`)}
      ${renderInLoss(s)}
      ${row('concealed now / total', `${pct(s.concealedNow)} / ${pct(s.concealed)}`, s.concealedNow > 0.05 ? 'bad' : s.concealedNow > 0.01 ? 'warn' : '')}
      ${row('concealment events', has(s.concealEvents) ? num(s.concealEvents) : 'n/a')}
    </div>`;
  }

  function render() {
    if (!host || hidden || collapsed) return;
    if (!host.isConnected) attach();
    if (!conns.length) { bodyEl.innerHTML = '<div class="muted">No active peer connections.</div>'; return; }
    bodyEl.innerHTML = conns.map((e) => {
      const v = e.view;
      const state = e.closedAt ? 'closed' : v ? v.state : 'new';
      let html = `<div class="pc"><div class="pch">pc#${e.id} · ${esc(state)}` +
        `${v && has(v.rtt) ? ` · rtt ${num(v.rtt)} ms` : ''}` +
        `${v && has(v.availOut) ? ` · est ${num(v.availOut)} kbps` : ''}</div>`;
      if (e.error) html += `<div class="bad">getStats error: ${esc(e.error)}</div>`;
      if (v) {
        if (v.sentVideo.length) html += `<div class="sec">Sending video</div>` + v.sentVideo.map(renderSentVideo).join('');
        if (v.sentAudio.length) html += `<div class="sec">Sending audio</div>` + v.sentAudio.map(renderSentAudio).join('');
        if (v.recvVideo.length) html += `<div class="sec">Receiving video</div>` + v.recvVideo.map(renderRecvVideo).join('');
        if (v.recvAudio.length) html += `<div class="sec">Receiving audio</div>` + v.recvAudio.map(renderRecvAudio).join('');
        if (!v.sentVideo.length && !v.sentAudio.length && !v.recvVideo.length && !v.recvAudio.length) {
          html += `<div class="muted">No media streams yet.</div>`;
        }
      }
      return html + '</div>';
    }).join('');
  }
})();
