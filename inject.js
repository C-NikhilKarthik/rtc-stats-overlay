// RTC Stats Overlay — runs in the page's MAIN world at document_start, in every frame, so it can wrap
// RTCPeerConnection, RTCDataChannel and WebSocket before the page's own scripts use them.
//
// One panel per tab: a frame inside an iframe (a chat widget, say) sends what it sees to the top frame, which draws
// the panel over the whole page. If the top frame does not answer (it never ran this script), the iframe draws its
// own panel instead.
(() => {
  'use strict';
  if (window.__rtcStatsOverlayInstalled) return;
  window.__rtcStatsOverlayInstalled = true;

  const NativePC = window.RTCPeerConnection;
  const NativeWS = window.WebSocket;
  const TAG = '[RTC Stats]';
  const CHANNEL = '__rtcStatsOverlay';

  let IS_TOP = true;
  try { IS_TOP = window === window.top; } catch { IS_TOP = false; }
  const FRAME = IS_TOP ? 'page' : `iframe ${location.hostname || '(blank)'}`;

  const STATS_MS = 1000;          // full getStats for the Summary and Details tabs
  const LEVEL_MS = 100;           // audio levels: when the avatar starts talking, when you stop
  const CLOSED_LINGER_MS = 15000;
  const MAX_EVENTS = 600;
  const MAX_TURNS = 30;
  const WS_BUFFER = 60;           // socket messages kept before any WebRTC starts (the call's setup)
  const MAX_TEXT = 64 * 1024;     // longest message text scanned for JSON
  const VOICE_ON = 0.02;          // audioLevel (0..1) above which someone is talking
  const AVATAR_HANG_MS = 500;     // quiet this long = the avatar stopped
  const MIC_HANG_MS = 700;        // quiet this long = you stopped
  const TURN_GIVE_UP_MS = 60000;

  // ======================================================================================
  // Events: everything the timeline shows. {id, t, frame, src, dir, name, data, bytes}
  //   src: 'room' (LiveKit data channel), 'socket' (WebSocket), 'measured' (audio/video seen by this tool)
  //   dir: 'out' (this tab sent it), 'in' (it arrived), '' (measured)
  // ======================================================================================
  let nextEventId = 1;
  const nowMs = () => performance.timeOrigin + performance.now();

  // ---------- JSON inside a message ----------
  // LiveKit wraps each data message in a protobuf packet; the JSON the app sent is inside it as UTF-8. So the text
  // is searched for its first complete {...} object instead of parsed whole.
  function closingBrace(text, start) {
    let depth = 0, inStr = false, esc = false;
    for (let i = start; i < text.length; i++) {
      const c = text[i];
      if (inStr) {
        if (esc) esc = false;
        else if (c === '\\') esc = true;
        else if (c === '"') inStr = false;
      } else if (c === '"') inStr = true;
      else if (c === '{') depth++;
      else if (c === '}' && --depth === 0) return i;
    }
    return -1;
  }

  function jsonIn(text) {
    if (!text) return null;
    if (text.length > MAX_TEXT) text = text.slice(0, MAX_TEXT);
    let start = text.indexOf('{');
    for (let tries = 0; start >= 0 && tries < 4; tries++) {
      const end = closingBrace(text, start);
      if (end > start) {
        try {
          const obj = JSON.parse(text.slice(start, end + 1));
          if (obj && typeof obj === 'object' && !Array.isArray(obj)) return obj;
        } catch { /* not this one */ }
      }
      start = text.indexOf('{', start + 1);
    }
    return null;
  }

  const decoder = new TextDecoder('utf-8', { fatal: false });

  // A message's text (sync), or a Promise of it (Blob), or null (not text-like).
  function textOf(data) {
    if (typeof data === 'string') return data;
    if (data instanceof ArrayBuffer) return decoder.decode(new Uint8Array(data, 0, Math.min(data.byteLength, MAX_TEXT)));
    if (ArrayBuffer.isView(data)) {
      return decoder.decode(new Uint8Array(data.buffer, data.byteOffset, Math.min(data.byteLength, MAX_TEXT)));
    }
    if (typeof Blob !== 'undefined' && data instanceof Blob) return data.slice(0, MAX_TEXT).text();
    return null;
  }

  const sizeOf = (data) => (typeof data === 'string' ? data.length : data && (data.byteLength ?? data.size)) || 0;

  // Records a message once its JSON is known. Non-JSON messages (LiveKit's own binary signalling, media chunks) are
  // counted, not listed.
  const otherCounts = { room: 0, socket: 0 };
  function recordMessage(src, dir, data, extra) {
    const t = nowMs();
    if (src === 'socket' && !rtcSeen) {
      // no call in this frame yet: keep the text, unparsed (most sites' sockets are not calls)
      if (typeof data === 'string') {
        wsBuffer.push({ t, dir, text: data.slice(0, 8192), bytes: data.length, extra });
        if (wsBuffer.length > WS_BUFFER) wsBuffer.shift();
      }
      return;
    }
    let text;
    try { text = textOf(data); } catch { text = null; }
    const done = (str) => {
      const obj = jsonIn(str);
      if (!obj) { otherCounts[src]++; return; }
      emit({ t, src, dir, name: String(obj.type || obj.command || obj.event || obj.kind || 'message'), data: obj,
        bytes: sizeOf(data), ...extra });
    };
    if (text && typeof text.then === 'function') text.then(done, () => {});
    else done(text);
  }

  // ======================================================================================
  // Hooks
  // ======================================================================================
  const conns = [];          // this frame's peer connections
  let nextPcId = 1;
  let rtcSeen = false;       // this frame has made a peer connection: start sending/drawing

  function track(pc) {
    const entry = { id: nextPcId++, pc, created: nowMs(), prev: new Map(), start: new Map(), closedAt: null,
      view: null, error: null, firstFrame: false };
    conns.push(entry);
    console.info(`${TAG} pc#${entry.id} created (${FRAME})`);
    pc.addEventListener('datachannel', (ev) => hookChannel(ev.channel));
    if (!rtcSeen) {
      rtcSeen = true;
      startOutput();
      for (const m of wsBuffer.splice(0)) {           // the call's setup messages, sent before WebRTC started
        const obj = jsonIn(m.text);
        if (obj) emit({ t: m.t, src: 'socket', dir: m.dir, name: String(obj.type || obj.command || obj.event || 'message'),
          data: obj, bytes: m.bytes, ...m.extra });
      }
    }
    emit({ t: entry.created, src: 'measured', dir: '', name: 'peer_connection', data: { pc: entry.id } });
    ensureLoops();
  }

  // A Proxy keeps prototype identity, so `instanceof`, prototype patches and `class X extends RTCPeerConnection`
  // in the page keep working.
  if (typeof NativePC === 'function') {
    window.RTCPeerConnection = new Proxy(NativePC, {
      construct(target, args, newTarget) {
        const pc = Reflect.construct(target, args, newTarget);
        try { track(pc); } catch (err) { console.error(`${TAG} failed to track connection`, err); }
        return pc;
      },
    });
    if (window.webkitRTCPeerConnection === NativePC) window.webkitRTCPeerConnection = window.RTCPeerConnection;

    const createDC = NativePC.prototype.createDataChannel;
    if (createDC) {
      NativePC.prototype.createDataChannel = function (...args) {
        const ch = createDC.apply(this, args);
        try { hookChannel(ch); } catch { /* never break the page */ }
        return ch;
      };
    }
    const DC = window.RTCDataChannel;
    if (DC && DC.prototype.send) {
      const dcSend = DC.prototype.send;
      DC.prototype.send = function (data) {
        try { recordMessage('room', 'out', data, { channel: this.label }); } catch { /* never break the page */ }
        return dcSend.call(this, data);
      };
    }
  }

  const hooked = new WeakSet();
  function hookChannel(ch) {
    if (!ch || hooked.has(ch)) return;
    hooked.add(ch);
    ch.addEventListener('message', (ev) => {
      try { recordMessage('room', 'in', ev.data, { channel: ch.label }); } catch { /* never break the page */ }
    });
  }

  // WebSockets: kept in a small buffer until this frame makes a peer connection (every site uses sockets; only a
  // call's are worth showing), then shown like the data channel.
  const wsBuffer = [];
  if (typeof NativeWS === 'function') {
    const host = (url) => { try { return new URL(String(url)).host; } catch { return ''; } };
    window.WebSocket = new Proxy(NativeWS, {
      construct(target, args, newTarget) {
        const ws = Reflect.construct(target, args, newTarget);
        try {
          const where = host(args[0]);
          ws.addEventListener('message', (ev) => recordMessage('socket', 'in', ev.data, { host: where }));
          ws.addEventListener('close', (ev) => {
            if (rtcSeen) emit({ t: nowMs(), src: 'socket', dir: 'in', name: 'socket_closed', data: { code: ev.code, reason: ev.reason }, host: where });
          });
        } catch { /* never break the page */ }
        return ws;
      },
    });
    const wsSend = NativeWS.prototype.send;
    NativeWS.prototype.send = function (data) {
      try { recordMessage('socket', 'out', data, { host: host(this.url) }); } catch { /* never break the page */ }
      return wsSend.call(this, data);
    };
  }

  // ======================================================================================
  // Output: draw here (top frame, or an iframe whose top never answered) or send to the top frame.
  // ======================================================================================
  let drawHere = IS_TOP;
  let topAnswered = false;
  let outbox = [];
  let flushTimer = null;

  function emit(ev) {
    ev.id = `${FRAME}#${nextEventId++}`;
    ev.frame = FRAME;
    if (drawHere) store.add(ev);
    else { outbox.push(ev); scheduleFlush(); }
  }

  function scheduleFlush() {
    if (!flushTimer) flushTimer = setTimeout(flush, 150);
  }

  function flush() {
    flushTimer = null;
    if (drawHere) return;
    const events = outbox; outbox = [];
    const stats = conns.map(statsOf);
    try {
      window.top.postMessage({ [CHANNEL]: 'frame', frame: FRAME, events, stats, other: otherCounts }, '*');
    } catch {
      // the top refuses messages: draw here
      for (const ev of events) store.add(ev);
      becomeDrawer();
    }
  }

  function becomeDrawer() {
    if (drawHere) return;
    drawHere = true;
    for (const ev of outbox) store.add(ev);
    outbox = [];
    console.info(`${TAG} the top frame did not answer: drawing the overlay inside ${FRAME}`);
    ensureUI();
  }

  function startOutput() {
    if (drawHere) { ensureUI(); return; }
    scheduleFlush();
    setTimeout(() => { if (!topAnswered) becomeDrawer(); }, 2500);
  }

  window.addEventListener('message', (ev) => {
    const msg = ev.data;
    if (!msg || typeof msg !== 'object' || !msg[CHANNEL]) return;
    if (msg[CHANNEL] === 'ack') { topAnswered = true; return; }
    if (msg[CHANNEL] === 'toggle' && drawHere) { setHidden(!hidden); return; }
    if (msg[CHANNEL] !== 'frame' || !IS_TOP) return;
    try { ev.source && ev.source.postMessage({ [CHANNEL]: 'ack' }, '*'); } catch { /* gone */ }
    remote.set(msg.frame, { stats: msg.stats || [], other: msg.other || {}, at: Date.now() });
    for (const e of msg.events || []) store.add(e);
    if ((msg.stats && msg.stats.length) || (msg.events && msg.events.length)) ensureUI();
    scheduleRender();
  });

  const remote = new Map();   // frame -> {stats, other, at}: what iframes sent the top frame

  // ======================================================================================
  // Store and turns (in the frame that draws)
  // ======================================================================================
  const store = {
    events: [],
    add(ev) {
      this.events.push(ev);
      if (this.events.length > MAX_EVENTS) this.events.splice(0, this.events.length - MAX_EVENTS);
      turns.see(ev);
      scheduleRender();
    },
    clear() { this.events = []; turns.clear(); scheduleRender(); },
  };

  // One "turn" = from the widget's turn command to the avatar's start_speaking.
  //   from:    flush_turn (tap released) / ask (typed) / welcome; the transcript (final) arriving when the widget
  //            sent none (hands-free)
  //   final:   your speech transcribed (final)
  //   text:    the first answer_chunk with text: roughly the LLM's time to first token (answer_start arrives a few ms
  //            after final, before any text, so it is not used)
  //   speaks:  start_speaking: the avatar's time to first frame (TTFF)
  //   heard:   the avatar's audio measured in this tab, shown beside it
  const turns = {
    list: [],
    cur: null,
    clear() { this.list = []; this.cur = null; },
    open(kind, t, via) {
      this.close('replaced');
      this.cur = { kind, via, at: t, from: t, fromLabel: via, final: null, text: null, speakMsg: null, heard: null,
        outcome: '' };
      this.list.push(this.cur);
      if (this.list.length > MAX_TURNS) this.list.shift();
    },
    close(outcome) {
      if (this.cur && !this.cur.outcome) this.cur.outcome = outcome;
      this.cur = null;
    },
    see(ev) {
      const n = ev.name, t = ev.t, out = ev.dir === 'out';
      const cur = this.cur;
      if (cur && t - cur.at > TURN_GIVE_UP_MS) this.close('no reply');
      if (ev.src === 'measured') {
        if (n === 'avatar_voice_start' && this.cur && this.cur.heard === null && t >= this.cur.at - 50) {
          this.cur.heard = t;
        }
        return;
      }
      if (out && (n === 'flush_turn' || n === 'ask')) return this.open(n === 'ask' ? 'typed' : 'tap', t, n);
      if (out && (n === 'welcome' || n === 'start_tta')) return this.open(n === 'welcome' ? 'greeting' : 'text', t, n);
      if (out && (n === 'interrupt' || n === 'transition_to_neutral')) return this.close('you interrupted');
      if (ev.dir !== 'in') return;
      if (n === 'final') {
        if (this.cur && this.cur.final === null && this.cur.text === null) this.cur.final = t;
        else { this.open('voice', t, 'transcript'); this.cur.final = t; }
        return;
      }
      if (!this.cur) return;
      if (n === 'answer_chunk' && this.cur.text === null && ev.data && ev.data.text) this.cur.text = t;
      if (n === 'start_speaking' && this.cur.speakMsg === null) {
        this.cur.speakMsg = t;
        this.cur.outcome = 'answered';
      }
      if (this.cur.outcome) return;   // answered: later dropped / error belong to no turn
      if (n === 'dropped') this.close('not heard (dropped)');
      if (n === 'error') this.close('error');
    },
  };

  const since = (turn, t) => (t === null || t === undefined ? null : Math.max(0, t - turn.from));
  const turnSpeaks = (turn) => since(turn, turn.speakMsg);

  // ======================================================================================
  // Measuring: getStats every second; audio levels every 100 ms
  // ======================================================================================
  let statsTimer = null, levelTimer = null, polling = false, levelBusy = false;

  function ensureLoops() {
    if (!statsTimer) statsTimer = setInterval(pollStats, STATS_MS);
    if (!levelTimer) levelTimer = setInterval(pollLevels, LEVEL_MS);
  }

  const isClosed = (pc) => pc.connectionState === 'closed' || pc.signalingState === 'closed';

  async function pollStats() {
    if (polling) return;
    polling = true;
    try {
      const now = nowMs();
      for (let i = conns.length - 1; i >= 0; i--) {
        const e = conns[i];
        if (isClosed(e.pc)) {
          if (!e.closedAt) { e.closedAt = now; console.info(`${TAG} pc#${e.id} closed`); }
          if (now - e.closedAt > CLOSED_LINGER_MS) conns.splice(i, 1);
          continue;
        }
        try { e.view = analyze(e, await e.pc.getStats()); e.error = null; }
        catch (err) { e.error = String((err && err.message) || err); }
      }
      if (!conns.length) {
        clearInterval(statsTimer); clearInterval(levelTimer); statsTimer = levelTimer = null;
      }
      if (drawHere) scheduleRender(); else scheduleFlush();
    } finally {
      polling = false;
    }
  }

  // Voice on/off with a hang time, so a pause between words is not an end. Reports the last loud moment as the end.
  function voice(name, hangMs) {
    return { name, hangMs, on: false, lastLoud: 0,
      update(level, t) {
        if (level >= VOICE_ON) {
          this.lastLoud = t;
          if (!this.on) { this.on = true; emit({ t, src: 'measured', dir: '', name: `${this.name}_start`, data: { level: +level.toFixed(3) } }); }
        } else if (this.on && t - this.lastLoud > this.hangMs) {
          this.on = false;
          emit({ t: this.lastLoud, src: 'measured', dir: '', name: `${this.name}_end`, data: null });
        }
      } };
  }
  // The mic's level over the last poll, from its energy counters: media-source audioLevel is smoothed and lags the
  // end of speech by ~0.4 s, which would shorten every latency by as much.
  const micPrev = new Map();
  // The mic itself, read by a Web Audio analyser (not connected to the speakers): exact to the poll. null while the
  // page's audio is not allowed to run yet (no click on the page so far); the stats above are used then.
  let audioCtx = null;
  const analysers = new Map();   // track id -> {node, buf}
  function analyserLevel(trackObj) {
    try {
      if (!audioCtx) audioCtx = new AudioContext();
      if (audioCtx.state !== 'running') { audioCtx.resume().catch(() => {}); return null; }
      let a = analysers.get(trackObj.id);
      if (!a) {
        const node = audioCtx.createAnalyser();
        node.fftSize = 2048;
        audioCtx.createMediaStreamSource(new MediaStream([trackObj])).connect(node);
        a = { node, buf: new Float32Array(node.fftSize) };
        analysers.set(trackObj.id, a);
      }
      a.node.getFloatTimeDomainData(a.buf);
      let sum = 0;
      for (const x of a.buf) sum += x * x;
      return Math.sqrt(sum / a.buf.length);
    } catch { return null; }
  }
  function micLevel(st) {
    const prev = micPrev.get(st.id);
    micPrev.set(st.id, st);
    if (prev && has(st.totalAudioEnergy) && has(prev.totalAudioEnergy)) {
      const dur = st.totalSamplesDuration - prev.totalSamplesDuration;
      if (dur > 0) return Math.sqrt(Math.max(0, st.totalAudioEnergy - prev.totalAudioEnergy) / dur);
    }
    return typeof st.audioLevel === 'number' ? st.audioLevel : 0;
  }
  const avatarVoice = voice('avatar_voice', AVATAR_HANG_MS);
  const micVoice = voice('mic_voice', MIC_HANG_MS);

  async function pollLevels() {
    if (levelBusy) return;
    levelBusy = true;
    try {
      const t = nowMs();
      let heard = 0, mic = null;
      for (const e of conns) {
        if (e.closedAt) continue;
        for (const r of e.pc.getReceivers()) {
          const kind = r.track && r.track.kind;
          if (kind === 'audio' && r.getSynchronizationSources) {
            for (const s of r.getSynchronizationSources()) {
              if (t - s.timestamp < 500 && typeof s.audioLevel === 'number') heard = Math.max(heard, s.audioLevel);
            }
          } else if (kind === 'video' && !e.firstFrame) {
            const rep = await r.getStats();
            rep.forEach((s) => {
              if (!e.firstFrame && s.type === 'inbound-rtp' && s.framesDecoded > 0) {
                e.firstFrame = true;
                emit({ t: nowMs(), src: 'measured', dir: '', name: 'first_video_frame',
                  data: { pc: e.id, after_ms: Math.round(nowMs() - e.created), size: `${s.frameWidth}x${s.frameHeight}` } });
              }
            });
          }
        }
        for (const s of e.pc.getSenders()) {
          if (!s.track || s.track.kind !== 'audio' || s.track.readyState !== 'live') continue;
          let level = analyserLevel(s.track);
          if (level === null) {
            const rep = await s.getStats();
            rep.forEach((st) => { if (st.type === 'media-source') level = Math.max(level || 0, micLevel(st)); });
          }
          if (!s.track.enabled || s.track.muted) level = 0;
          if (level !== null) mic = Math.max(mic || 0, level);
        }
      }
      avatarVoice.update(heard, t);
      if (mic !== null) micVoice.update(mic, t);
    } catch { /* a connection closing mid-poll */ }
    finally { levelBusy = false; }
  }

  // ---------- the full stats (Details tab), as before ----------
  const has = (v) => v !== undefined && v !== null;
  const delta = (s, p, k) => (p && has(s[k]) && has(p[k]) ? s[k] - p[k] : null);
  const kindOf = (s) => s.kind || s.mediaType;
  const ratio = (a, b) => (has(a) && has(b) && b > 0 ? Math.max(0, a) / b : null);

  function kbps(s, p, key) {
    const d = delta(s, p, key);
    const dt = p ? s.timestamp - p.timestamp : 0;
    return d !== null && dt > 0 ? (8 * d) / dt : null;
  }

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

  function outboundLoss(s, p, ri, rp) {
    const dSent = delta(s, p, 'packetsSent');
    const dRemoteLost = ri ? delta(ri, rp, 'packetsLost') : null;
    const dRetx = delta(s, p, 'retransmittedPacketsSent');
    return {
      sent: s.packetsSent,
      nack: s.nackCount, nackNow: delta(s, p, 'nackCount'),
      retx: s.retransmittedPacketsSent, retxNow: dRetx,
      retxPct: ratio(dRetx, dSent),
      remoteFraction: ri ? ri.fractionLost : null,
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
    const v = { state: e.pc.connectionState || e.pc.iceConnectionState, rtt: null, availOut: null,
      sentVideo: [], sentAudio: [], recvVideo: [], recvAudio: [] };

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
        const ri = s.remoteId ? stats.get(s.remoteId) : null;
        const rp = ri ? e.prev.get(ri.id) : null;
        const base = { label: s.rid ? `rid ${s.rid}` : `ssrc ${s.ssrc}`, codec, kbps: kbps(s, p, 'bytesSent'),
          ...outboundLoss(s, p, ri, rp) };
        if (kind === 'video') {
          if (s.frameWidth && !e.start.has(s.id)) e.start.set(s.id, { w: s.frameWidth, h: s.frameHeight });
          v.sentVideo.push({ ...base, w: s.frameWidth, h: s.frameHeight, start: e.start.get(s.id) || null,
            fps: s.framesPerSecond, limit: s.qualityLimitationReason, active: s.active, encoder: s.encoderImplementation,
            pli: s.pliCount, pliNow: delta(s, p, 'pliCount'), fir: s.firCount, keyFrames: s.keyFramesEncoded });
        } else if (kind === 'audio') {
          v.sentAudio.push(base);
        }
      }

      if (s.type === 'inbound-rtp' && kind === 'video') {
        if (s.frameWidth && !e.start.has(s.id)) e.start.set(s.id, { w: s.frameWidth, h: s.frameHeight });
        const dFreeze = delta(s, p, 'freezeCount');
        if (dFreeze > 0) {
          console.warn(`${TAG} pc#${e.id} video FREEZE (total ${s.freezeCount}, ${(s.totalFreezesDuration || 0).toFixed(2)}s)`);
          emit({ t: nowMs(), src: 'measured', dir: '', name: 'video_freeze',
            data: { pc: e.id, total: s.freezeCount, seconds: +(s.totalFreezesDuration || 0).toFixed(2) } });
        }
        v.recvVideo.push({ label: `ssrc ${s.ssrc}`, codec, w: s.frameWidth, h: s.frameHeight,
          start: e.start.get(s.id) || null, fps: s.framesPerSecond, kbps: kbps(s, p, 'bytesReceived'),
          ...inboundLoss(s, p), dropped: s.framesDropped, droppedNow: delta(s, p, 'framesDropped'),
          framesRecv: s.framesReceived, framesDecoded: s.framesDecoded, keyFrames: s.keyFramesDecoded,
          pli: s.pliCount, pliNow: delta(s, p, 'pliCount'), fir: s.firCount, freezes: s.freezeCount,
          freezeSec: s.totalFreezesDuration, newFreeze: dFreeze > 0, pauses: s.pauseCount,
          decoder: s.decoderImplementation });
      }

      if (s.type === 'inbound-rtp' && kind === 'audio') {
        v.recvAudio.push({ label: `ssrc ${s.ssrc}`, codec, kbps: kbps(s, p, 'bytesReceived'), ...inboundLoss(s, p),
          concealed: ratio(s.concealedSamples, s.totalSamplesReceived),
          concealedNow: ratio(delta(s, p, 'concealedSamples'), delta(s, p, 'totalSamplesReceived')),
          concealEvents: s.concealmentEvents });
      }
    }
    e.prev = stats;
    return v;
  }

  // What a connection looks like to the panel (also what an iframe sends the top frame).
  const statsOf = (e) => ({ id: e.id, frame: FRAME, closed: !!e.closedAt, view: e.view, error: e.error });

  function allStats() {
    const out = conns.map(statsOf);
    const stale = Date.now() - 10000;
    for (const [frame, r] of remote) {
      if (r.at < stale) { remote.delete(frame); continue; }
      out.push(...r.stats);
    }
    return out;
  }

  // ======================================================================================
  // Plain-language health (Summary tab)
  // ======================================================================================
  function health(list) {
    const live = list.filter((c) => c.view && !c.closed);
    const rv = live.flatMap((c) => c.view.recvVideo);
    const ra = live.flatMap((c) => c.view.recvAudio);
    const sa = live.flatMap((c) => c.view.sentAudio);
    const rtts = live.map((c) => c.view.rtt).filter(has);
    const rtt = rtts.length ? Math.max(...rtts) : null;
    const lossNow = Math.max(0, ...rv.map((s) => s.lossNow || 0), ...ra.map((s) => s.lossNow || 0));
    const recent = nowMs() - 30000;
    const freezes30s = store.events.filter((e) => e.name === 'video_freeze' && e.t >= recent).length;
    const lines = [];
    let worst = 0;   // 0 good, 1 fair, 2 poor
    const mark = (level) => { worst = Math.max(worst, level); return ['ok', 'warn', 'bad'][level]; };

    if (rv.length) {
      const s = rv[0];
      const freezes = s.freezes || 0;
      const fps = s.fps || 0;
      const level = freezes30s > 1 || fps < 12 ? 2 : freezes30s || fps < 20 ? 1 : 0;
      lines.push({ k: 'Avatar video', cls: mark(level),
        v: `${res(s.w, s.h)} · ${num(fps)} fps · ${freezes ? `${freezes} freeze${freezes > 1 ? 's' : ''} (${num(s.freezeSec, 1)} s)` : 'no freezes'}` });
    } else {
      lines.push({ k: 'Avatar video', cls: 'muted', v: 'not receiving yet' });
    }
    if (ra.length) {
      const c = ra[0].concealedNow || 0;
      const level = c > 0.05 ? 2 : c > 0.01 ? 1 : 0;
      lines.push({ k: 'Avatar audio', cls: mark(level), v: level ? `choppy (${pct(c)} filled in)` : 'clear' });
    }
    if (sa.length) {
      const s = sa[0];
      const loss = s.remoteLossNow || 0;
      const level = loss > 0.05 ? 2 : loss > 0.01 ? 1 : 0;
      lines.push({ k: 'Your mic (upload)', cls: mark(level), v: level ? `${pct(loss)} lost on the way` : 'sending fine' });
    }
    if (live.length) {
      const level = lossNow > 0.05 || (rtt !== null && rtt > 400) ? 2 : lossNow > 0.01 || (rtt !== null && rtt > 200) ? 1 : 0;
      lines.push({ k: 'Network', cls: mark(level), v: `${rtt !== null ? `${num(rtt)} ms round trip` : 'round trip –'} · ${pct(lossNow)} loss` });
    }
    const overall = !live.length ? { cls: 'muted', text: 'No call' } :
      [{ cls: 'ok', text: 'Good' }, { cls: 'warn', text: 'Fair' }, { cls: 'bad', text: 'Poor' }][worst];
    return { lines, overall };
  }

  // ======================================================================================
  // UI
  // ======================================================================================
  let host = null, root = null, panel = null, bodyEl = null, pillEl = null;
  let collapsed = false, hidden = false, tab = 'summary', showAll = false, paused = false;
  const expanded = new Set();

  const CSS = `
    :host { all: initial; }
    * { box-sizing: border-box; }
    .panel { position: fixed; top: 16px; right: 16px; z-index: 2147483647; width: 400px; max-height: 82vh;
      display: flex; flex-direction: column; background: #15171c; color: #e6e8eb;
      font: 12px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      border: 1px solid #2a2e36; border-radius: 12px; box-shadow: 0 12px 40px rgba(0,0,0,.45); overflow: hidden; }
    .hdr { display: flex; align-items: center; gap: 8px; padding: 9px 10px 9px 14px; cursor: move; user-select: none;
      background: #1b1e24; border-bottom: 1px solid #262a31; }
    .title { font-weight: 600; font-size: 13px; flex: 1; }
    .pill { font-size: 11px; font-weight: 600; padding: 2px 9px; border-radius: 999px; background: #262a31; }
    .pill.ok { background: rgba(63,185,80,.16); color: #56d364; }
    .pill.warn { background: rgba(210,153,34,.18); color: #e3b341; }
    .pill.bad { background: rgba(248,81,73,.18); color: #ff7b72; }
    .pill.muted { color: #8b949e; }
    .iconbtn { all: unset; cursor: pointer; width: 22px; height: 22px; display: grid; place-items: center;
      border-radius: 6px; color: #8b949e; font-size: 15px; }
    .iconbtn:hover { background: #262a31; color: #fff; }
    .tabs { display: flex; gap: 4px; padding: 8px 10px 0; background: #1b1e24; }
    .tab { all: unset; cursor: pointer; padding: 6px 12px; border-radius: 8px 8px 0 0; color: #8b949e; font-weight: 500; }
    .tab:hover { color: #e6e8eb; }
    .tab.on { background: #15171c; color: #fff; }
    .body { overflow: auto; padding: 12px 14px 14px; flex: 1; }
    .card { background: #1b1e24; border: 1px solid #262a31; border-radius: 10px; padding: 10px 12px; margin-bottom: 10px; }
    .card h3 { margin: 0 0 8px; font-size: 11px; font-weight: 600; color: #8b949e; text-transform: uppercase; letter-spacing: .05em; }
    .line { display: flex; align-items: baseline; gap: 8px; padding: 3px 0; }
    .line .k { color: #9aa4af; flex: 0 0 auto; }
    .line .v { margin-left: auto; text-align: right; font-variant-numeric: tabular-nums; }
    .dot { width: 8px; height: 8px; border-radius: 50%; flex: 0 0 auto; align-self: center; background: #484f58; }
    .dot.ok { background: #3fb950; } .dot.warn { background: #d29922; } .dot.bad { background: #f85149; }
    .big { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; }
    .metric { background: #15171c; border-radius: 8px; padding: 8px; text-align: center; }
    .metric .n { font-size: 18px; font-weight: 600; font-variant-numeric: tabular-nums; }
    .metric .l { color: #8b949e; font-size: 10.5px; margin-top: 2px; line-height: 1.3; }
    .note { color: #6e7681; font-size: 11px; margin-top: 6px; }
    table { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums; }
    th { text-align: right; color: #6e7681; font-weight: 500; font-size: 10.5px; padding: 2px 4px; }
    th:first-child, td:first-child { text-align: left; }
    td { text-align: right; padding: 3px 4px; border-top: 1px solid #22262d; }
    .ok { color: #56d364; } .warn { color: #e3b341; } .bad { color: #ff7b72; } .muted { color: #6e7681; }
    .bar { display: flex; gap: 6px; align-items: center; margin-bottom: 8px; flex-wrap: wrap; }
    .btn { all: unset; cursor: pointer; padding: 4px 10px; border-radius: 6px; background: #21262d; color: #c9d1d9;
      border: 1px solid #30363d; font-size: 11px; }
    .btn:hover { background: #30363d; }
    .btn.on { background: #1f6feb33; border-color: #1f6feb; color: #79c0ff; }
    .ev { display: grid; grid-template-columns: 74px 18px 1fr; gap: 6px; padding: 4px 6px; border-radius: 6px; cursor: pointer; }
    .ev:hover { background: #1b1e24; }
    .ev .t { color: #6e7681; font-variant-numeric: tabular-nums; font-family: ui-monospace, Menlo, monospace; font-size: 11px; }
    .ev .d { text-align: center; }
    .d.out { color: #79c0ff; } .d.in { color: #d2a8ff; } .d.m { color: #56d364; }
    .ev .nm { font-weight: 600; }
    .ev .what { color: #9aa4af; }
    .ev .pv { color: #6e7681; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .ev.key { background: rgba(56,139,253,.07); }
    .gap { color: #e3b341; font-size: 10.5px; margin-left: 4px; }
    pre { margin: 4px 0 6px 98px; padding: 6px 8px; background: #0d1117; border-radius: 6px; white-space: pre-wrap;
      word-break: break-all; font: 11px/1.4 ui-monospace, Menlo, monospace; color: #c9d1d9; max-height: 220px; overflow: auto; }
    .legend { color: #6e7681; font-size: 10.5px; margin-top: 8px; }
    .mono { font-family: ui-monospace, Menlo, monospace; font-size: 11px; }
    .pch { font-weight: 600; color: #79c0ff; margin: 4px 0; }
    .sec { color: #8b949e; text-transform: uppercase; font-size: 10px; margin: 8px 0 2px; letter-spacing: .05em; }
    .sub { color: #6e7681; font-size: 10px; margin: 4px 0 1px; }
    .stream { border-left: 2px solid #30363d; padding-left: 8px; margin-bottom: 6px; }
    .row { display: flex; justify-content: space-between; gap: 8px; font-family: ui-monospace, Menlo, monospace; font-size: 11px; }
    .row .k { color: #8b949e; }
    .foot { color: #6e7681; font-size: 10.5px; padding: 6px 14px 8px; border-top: 1px solid #262a31; }
  `;

  function ensureUI() {
    if (!drawHere) return;
    if (host) { if (!host.isConnected) attach(); return; }
    host = document.createElement('div');
    host.id = 'rtc-stats-overlay-host';
    root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `<style>${CSS}</style>
      <div class="panel">
        <div class="hdr"><span class="title">Call monitor</span><span class="pill muted">No call</span>
          <button class="iconbtn" data-a="min" title="Collapse">–</button>
          <button class="iconbtn" data-a="close" title="Hide (Alt+Shift+R shows it again)">×</button></div>
        <div class="tabs">
          <button class="tab on" data-tab="summary">Summary</button>
          <button class="tab" data-tab="timeline">Timeline</button>
          <button class="tab" data-tab="details">Details</button>
        </div>
        <div class="body"></div>
        <div class="foot">Drag the header to move · Alt+Shift+R hides / shows</div>
      </div>`;
    panel = root.querySelector('.panel');
    bodyEl = root.querySelector('.body');
    pillEl = root.querySelector('.pill');
    const tabsEl = root.querySelector('.tabs'), foot = root.querySelector('.foot');

    root.querySelector('[data-a="min"]').addEventListener('click', () => {
      collapsed = !collapsed;
      bodyEl.style.display = tabsEl.style.display = foot.style.display = collapsed ? 'none' : '';
      if (!collapsed) render();
    });
    root.querySelector('[data-a="close"]').addEventListener('click', () => setHidden(true));
    tabsEl.addEventListener('click', (ev) => {
      const b = ev.target.closest('[data-tab]');
      if (!b) return;
      tab = b.dataset.tab;
      for (const x of tabsEl.querySelectorAll('.tab')) x.classList.toggle('on', x === b);
      bodyEl.scrollTop = 0;
      render(true);
    });
    bodyEl.addEventListener('click', onBodyClick);

    const hdr = root.querySelector('.hdr');
    hdr.addEventListener('pointerdown', (ev) => {
      if (ev.target.closest('button')) return;
      const r = panel.getBoundingClientRect();
      const ox = ev.clientX - r.left, oy = ev.clientY - r.top;
      hdr.setPointerCapture(ev.pointerId);
      const move = (m) => place(m.clientX - ox, m.clientY - oy);
      const up = () => { hdr.removeEventListener('pointermove', move); hdr.removeEventListener('pointerup', up); };
      hdr.addEventListener('pointermove', move);
      hdr.addEventListener('pointerup', up);
    });
    window.addEventListener('resize', () => {
      const r = panel.getBoundingClientRect();
      if (panel.style.left) place(r.left, r.top);
    });
    attach();
    render(true);
  }

  // Keeps the panel inside the window.
  function place(x, y) {
    const r = panel.getBoundingClientRect();
    panel.style.left = Math.min(Math.max(0, x), Math.max(0, window.innerWidth - r.width)) + 'px';
    panel.style.top = Math.min(Math.max(0, y), Math.max(0, window.innerHeight - 40)) + 'px';
    panel.style.right = 'auto';
  }

  window.addEventListener('keydown', (ev) => {
    if (!(ev.altKey && ev.shiftKey && ev.code === 'KeyR')) return;
    if (drawHere) setHidden(!hidden);
    else { try { window.top.postMessage({ [CHANNEL]: 'toggle' }, '*'); } catch { /* top gone */ } }
  }, true);

  function setHidden(h) { hidden = h; if (host) host.style.display = h ? 'none' : ''; if (!h) render(true); }

  function attach() {
    const parent = document.documentElement;
    if (parent) parent.appendChild(host);
    else document.addEventListener('readystatechange', attach, { once: true });
  }

  let renderTimer = null;
  function scheduleRender() {
    if (!renderTimer && drawHere) renderTimer = setTimeout(() => { renderTimer = null; render(); }, 200);
  }

  // ---------- formatting ----------
  const esc = (x) => String(x).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const pct = (x) => (has(x) ? (x * 100).toFixed(1) + '%' : '–');
  const num = (x, d = 0) => (has(x) ? Number(x).toFixed(d) : '–');
  const res = (w, h) => (w && h ? `${w}×${h}` : '–');
  const ms = (x) => (has(x) ? (x >= 10000 ? `${(x / 1000).toFixed(1)} s` : `${Math.round(x)} ms`) : '–');
  const clock = (t) => { const d = new Date(t); return d.toTimeString().slice(0, 8) + '.' + String(d.getMilliseconds()).padStart(3, '0'); };
  const median = (xs) => { const s = xs.filter(has).sort((a, b) => a - b); return s.length ? s[Math.floor((s.length - 1) / 2)] : null; };
  const latencyCls = (x, good, fair) => (!has(x) ? 'muted' : x <= good ? 'ok' : x <= fair ? 'warn' : 'bad');

  // ---------- what each message means, for people who do not know the protocol ----------
  const MEANING = {
    // widget -> avatar
    connected: 'Widget joined the call', ask: 'Typed question sent', flush_turn: 'You finished talking (tap released)',
    welcome: 'Greeting asked for', start_tta: 'Text sent for the avatar to say', tta_chunk: 'More text to say',
    interrupt: 'You interrupted', transition_to_neutral: 'You interrupted', mic_muted: 'Mic muted', mic_unmuted: 'Mic on',
    language_switch: 'Language changed', request_end: 'Asked to end the call', tool_result: 'Tool result sent',
    reminder_start: 'Reminder timer started', reminder_stop: 'Reminder timer stopped', ping: 'Keep-alive', pong: 'Keep-alive',
    // avatar -> widget
    ready: 'Avatar ready', partial: 'Hearing you…', user_transcript: 'Your words (so far)', final: 'Your speech understood',
    dropped: 'Your speech was ignored', answer_start: 'Answer started', answer_chunk: 'Answer text',
    answer_done: 'Answer text complete', start_speaking: 'Avatar starts speaking', stop_tta: 'Avatar stopped speaking',
    done: 'Reply finished', inactivity_reminder: 'Inactivity reminder', session_timeout: 'Call timed out',
    client_tool_call: 'Tool call', images: 'Images shown', visual: 'Visual shown', profiling: 'Timing report',
    error: 'Error', bye: 'Call ended by server', ended: 'Call ended', el_error: 'Voice provider error',
    // the agent's own status (duplex)
    vad: 'Server voice detection', turn: 'Server: your turn is complete', turn_end: 'Server: turn ended',
    stop: 'Server cut the reply', state: 'Agent state', open: 'Agent connected', waiting: 'Waiting for the avatar',
    welcome_skipped: 'Greeting skipped',
    // call setup socket
    start: 'Call requested', starting: 'Call starting', live: 'Call live', room: 'Room details received',
    joined: 'Joined the room', socket_closed: 'Setup socket closed',
    // measured here
    peer_connection: 'Connection created', first_video_frame: 'First video frame shown',
    avatar_voice_start: 'Avatar audio heard', avatar_voice_end: 'Avatar audio stopped',
    mic_voice_start: 'You started talking (mic)', mic_voice_end: 'You stopped talking (mic)',
    video_freeze: 'Video froze',
  };
  // The setup socket reuses a few names with another meaning.
  function meaningOf(ev) {
    if (ev.src === 'socket' && ev.name === 'done') return 'Setup finished';
    if (ev.src === 'socket' && ev.name === 'ready') return 'Avatar ready to join';
    if (ev.name === 'vad' && ev.data && typeof ev.data.speaking === 'boolean') {
      return ev.data.speaking ? 'Server heard you start talking' : 'Server heard you stop talking';
    }
    return MEANING[ev.name] || '';
  }
  // Shown with "Show all" only: frequent, rarely what anyone is looking for.
  const NOISY = new Set(['ping', 'pong', 'partial', 'user_transcript', 'tta_chunk', 'playback_progress', 'amplitude',
    'stt_token', 'profiling', 'state', 'turn_end', 'reminder_start', 'reminder_stop']);
  // Highlighted: the moments a latency is measured between.
  const KEY = new Set(['flush_turn', 'ask', 'welcome', 'final', 'start_speaking', 'avatar_voice_start',
    'mic_voice_end', 'first_video_frame', 'interrupt', 'error', 'video_freeze']);

  function preview(d) {
    if (!d) return '';
    const parts = [];
    for (const k of ['text', 'question', 'tta', 'reason', 'code', 'message', 'error', 'language', 'after_ms', 'size']) {
      if (!has(d[k]) || d[k] === '') continue;
      if (k === 'after_ms') parts.push(`after ${d[k]} ms`);
      else if (k === 'size') parts.push(`size ${Array.isArray(d[k]) ? d[k].join('×') : d[k]}`);
      else parts.push(typeof d[k] === 'object' ? JSON.stringify(d[k]) : String(d[k]));
    }
    return parts.join(' · ').slice(0, 140);
  }

  // Each answer's text arrives in many answer_chunks: only the first of each reply is kept out of "noise".
  function isNoise(ev, seenChunk) {
    if (NOISY.has(ev.name)) return true;
    if (ev.name === 'answer_chunk') {
      const key = (ev.data && ev.data.request_id) || '?';
      if (seenChunk.has(key)) return true;
      seenChunk.add(key);
    }
    return false;
  }

  // ---------- tabs ----------
  function renderSummary(h) {
    let html = `<div class="card"><h3>Call quality</h3>` +
      (h.lines.length ? h.lines.map((l) => `<div class="line"><span class="dot ${l.cls}"></span><span class="k">${esc(l.k)}</span>` +
        `<span class="v ${l.cls === 'muted' ? 'muted' : ''}">${esc(l.v)}</span></div>`).join('') : '<div class="muted">No call in this tab yet.</div>') +
      `</div>`;

    const done = turns.list.filter((x) => x.kind !== 'greeting' && x.kind !== 'text');
    const last = done.length ? done[done.length - 1] : null;
    const firstFrame = store.events.find((e) => e.name === 'first_video_frame');
    const greet = turns.list.find((x) => x.kind === 'greeting');
    html += `<div class="card"><h3>Response time · last turn</h3>`;
    if (last) {
      const sp = turnSpeaks(last), tx = since(last, last.text), fi = since(last, last.final);
      const audioAfter = last.heard !== null && last.speakMsg !== null ? last.heard - last.speakMsg : null;
      html += `<div class="big">` +
        metric(sp, `${last.fromLabel} → start_speaking (TTFF)`, latencyCls(sp, 2000, 3500)) +
        metric(tx, `${last.fromLabel} → answer text (LLM)`, latencyCls(tx, 1200, 2500)) +
        metric(fi, `${last.fromLabel} → transcript`, latencyCls(fi, 600, 1200)) + `</div>` +
        `<div class="note">${audioAfter !== null ? `Avatar audio heard ${ms(Math.abs(audioAfter))} ${audioAfter >= 0 ? 'after' : 'before'} start_speaking` : 'Avatar audio not measured for this turn'}` +
        `${last.outcome && last.outcome !== 'answered' ? ` · ${esc(last.outcome)}` : ''}</div>`;
    } else {
      html += `<div class="muted">Talk to the avatar or type a question: each turn is timed here.</div>`;
    }
    html += `</div>`;

    if (done.length > 1) {
      html += `<div class="card"><h3>All turns (${done.length})</h3><table><tr><th>#</th><th>from</th><th>TTFF</th><th>answer text</th><th>transcript</th></tr>` +
        done.slice(-8).map((x, i) => {
          const sp = turnSpeaks(x), tx = since(x, x.text), fi = since(x, x.final);
          return `<tr><td>${done.length - Math.min(8, done.length) + i + 1}</td><td class="muted">${esc(x.fromLabel)}</td>` +
            `<td class="${latencyCls(sp, 2000, 3500)}">${ms(sp)}</td><td class="${latencyCls(tx, 1200, 2500)}">${ms(tx)}</td>` +
            `<td class="${latencyCls(fi, 600, 1200)}">${ms(fi)}</td></tr>`;
        }).join('') +
        `<tr><td class="muted">median</td><td></td><td>${ms(median(done.map(turnSpeaks)))}</td>` +
        `<td>${ms(median(done.map((x) => since(x, x.text))))}</td><td>${ms(median(done.map((x) => since(x, x.final))))}</td></tr></table></div>`;
    }

    html += `<div class="card"><h3>Call start</h3>` +
      line('First video frame', firstFrame ? `${ms(firstFrame.data.after_ms)} after connecting` : 'not yet') +
      line('Greeting: welcome → start_speaking', greet && turnSpeaks(greet) !== null ? ms(turnSpeaks(greet)) : '–') +
      `</div>`;
    return html;
  }

  const metric = (v, label, cls) => `<div class="metric"><div class="n ${cls}">${ms(v)}</div><div class="l">${esc(label)}</div></div>`;
  const line = (k, v, cls = '') => `<div class="line"><span class="k">${esc(k)}</span><span class="v ${cls}">${esc(v)}</span></div>`;

  function renderTimeline() {
    const seenChunk = new Set();
    const list = store.events.slice().sort((a, b) => a.t - b.t).filter((ev) => showAll || !isNoise(ev, seenChunk));
    const counts = `${otherCounts.room + [...remote.values()].reduce((n, r) => n + (r.other.room || 0), 0)} non-JSON data packets not listed`;
    let html = `<div class="bar">
      <button class="btn ${paused ? 'on' : ''}" data-a="pause">${paused ? 'Resume' : 'Pause'}</button>
      <button class="btn ${showAll ? 'on' : ''}" data-a="all">${showAll ? 'Hide noise' : 'Show all'}</button>
      <button class="btn" data-a="copy">Copy log</button>
      <button class="btn" data-a="clear">Clear</button></div>`;
    if (!list.length) return html + `<div class="muted">Nothing yet. Messages between this tab and the avatar appear here as they happen.</div>`;
    let prev = null;
    html += list.map((ev) => {
      const dir = ev.dir === 'out' ? '<span class="d out" title="sent by this tab">→</span>'
        : ev.dir === 'in' ? '<span class="d in" title="received">←</span>' : '<span class="d m" title="measured in this tab">●</span>';
      const gap = prev !== null && ev.t - prev >= 200 ? `<span class="gap">+${ms(ev.t - prev)}</span>` : '';
      prev = ev.t;
      const meaning = meaningOf(ev);
      const pv = preview(ev.data);
      const open = expanded.has(ev.id);
      return `<div class="ev ${KEY.has(ev.name) ? 'key' : ''}" data-ev="${esc(ev.id)}"><span class="t">${clock(ev.t)}</span>${dir}` +
        `<span><span class="nm">${esc(ev.name)}</span>${meaning ? ` <span class="what">${esc(meaning)}</span>` : ''}${gap}` +
        (pv ? `<div class="pv">${esc(pv)}</div>` : '') + `</span></div>` +
        (open ? `<pre>${esc(JSON.stringify({ time: clock(ev.t), via: ev.src, frame: ev.frame, channel: ev.channel, host: ev.host, bytes: ev.bytes, message: ev.data }, null, 2).slice(0, 4000))}</pre>` : '');
    }).join('');
    return html + `<div class="legend">→ sent by this tab · ← received · ● measured here (audio, video) · click a line for the full message · ${esc(counts)}</div>`;
  }

  function onBodyClick(ev) {
    const btn = ev.target.closest('[data-a]');
    if (btn) {
      const a = btn.dataset.a;
      if (a === 'pause') paused = !paused;
      if (a === 'all') showAll = !showAll;
      if (a === 'clear') { store.clear(); expanded.clear(); }
      if (a === 'copy') copyLog(btn);
      render(true);
      return;
    }
    const row = ev.target.closest('[data-ev]');
    if (row) {
      const id = row.dataset.ev;
      if (expanded.has(id)) expanded.delete(id); else expanded.add(id);
      render(true);
    }
  }

  function copyLog(btn) {
    const lines = ['# turns (ms from the widget\'s flush_turn / ask / welcome, or the transcript when it sent none)'];
    for (const x of turns.list) {
      lines.push(JSON.stringify({ kind: x.kind, at: clock(x.at), from: x.fromLabel, ttff_ms: turnSpeaks(x),
        answer_text_ms: since(x, x.text), transcript_ms: since(x, x.final),
        audio_heard_after_start_speaking_ms: x.heard !== null && x.speakMsg !== null ? Math.round(x.heard - x.speakMsg) : null,
        outcome: x.outcome }));
    }
    lines.push('# events');
    for (const ev of store.events.slice().sort((a, b) => a.t - b.t)) {
      lines.push(JSON.stringify({ time: clock(ev.t), t: Math.round(ev.t), dir: ev.dir, via: ev.src, name: ev.name, message: ev.data }));
    }
    const text = lines.join('\n');
    const ok = () => { btn.textContent = 'Copied'; setTimeout(() => render(true), 1200); };
    const fallback = () => {
      const ta = document.createElement('textarea');
      ta.value = text; root.appendChild(ta); ta.select();
      try { document.execCommand('copy'); ok(); } catch { btn.textContent = 'Copy failed'; }
      ta.remove();
    };
    if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(ok, fallback);
    else fallback();
  }

  // ---------- Details tab: the full stats ----------
  const lossCls = (x) => (!has(x) ? 'muted' : x >= 0.05 ? 'bad' : x >= 0.01 ? 'warn' : 'ok');
  const nowCls = (d) => (d > 0 ? 'warn' : '');
  const row = (k, val, cls = '') => `<div class="row"><span class="k">${esc(k)}</span><span class="${cls}">${val}</span></div>`;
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
    return `<div class="stream">${row(s.label, esc(s.codec || ''), 'muted')}${row('bitrate', `${num(s.kbps)} kbps`)}${renderOutLoss(s)}</div>`;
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

  function renderDetails() {
    const list = allStats();
    if (!list.length) return '<div class="muted">No active peer connections.</div>';
    return list.map((c) => {
      const v = c.view;
      const state = c.closed ? 'closed' : v ? v.state : 'new';
      let html = `<div class="pch">pc#${c.id} <span class="muted">(${esc(c.frame)})</span> · ${esc(state)}` +
        `${v && has(v.rtt) ? ` · rtt ${num(v.rtt)} ms` : ''}${v && has(v.availOut) ? ` · est ${num(v.availOut)} kbps` : ''}</div>`;
      if (c.error) html += `<div class="bad">getStats error: ${esc(c.error)}</div>`;
      if (v) {
        if (v.sentVideo.length) html += `<div class="sec">Sending video</div>` + v.sentVideo.map(renderSentVideo).join('');
        if (v.sentAudio.length) html += `<div class="sec">Sending audio</div>` + v.sentAudio.map(renderSentAudio).join('');
        if (v.recvVideo.length) html += `<div class="sec">Receiving video</div>` + v.recvVideo.map(renderRecvVideo).join('');
        if (v.recvAudio.length) html += `<div class="sec">Receiving audio</div>` + v.recvAudio.map(renderRecvAudio).join('');
        if (!v.sentVideo.length && !v.sentAudio.length && !v.recvVideo.length && !v.recvAudio.length) {
          html += `<div class="muted">No media streams yet.</div>`;
        }
      }
      return html;
    }).join('') + `<div class="legend">Counters: total (+n) where +n is the last second · n/a = not reported by this browser</div>`;
  }

  function render(force = false) {
    if (!host || hidden || collapsed) return;
    if (!host.isConnected) attach();
    if (tab === 'timeline' && paused && !force) return;
    const h = health(allStats());
    pillEl.className = `pill ${h.overall.cls}`;
    pillEl.textContent = h.overall.text;
    const atBottom = bodyEl.scrollHeight - bodyEl.scrollTop - bodyEl.clientHeight < 30;
    const top = bodyEl.scrollTop;
    bodyEl.innerHTML = tab === 'summary' ? renderSummary(h) : tab === 'timeline' ? renderTimeline() : renderDetails();
    bodyEl.scrollTop = tab === 'timeline' && atBottom && !force ? bodyEl.scrollHeight : top;
  }
})();
