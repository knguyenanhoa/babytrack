'use strict';

// Peer-to-peer sync between two devices on the same wifi. No server and no STUN:
// the devices exchange connection details by scanning each other's QR code (or by pasting text as a
// fallback), then talk over an encrypted WebRTC data channel. Needs both apps open at once; it cannot sync in the background.
//
// Merge rules: entries are immutable and unique by id, so merging is a union. A deletion is a
// tombstone (`deleted` timestamp) and wins over a live copy. The timer is last-write-wins on `timerAt`.
// Incoming data is validated and rebuilt field by field; the peer is trusted to be paired, not to be well-formed.

const MAX_MESSAGE = 2000000;
const MAX_ENTRIES = 50000;
const ICE_WAIT_MS = 5000;
const MAX_CODE_CHARS = 4000; // far above any real invite; bounds the work done on untrusted input
const MAX_SDP_BYTES = 20000;
const SCAN_INTERVAL_MS = 120;
const SCAN_MAX_WIDTH = 1024;

const isNum = (n) => typeof n === 'number' && Number.isFinite(n);

function cleanEntry(e) {
  if (!e || typeof e.id !== 'string' || e.id.length === 0 || e.id.length > 64) return null;
  if (e.deleted !== undefined && !isNum(e.deleted)) return null;
  const base = e.deleted === undefined ? { id: e.id } : { id: e.id, deleted: e.deleted };
  if (e.type === 'milk' && isNum(e.ml) && e.ml > 0 && e.ml <= 5000 && isNum(e.ts)) {
    return { ...base, type: 'milk', ml: e.ml, ts: e.ts };
  }
  if (e.type === 'sleep' && isNum(e.start) && isNum(e.end) && e.end > e.start) {
    return { ...base, type: 'sleep', start: e.start, end: e.end };
  }
  return null;
}

function cleanTimer(t) {
  if (t === null) return null;
  if (!t || !isNum(t.start)) return undefined;
  if (t.end === undefined) return { start: t.start };
  return isNum(t.end) ? { start: t.start, end: t.end } : undefined;
}

// Returns what changed; the caller persists and re-renders.
function mergeRemote(remote) {
  const result = { entriesChanged: false, timerChanged: false };
  if (!remote || !Array.isArray(remote.entries) || remote.entries.length > MAX_ENTRIES) throw new Error('bad state');

  const byId = new Map(state.entries.map((e) => [e.id, e]));
  for (const raw of remote.entries) {
    const incoming = cleanEntry(raw);
    if (!incoming) continue;
    const local = byId.get(incoming.id);
    if (!local) {
      state.entries.push(incoming);
      byId.set(incoming.id, incoming);
      result.entriesChanged = true;
    } else if (incoming.deleted && !local.deleted) {
      local.deleted = incoming.deleted;
      result.entriesChanged = true;
    }
  }

  const timer = cleanTimer(remote.timer);
  if (timer !== undefined && isNum(remote.timerAt) && remote.timerAt > (state.timerAt || 0)) {
    state.timer = timer;
    state.timerAt = remote.timerAt;
    result.timerChanged = true;
  }
  return result;
}

// Connection details travel as deflated, base64url JSON so the QR code stays small enough to scan.
// Needs CompressionStream (Safari 16.4+, current Chrome and Firefox).
const toBase64Url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function fromBase64Url(text) {
  const b64 = text.replace(/-/g, '+').replace(/_/g, '/');
  return Uint8Array.from(atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4)), (c) => c.charCodeAt(0));
}

// Keep only UDP candidates on IPv4 or mDNS names. A phone that has been granted camera access lists
// every interface (raw IPv4, several IPv6 addresses, TCP), which can double the code and make the QR
// much harder to scan. Trade-off: reliable scanning over IPv6-only networks, which will not connect.
function slimCandidates(sdp) {
  const lines = sdp.split(/\r\n|\n/);
  const kept = lines.filter((line) => {
    if (!line.startsWith('a=candidate:')) return true;
    const [, , transport, , address] = line.slice('a=candidate:'.length).split(' ');
    return transport.toLowerCase() === 'udp' && !address.includes(':');
  });
  return kept.some((l) => l.startsWith('a=candidate:')) ? kept.join('\r\n') : sdp;
}

