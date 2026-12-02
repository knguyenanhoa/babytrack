'use strict';

// Peer-to-peer sync between two devices on the same wifi. No server and no STUN:
// the devices exchange connection details by hand (copy/paste), then talk over an
// encrypted WebRTC data channel. Needs both apps open at once; it cannot sync in the background.
//
// Merge rules: entries are immutable and unique by id, so merging is a union. A deletion is a
// tombstone (`deleted` timestamp) and wins over a live copy. The timer is last-write-wins on `timerAt`.
// Incoming data is validated and rebuilt field by field; the peer is trusted to be paired, not to be well-formed.

const MAX_MESSAGE = 2000000;
const MAX_ENTRIES = 50000;
const ICE_WAIT_MS = 5000;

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

const Sync = (() => {
  let pc = null;
  let channel = null;

  const setStatus = (text) => { $('sync-status').textContent = text; };
  const reveal = (ids) => ids.forEach((id) => { $(id).hidden = false; });
  const encode = (d) => btoa(JSON.stringify({ type: d.type, sdp: d.sdp }));

  function decode(text, type) {
    const d = JSON.parse(atob(text.replace(/\s+/g, '')));
    if (d.type !== type || typeof d.sdp !== 'string' || d.sdp.length > 20000) throw new Error('wrong type');
    return { type: d.type, sdp: d.sdp };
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

  function disconnect() {
    if (channel) channel.close();
    if (pc) pc.close();
    channel = pc = null;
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
      if (s === 'failed' || s === 'closed' || s === 'disconnected') setStatus(`Connection ${s}.`);
    };
    pc = peer;
    $('sync-disconnect').hidden = false;
    return peer;
  }

  function attach(ch) {
    channel = ch;
    ch.onopen = () => { setStatus('Connected. Syncing.'); push(); };
    ch.onclose = () => { if (channel === ch) setStatus('Not connected.'); };
    ch.onmessage = (ev) => receive(ev.data);
  }

  function push() {
    if (!channel || channel.readyState !== 'open') return;
    try {
      channel.send(JSON.stringify({ entries: state.entries, timer: state.timer ?? null, timerAt: state.timerAt || 0 }));
    } catch (err) {
      // Sync is ancillary: a failed send must never break saving locally.
      console.warn('[Sync] send failed', err);
    }
  }

  function receive(raw) {
    try {
      if (typeof raw !== 'string' || raw.length > MAX_MESSAGE) throw new Error('bad message');
      const { entriesChanged, timerChanged } = mergeRemote(JSON.parse(raw));
      if (!entriesChanged && !timerChanged) return;
      // Written directly instead of via save(), so a merge is not echoed straight back.
      localStorage.setItem(KEY, JSON.stringify(state));
      render();
      if (timerChanged) renderTimer();
    } catch (err) {
      console.warn('[Sync] dropped message', err);
    }
  }

  const fail = (err) => { console.warn('[Sync]', err); setStatus('That did not work. Check the pasted text and try again.'); };

  $('sync-invite').onclick = async () => {
    try {
      const peer = fresh();
      attach(peer.createDataChannel('sync'));
      await peer.setLocalDescription(await peer.createOffer());
      await gathered(peer);
      $('sync-invite-out').value = encode(peer.localDescription);
      reveal(['sync-invite-out', 'sync-invite-share', 'sync-reply-in', 'sync-connect']);
      setStatus('Send the invite to the other device, then paste its reply below.');
    } catch (err) { fail(err); }
  };
  $('sync-invite-share').onclick = () => shareText($('sync-invite-out').value);

  $('sync-connect').onclick = async () => {
    try {
      await pc.setRemoteDescription(decode($('sync-reply-in').value, 'answer'));
      setStatus('Connecting…');
    } catch (err) { fail(err); }
  };

  $('sync-join').onclick = async () => {
    try {
      const offer = decode($('sync-invite-in').value, 'offer');
      const peer = fresh();
      peer.ondatachannel = (e) => attach(e.channel);
      await peer.setRemoteDescription(offer);
      await peer.setLocalDescription(await peer.createAnswer());
      await gathered(peer);
      $('sync-reply-out').value = encode(peer.localDescription);
      reveal(['sync-reply-out', 'sync-reply-share']);
      setStatus('Send the reply back to the other device.');
    } catch (err) { fail(err); }
  };
  $('sync-reply-share').onclick = () => shareText($('sync-reply-out').value);
  $('sync-disconnect').onclick = disconnect;

  return { push };
})();