async function pack(description) {
  const json = JSON.stringify({ t: description.type, s: slimCandidates(description.sdp) });
  const stream = new Blob([json]).stream().pipeThrough(new CompressionStream('deflate-raw'));
  return toBase64Url(new Uint8Array(await new Response(stream).arrayBuffer()));
}

async function unpack(text, type) {
  const code = text.replace(/\s+/g, '');
  if (code.length === 0 || code.length > MAX_CODE_CHARS) throw new Error('bad code size');
  const stream = new Blob([fromBase64Url(code)]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  // Read with a cap: a tiny deflate payload can expand enormously.
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > MAX_SDP_BYTES) { await reader.cancel(); throw new Error('code too large'); }
    chunks.push(value);
  }
  const d = JSON.parse(new TextDecoder().decode(await new Blob(chunks).arrayBuffer()));
  if (d.t !== type || typeof d.s !== 'string') throw new Error('wrong type');
  return { type: d.t, sdp: d.s };
}

const Sync = (() => {
  let pc = null;
  let channel = null;
  let cancelScan = null;
  // 'none' | 'connecting' | 'connected' | 'dropped'. Shown in the header pill on every screen.
  let link = 'none';
  // Time of the last send or receive. There are no acknowledgements, so this is activity, not proof of delivery.
  let lastActivity = 0;

  function renderLink() {
    const pill = $('sync-pill');
    const labels = {
      none: 'Not synced',
      connecting: 'Pairing…',
      connected: `Connected${lastActivity ? ` · ${fmtTime(lastActivity)}` : ''}`,
      dropped: 'Sync lost · tap to reconnect',
    };
    pill.textContent = labels[link];
    pill.dataset.state = link;
  }
  const setLink = (next) => { link = next; renderLink(); };
  const touch = () => { lastActivity = Date.now(); if (link === 'connected') renderLink(); };

  const setStatus = (text) => { $('sync-status').textContent = text; };
  const reveal = (ids) => ids.forEach((id) => { $(id).hidden = false; });

  // Light modules on dark would not scan, so the code is always black on white, whatever the theme.
  function drawQr(canvas, text) {
    const qr = qrcode(0, 'L');
    qr.addData(text, 'Byte');
    qr.make();
    const quiet = 4;
    const modules = qr.getModuleCount();
    const scale = Math.max(1, Math.floor(720 / (modules + 2 * quiet)));
    canvas.width = canvas.height = (modules + 2 * quiet) * scale;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = '#000';
    for (let r = 0; r < modules; r++) {
      for (let c = 0; c < modules; c++) {
        if (qr.isDark(r, c)) ctx.fillRect((c + quiet) * scale, (r + quiet) * scale, scale, scale);
      }
    }
  }

  async function scanQr() {
    // Ask for HD: at the default (often 640x480) a version-18 code gets only a few pixels per module.
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } },
      audio: false,
    });
    const [track] = stream.getVideoTracks();
    // Best effort: not every browser exposes focus control.
    try { await track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }); } catch (err) { /* unsupported */ }

    const video = $('sync-video');
    const panel = $('sync-scanner');
    video.srcObject = stream;
    panel.hidden = false;
    // The panel sits below the cards; with a large QR on screen it would otherwise be off screen.
    panel.scrollIntoView({ block: 'center', behavior: 'smooth' });
    setStatus('Point the camera at the code on the other phone.');
    await video.play();

    // Prefer the browser's native detector (much better on dense codes); jsQR is the fallback.
    let detector = null;
    if ('BarcodeDetector' in window) {
      try { detector = new BarcodeDetector({ formats: ['qr_code'] }); } catch (err) { detector = null; }
    }
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });

    return new Promise((resolve, reject) => {
      let timer = null;
      let finished = false;
      const stop = () => {
        finished = true;
        clearTimeout(timer);
        stream.getTracks().forEach((t) => t.stop());
        video.srcObject = null;
        panel.hidden = true;
        cancelScan = null;
      };
      cancelScan = () => { stop(); reject(new Error('cancelled')); };

      const decode = async () => {
        if (detector) {
          try {
            const codes = await detector.detect(video);
            if (codes.length && codes[0].rawValue) return codes[0].rawValue;
          } catch (err) {
            console.warn('[Sync] native detector failed, using jsQR', err);
            detector = null;
          }
        }
        const k = Math.min(1, SCAN_MAX_WIDTH / video.videoWidth);
        canvas.width = Math.round(video.videoWidth * k);
        canvas.height = Math.round(video.videoHeight * k);
        ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
        const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
        const hit = jsQR(img.data, img.width, img.height, { inversionAttempts: 'dontInvert' });
        return hit && hit.data ? hit.data : null;
      };

      const look = async () => {
        if (finished) return;
        if (video.videoWidth) {
          $('sync-scan-info').textContent = `Camera ${video.videoWidth}×${video.videoHeight}, ${detector ? 'native' : 'jsQR'} scanner`;
          const text = await decode();
          if (finished) return;
          if (text) { stop(); resolve(text); return; }
        }
        timer = setTimeout(look, SCAN_INTERVAL_MS);
      };
      look();
    });
  }

  async function shareText(text) {
    try {
      if (navigator.share) await navigator.share({ text });
      else await navigator.clipboard.writeText(text);
    } catch (err) {
      // User dismissed the share sheet, or clipboard access was denied; the text stays selectable on screen.
      console.warn('[Sync] share failed', err);
    }
  }

  // Fails open: if gathering stalls we continue with the candidates found so far.
  const gathered = (peer) => new Promise((resolve) => {
    if (peer.iceGatheringState === 'complete') return resolve();
    const check = () => {
      if (peer.iceGatheringState !== 'complete') return;
      peer.removeEventListener('icegatheringstatechange', check);
      resolve();
    };
    peer.addEventListener('icegatheringstatechange', check);
    setTimeout(resolve, ICE_WAIT_MS);
  });

  // Invite and reply codes are single-use and useless once connected, so they are not left on screen.
  function hideCodes() {
    ['sync-invite-qr', 'sync-reply-qr', 'sync-invite-out', 'sync-invite-share', 'sync-reply-in',
      'sync-connect', 'sync-scan-reply', 'sync-reply-out', 'sync-reply-share'].forEach((id) => { $(id).hidden = true; });
  }

  function disconnect() {
    if (cancelScan) cancelScan();
    if (channel) channel.close();
    if (pc) pc.close();
    channel = pc = null;
    setLink('none');
    hideCodes();
    $('sync-peer-version').hidden = true;
    $('sync-disconnect').hidden = true;
    setStatus('Not connected.');
  }

  function fresh() {
    disconnect();
    // No ICE servers: same-wifi only, nothing contacts a third party.
    const peer = new RTCPeerConnection({ iceServers: [] });
    peer.onconnectionstatechange = () => {
      if (peer !== pc) return;
      const s = peer.connectionState;
      if (s === 'failed' || s === 'closed' || s === 'disconnected') { setStatus(`Connection ${s}.`); setLink('dropped'); }
      // 'disconnected' can recover on its own.
      if (s === 'connected' && channel && channel.readyState === 'open') setLink('connected');
    };
    pc = peer;
    setLink('connecting');
    $('sync-disconnect').hidden = false;
    return peer;
  }

  function attach(ch) {
    channel = ch;
    ch.onopen = () => { hideCodes(); setStatus('Connected. Syncing.'); lastActivity = Date.now(); setLink('connected'); push(); };
    ch.onclose = () => { if (channel === ch) { setStatus('Connection lost.'); setLink('dropped'); } };
    // A message arriving after disconnect (or from a replaced connection) must not touch local data.
    ch.onmessage = (ev) => { if (channel === ch) receive(ev.data); };
  }

  function push() {
    if (!channel || channel.readyState !== 'open') return;
    try {
      channel.send(JSON.stringify({ v: APP_VERSION, entries: state.entries, timer: state.timer ?? null, timerAt: state.timerAt || 0 }));
      touch();
    } catch (err) {
      // Sync is ancillary: a failed send must never break saving locally.
      console.warn('[Sync] send failed', err);
    }
  }

  // Untrusted text: length-capped and written with textContent only.
  function showPeerVersion(v) {
    const el = $('sync-peer-version');
    if (typeof v !== 'string' || v.length === 0 || v.length > 16) { el.hidden = true; return; }
    el.textContent = v === APP_VERSION
      ? `Both devices run version ${APP_VERSION}.`
      : `Other device runs version ${v}, this one ${APP_VERSION}. Update the older one.`;
    el.hidden = false;
  }

  function receive(raw) {
    try {
      if (typeof raw !== 'string' || raw.length > MAX_MESSAGE) throw new Error('bad message');
      const remote = JSON.parse(raw);
      showPeerVersion(remote.v);
      touch();
      const { entriesChanged, timerChanged } = mergeRemote(remote);
      if (!entriesChanged && !timerChanged) return;
      // Written directly instead of via save(), so a merge is not echoed straight back.
      localStorage.setItem(KEY, JSON.stringify(state));
      render();
      if (timerChanged) renderTimer();
    } catch (err) {
      console.warn('[Sync] dropped message', err);
    }
  }

  // The three pairing steps. QR scanning and pasted text both feed the same functions.
  async function makeInvite() {
    const peer = fresh();
    attach(peer.createDataChannel('sync'));
    await peer.setLocalDescription(await peer.createOffer());
    await gathered(peer);
    return pack(peer.localDescription);
  }

  async function makeReply(inviteText) {
    const offer = await unpack(inviteText, 'offer'); // validated before tearing down any current connection
    const peer = fresh();
    peer.ondatachannel = (e) => attach(e.channel);
    await peer.setRemoteDescription(offer);
    await peer.setLocalDescription(await peer.createAnswer());
    await gathered(peer);
    return pack(peer.localDescription);
  }

  async function acceptReply(replyText) {
    if (!pc) throw new Error('no invite pending');
    await pc.setRemoteDescription(await unpack(replyText, 'answer'));
    setStatus('Connecting…');
  }

  function fail(err) {
    console.warn('[Sync]', err);
    if (err && err.message === 'cancelled') { setStatus('Scan cancelled.'); return; }
    if (err && (err.name === 'NotAllowedError' || err.name === 'NotFoundError' || err.name === 'NotReadableError')) {
      setStatus('Camera unavailable. Allow camera access, or use the text option below.');
      return;
    }
    setStatus(`That did not work (${err && err.name}: ${err && err.message}). Scan or paste the code again.`);
  }

  const showQr = (canvasId, code) => {
    try {
      drawQr($(canvasId), code);
      $(canvasId).hidden = false;
      return true;
    } catch (err) {
      console.warn('[Sync] QR draw failed', err);
      setStatus('The code is too large for a QR. Use the text option below.');
      return false;
    }
  };

  // QR flow
  $('sync-invite').onclick = async () => {
    try {
      const code = await makeInvite();
      $('sync-invite-out').value = code;
      reveal(['sync-invite-out', 'sync-invite-share', 'sync-reply-in', 'sync-connect']);
      if (showQr('sync-invite-qr', code)) {
        reveal(['sync-scan-reply']);
        setStatus(`Let the other device scan this code (${code.length} characters), then tap "Scan the reply".`);
      }
    } catch (err) { fail(err); }
  };
  $('sync-scan-reply').onclick = async () => {
    try { await acceptReply(await scanQr()); } catch (err) { fail(err); }
  };
  $('sync-scan-invite').onclick = async () => {
    try {
      const code = await makeReply(await scanQr());
      $('sync-reply-out').value = code;
      reveal(['sync-reply-out', 'sync-reply-share']);
      if (showQr('sync-reply-qr', code)) setStatus(`Now let the other device scan this reply (${code.length} characters).`);
    } catch (err) { fail(err); }
  };
  $('sync-scan-cancel').onclick = () => { if (cancelScan) cancelScan(); };

  // Text fallback
  $('sync-invite-share').onclick = () => shareText($('sync-invite-out').value);
  $('sync-connect').onclick = async () => {
    try { await acceptReply($('sync-reply-in').value); } catch (err) { fail(err); }
  };
  $('sync-join').onclick = async () => {
    try {
      const code = await makeReply($('sync-invite-in').value);
      $('sync-reply-out').value = code;
      reveal(['sync-reply-out', 'sync-reply-share']);
      setStatus('Send the reply back to the other device.');
    } catch (err) { fail(err); }
  };
  $('sync-reply-share').onclick = () => shareText($('sync-reply-out').value);
  $('sync-disconnect').onclick = disconnect;

  // Tapping the pill always goes to the Sync tab, where the connection can be restored.
  $('sync-pill').onclick = () => showTab('sync');
  // A resumed app may hold a connection that died while it was suspended.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && link === 'connected' && (!channel || channel.readyState !== 'open')) {
      setLink('dropped');
    }
  });
  renderLink();

  // Do not leave the camera running when the user leaves the Sync tab.
  document.querySelectorAll('nav button').forEach((b) => b.addEventListener('click', () => {
    if (b.dataset.tab !== 'sync' && cancelScan) cancelScan();
  }));

  return { push, disconnect };
})();
