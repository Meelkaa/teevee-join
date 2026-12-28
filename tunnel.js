// Teevee, page de l'invitée : signalisation chiffrée (boîte aux lettres compatible ntfy), connexion WebRTC,
// et transport « fetch » / « WebSocket » au-dessus des canaux de données (docs/TUNNEL.md, § 3 à 6).
// Syntaxe ES2017 seulement (iOS 12.2).
import { createSigCrypto, newId, sdpFingerprint, equalBytes, utf8 } from './crypto.js';

var CLOCK_WINDOW = 10 * 60 * 1000;
var T = { REQ: 1, REQ_DATA: 2, REQ_END: 3, CANCEL: 4, CREDIT: 5, RES: 0x11, RES_DATA: 0x12, RES_END: 0x13, RES_ERROR: 0x14 };
var CHUNK = 16 * 1024;
var CREDIT_STEP = 256 * 1024;   // l'invitée rend du crédit par paquets de 256 Kio (crédit initial : 2 Mio par flux)
var MAX_STREAMS = 16;
var ALLOWED = ['authorization', 'content-type', 'range', 'accept', 'accept-language', 'if-none-match', 'if-modified-since', 'if-range', 'user-agent', 'cache-control'];
var dec = new TextDecoder();

function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
export function tunnelError(code, message) { var e = new Error(message || code); e.code = code; return e; }

// ---------- Boîte aux lettres (ntfy) ----------
// Abonnement par EventSource (GET <base>/<topic>/sse : présent partout, iOS 12 compris), publication par POST simple
// (text/plain, options en paramètres : aucune requête préalable CORS). Le champ « time » de ntfy sert d'horloge de secours.
function createMailbox(base, topic, onEnvelope) {
  var root = String(base).replace(/\/+$/, '');
  var es = null, retry = 5000, opened = false, openWaiters = [], serverSkew = null, closed = false;
  function markOpen() { opened = true; retry = 5000; openWaiters.splice(0).forEach(function (f) { f(); }); }
  function connect() {
    es = new EventSource(root + '/' + topic + '/sse');
    es.onopen = markOpen;
    // Refus de la boîte (429, 5xx) : EventSource abandonne pour de bon, l'attente ne finirait jamais. On se réabonne.
    es.onerror = function () { if (!closed && es.readyState === 2) { setTimeout(function () { if (!closed) connect(); }, retry); retry = Math.min(60000, retry * 2); } };
    es.onmessage = function (ev) {
      var m; try { m = JSON.parse(ev.data); } catch (e) { return; }
      if (m && typeof m.time === 'number') serverSkew = m.time * 1000 - Date.now();
      if (!m || m.event !== 'message' || m.topic !== topic || typeof m.message !== 'string') return;
      onEnvelope(m.message);
    };
    es.addEventListener('open', function (ev) {
      try { var m = JSON.parse(ev.data); if (m && typeof m.time === 'number') serverSkew = m.time * 1000 - Date.now(); } catch (e) { /* évènement natif */ }
    });
  }
  connect();
  return {
    ready: function (ms) {
      if (opened) return Promise.resolve();
      return Promise.race([new Promise(function (r) { openWaiters.push(r); }), sleep(ms || 5000)]);
    },
    publish: function (text) {
      if (closed) return Promise.resolve();
      return fetch(root + '/' + topic + '?cache=no&firebase=no', { method: 'POST', body: text, mode: 'cors', credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer' })
        .then(function (r) { if (!r.ok) throw tunnelError('mailbox', 'publication refusée (' + r.status + ')'); });
    },
    skew: function () { return serverSkew; },
    close: function () { closed = true; try { es.close(); } catch (e) { /* déjà fermé */ } }
  };
}

// ---------- Connexion ----------
/**
 * Établit une connexion au Mac de l'hôte.
 * link : { k: Uint8Array(32), f: Uint8Array(32) } ; opts : { signal: base ntfy, onStep(étape, info), timeout }.
 * Rend { pc, http, config, path, close, onClose(cb), openWs() }.
 */
export async function connect(link, opts) {
  var onStep = opts.onStep || function () {};
  if (typeof RTCPeerConnection !== 'function') throw tunnelError('no_webrtc');
  var sig = await createSigCrypto(link.k, { pure: !!opts.pureCrypto });
  var sid = newId();
  var seen = {}, inbox = [], waiters = [], clockOffset = 0, clockSuspect = false;
  var now = function () { return Date.now() + clockOffset; };

  var mailbox = createMailbox(opts.signal, sig.topic, function (text) {
    sig.open(text).then(function (m) {
      if (!m || m.v !== 1 || m.from !== 'h' || m.sid !== sid || typeof m.id !== 'string' || seen[m.id]) return;
      if (!(Math.abs(now() - m.ts) <= CLOCK_WINDOW)) { clockSuspect = true; return; }
      seen[m.id] = 1;
      if (m.type === 'bye' && onBye) { onBye(String(m.reason || 'bye')); return; }
      inbox.push(m); waiters.slice().forEach(function (w) { w(); });
    });
  });
  function send(o) {
    var msg = Object.assign({ v: 1, from: 'g', sid: sid, id: newId(), ts: Math.round(now()) }, o);
    return sig.seal(msg).then(mailbox.publish);
  }
  function take(types) {
    for (var i = 0; i < inbox.length; i++) if (types.indexOf(inbox[i].type) >= 0) return inbox.splice(i, 1)[0];
    return null;
  }
  function wait(types, ms, onTick) {
    return new Promise(function (resolve, reject) {
      var t0 = Date.now(), tick = null;
      function check() {
        var m = take(types.concat(['error', 'bye']));
        if (!m) return;
        done();
        if (m.type === 'error') reject(tunnelError(m.code === 'suspended' ? 'suspended' : m.code === 'rate_limited' ? 'rate_limited' : 'host_error'));
        else if (m.type === 'bye' && types.indexOf('bye') < 0) reject(tunnelError(m.reason === 'replaced' ? 'replaced' : 'bye'));
        else resolve(m);
      }
      function done() { clearTimeout(tm); clearInterval(tick); waiters = waiters.filter(function (w) { return w !== check; }); }
      var tm = ms ? setTimeout(function () { done(); reject(tunnelError('timeout')); }, ms) : 0;
      if (onTick) tick = setInterval(function () { onTick(Date.now() - t0); }, 1000);
      waiters.push(check); check();
    });
  }
  var onBye = null; // relié : raison donnée par le Mac (accès retiré, suspension…)
  var pc = null, closed = false, closeCbs = [];
  function close(reason) {
    if (closed) return; closed = true;
    try { if (reason !== 'silent') send({ type: 'bye', reason: reason || 'closed' }).catch(function () {}); } catch (e) { /* ignoré */ }
    try { if (pc) pc.close(); } catch (e) { /* ignoré */ }
    setTimeout(function () { mailbox.close(); }, 500);
    closeCbs.splice(0).forEach(function (cb) { try { cb(reason); } catch (e) { /* ignoré */ } });
  }

  try {
    // 1. hello répété jusqu'à la configuration : le Mac peut être en veille. La boîte publique plafonne les messages par jour :
    // 3 s au début, 6 s jusqu'à 2 min, puis une fois par minute ; tout de suite quand la page revient à l'écran ou le réseau.
    await mailbox.ready(6000);
    onStep('waiting', {});
    var config = null, helloTimer = null, sent = 0, refused = 0; // refused : envois ratés d'affilée
    var hello = function () {
      clearTimeout(helloTimer);
      if (document.hidden && sent > 20) { helloTimer = setTimeout(hello, 60000); return; }
      // Horloge : si la boîte (ntfy) donne une heure très différente, on s'aligne sur elle (l'hôte refuse au-delà de 10 min).
      var sk = mailbox.skew();
      if (sk !== null && Math.abs(sk) > 60000) clockOffset = sk;
      send({ type: 'hello' }).then(function () { refused = 0; }, function () { refused++; /* boîte injoignable : nouvel essai au prochain tour */ });
      sent++;
      helloTimer = setTimeout(hello, sent < 10 ? 3000 : sent < 25 ? 6000 : 60000);
    };
    var wake = function () { if (!document.hidden) hello(); };
    document.addEventListener('visibilitychange', wake); window.addEventListener('online', wake);
    hello();
    try {
      config = await wait(['config'], opts.timeout || 0, function (elapsed) { onStep('waiting', { elapsed: elapsed, clockSuspect: clockSuspect, unreachable: refused >= 3 }); });
    } finally {
      clearTimeout(helloTimer);
      document.removeEventListener('visibilitychange', wake); window.removeEventListener('online', wake);
    }
    var fpCfg = String(config.fp || '').replace(/^sha-256 /i, '');
    if (fpCfg && !equalBytes(sdpFingerprint('a=fingerprint:sha-256 ' + fpCfg), link.f)) throw tunnelError('fingerprint');
    onStep('connecting', { config: config });

    // 2. offre, avec le canal http créé avant createOffer()
    pc = new RTCPeerConnection({ iceServers: Array.isArray(config.iceServers) ? config.iceServers : [] });
    var http = pc.createDataChannel('http');
    http.binaryType = 'arraybuffer';
    var cands = [], candTimer = null;
    var flush = function (done) {
      clearTimeout(candTimer); candTimer = null;
      // lots de 20 candidats et de 2 400 octets au plus (le message chiffré est plafonné à 2 900 octets)
      do {
        var list = [], size = 0;
        while (cands.length && list.length < 20 && size + cands[0].c.length + 40 < 2400) { size += cands[0].c.length + 40; list.push(cands.shift()); }
        if (list.length || (done && !cands.length)) send({ type: 'cand', list: list, done: !!done && !cands.length }).catch(function () {});
      } while (cands.length);
    };
    pc.onicecandidate = function (ev) {
      if (closed) return;
      if (!ev.candidate || !ev.candidate.candidate) { flush(true); return; }
      cands.push({ c: ev.candidate.candidate, mid: ev.candidate.sdpMid != null ? String(ev.candidate.sdpMid) : '0' });
      if (cands.length >= 20) flush(false); else if (!candTimer) candTimer = setTimeout(function () { flush(false); }, 300);
    };
    var offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    await send({ type: 'offer', sdp: pc.localDescription.sdp });

    // 3. réponse : l'empreinte DTLS annoncée doit être celle du lien (f), sinon on coupe tout.
    var answer = await wait(['answer'], 30000);
    var fp = sdpFingerprint(answer.sdp);
    if (!fp || !equalBytes(fp, link.f)) throw tunnelError('fingerprint');
    await pc.setRemoteDescription({ type: 'answer', sdp: answer.sdp });
    // candidats de l'hôte (arrivés avant ou après la réponse : la boîte ne garantit pas l'ordre)
    (async function () {
      for (;;) {
        var c;
        try { c = await wait(['cand'], 45000); } catch (e) { return; }
        var list = Array.isArray(c.list) ? c.list : [];
        for (var i = 0; i < list.length; i++) {
          var x = list[i];
          if (!x || typeof x.c !== 'string' || !x.c) continue;
          try { await pc.addIceCandidate({ candidate: x.c.replace(/^a=/, ''), sdpMid: typeof x.mid === 'string' ? x.mid : '0', sdpMLineIndex: 0 }); } catch (e) { /* candidat refusé */ }
        }
        if (c.done || closed) return;
      }
    })();

    // 4. ouverture du canal http (45 s au plus, comme côté hôte)
    await new Promise(function (resolve, reject) {
      if (http.readyState === 'open') { resolve(); return; }
      var tm = setTimeout(function () { reject(tunnelError('ice_failed')); }, 45000);
      http.onopen = function () { clearTimeout(tm); resolve(); };
      pc.addEventListener('connectionstatechange', function () { if (pc.connectionState === 'failed') { clearTimeout(tm); reject(tunnelError('ice_failed')); } });
      pc.addEventListener('iceconnectionstatechange', function () { if (pc.iceConnectionState === 'failed') { clearTimeout(tm); reject(tunnelError('ice_failed')); } });
    });
    var info = await pathInfo(pc);
    if (info.remoteFp && !equalBytes(info.remoteFp, link.f)) throw tunnelError('fingerprint'); // contrôle de plus, quand le navigateur l'expose
  } catch (e) {
    close(e && e.code === 'fingerprint' ? 'fingerprint' : 'failed');
    throw e;
  }

  var tunnel = {
    pc: pc, http: http, config: config, path: info.path, sid: sid,
    httpChannel: createHttpChannel(http),
    close: close,
    onClose: function (cb) { if (closed) cb('closed'); else closeCbs.push(cb); },
    isOpen: function () { return !closed && http.readyState === 'open'; },
    refreshPath: function () { return pathInfo(pc).then(function (i) { tunnel.path = i.path; return i.path; }); }
  };
  onBye = function (r) { close(r === 'closed' ? 'bye' : r); }; // « closed » est réservé à la page quittée
  http.onclose = function () { setTimeout(function () { close('channel'); }, 1500); }; // la raison du Mac suit souvent la coupure de peu
  // Chemin mort (Wi-Fi quitté pour la 4G, Mac endormi) : l'échec officiel tarde ; au bout de 5 s sans reprise, on se reconnecte.
  var dead = 0;
  pc.addEventListener('iceconnectionstatechange', function () {
    clearTimeout(dead);
    if (pc.iceConnectionState === 'disconnected') dead = setTimeout(function () { close('ice'); }, 5000);
  });
  pc.addEventListener('connectionstatechange', function () {
    if (pc.connectionState === 'failed' || pc.connectionState === 'closed') close('ice');
  });
  pc.addEventListener('iceconnectionstatechange', function () {
    if (pc.iceConnectionState === 'failed' || pc.iceConnectionState === 'closed') close('ice');
  });
  return tunnel;
}

/** Chemin retenu (direct ou relais) et, si le navigateur l'expose, empreinte du certificat DTLS distant. */
async function pathInfo(pc) {
  var out = { path: 'direct', remoteFp: null };
  try {
    var stats = await pc.getStats();
    var byId = {}, pairId = null, pairs = [];
    stats.forEach(function (s) {
      byId[s.id] = s;
      if (s.type === 'transport' && s.selectedCandidatePairId) pairId = s.selectedCandidatePairId;
      if (s.type === 'candidate-pair') pairs.push(s);
    });
    var pair = pairId ? byId[pairId] : null;
    if (!pair) pair = pairs.filter(function (p) { return p.selected || (p.nominated && p.state === 'succeeded'); })[0] || null;
    if (pair) {
      var l = byId[pair.localCandidateId], r = byId[pair.remoteCandidateId];
      var type = function (c) { return c ? (c.candidateType || c.type) : ''; };
      if (type(l) === 'relay' || type(r) === 'relay') out.path = 'relay';
    }
    stats.forEach(function (s) {
      if (s.type === 'transport' && s.remoteCertificateId && byId[s.remoteCertificateId]) {
        var c = byId[s.remoteCertificateId];
        if (/^sha-256$/i.test(c.fingerprintAlgorithm || '') && c.fingerprint) out.remoteFp = sdpFingerprint('a=fingerprint:sha-256 ' + c.fingerprint);
      }
    });
  } catch (e) { /* statistiques indisponibles */ }
  return out;
}

// ---------- Canal http : requêtes multiplexées ----------
function frame(type, id, payload) {
  var p = payload || new Uint8Array(0);
  var b = new Uint8Array(5 + p.length);
  b[0] = type; b[1] = id >>> 24; b[2] = (id >>> 16) & 255; b[3] = (id >>> 8) & 255; b[4] = id & 255;
  b.set(p, 5);
  return b.buffer;
}
function u32(n) { return new Uint8Array([n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]); }

function createHttpChannel(dc) {
  var streams = {}, active = 0, queue = [], nextId = 1;
  function sendFrame(type, id, payload) { if (dc.readyState === 'open') dc.send(frame(type, id, payload)); }
  dc.onmessage = function (ev) {
    var d = ev.data;
    if (!(d instanceof ArrayBuffer)) return;
    var b = new Uint8Array(d);
    if (b.length < 5) return;
    var id = ((b[1] << 24) | (b[2] << 16) | (b[3] << 8) | b[4]) >>> 0;
    var s = streams[id]; if (!s) return;
    var payload = b.subarray(5);
    if (b[0] === T.RES) { try { s.head = JSON.parse(dec.decode(payload)); } catch (e) { s.head = { status: 502, headers: {} }; } }
    else if (b[0] === T.RES_DATA) {
      s.chunks.push(payload); s.size += payload.length; s.owed += payload.length;
      if (s.onProgress) s.onProgress(s.size);
      if (s.owed >= CREDIT_STEP) { sendFrame(T.CREDIT, id, u32(s.owed)); s.owed = 0; }
    } else if (b[0] === T.RES_END) finish(id, null);
    else if (b[0] === T.RES_ERROR) {
      var e = {}; try { e = JSON.parse(dec.decode(payload)); } catch (x) { /* illisible */ }
      finish(id, e);
    }
  };
  function finish(id, err) {
    var s = streams[id]; if (!s) return;
    delete streams[id]; active--; pump();
    if (s.signal && s.onAbort) s.signal.removeEventListener('abort', s.onAbort);
    if (err) { s.resolve({ status: Number(err.status) >= 200 && Number(err.status) <= 599 ? Number(err.status) : 502, headers: { 'content-type': 'application/json' }, body: utf8(JSON.stringify({ error: err.error || 'tunnel', message: err.message || 'Erreur de transport.' })), transportError: err.error || 'tunnel' }); return; }
    var body = new Uint8Array(s.size), o = 0;
    for (var i = 0; i < s.chunks.length; i++) { body.set(s.chunks[i], o); o += s.chunks[i].length; }
    var head = s.head || { status: 502, headers: {} };
    s.resolve({ status: head.status, headers: head.headers || {}, body: body });
  }
  function pump() {
    while (active < MAX_STREAMS && queue.length) { active++; queue.shift()(); }
  }
  function failAll() {
    Object.keys(streams).forEach(function (id) { var s = streams[id]; delete streams[id]; s.reject(tunnelError('network', 'Connexion au Mac interrompue.')); });
    queue.splice(0).forEach(function (start) { start(true); });
  }
  dc.addEventListener('close', failAll);

  /** request({method, path, headers, body: Uint8Array|undefined, signal, onProgress}) -> {status, headers, body: Uint8Array} */
  function request(r) {
    return new Promise(function (resolve, reject) {
      if (r.signal && r.signal.aborted) { reject(abortError()); return; }
      var start = function (dead) {
        if (dead || dc.readyState !== 'open') { active = Math.max(0, active - (dead ? 0 : 1)); reject(tunnelError('network', 'Connexion au Mac interrompue.')); return; }
        if (r.signal && r.signal.aborted) { active--; pump(); reject(abortError()); return; }
        var id = nextId; nextId = (nextId + 2) % 0xfffffffe || 1;
        var s = { resolve: resolve, reject: reject, chunks: [], size: 0, owed: 0, head: null, signal: r.signal, onProgress: r.onProgress };
        streams[id] = s;
        if (r.signal) {
          s.onAbort = function () {
            if (!streams[id]) return;
            sendFrame(T.CANCEL, id); delete streams[id]; active--; pump(); reject(abortError());
          };
          r.signal.addEventListener('abort', s.onAbort);
        }
        var body = r.body && r.body.length ? r.body : null;
        sendFrame(T.REQ, id, utf8(JSON.stringify({ method: r.method, path: r.path, headers: r.headers, end: !body })));
        if (body) {
          for (var o = 0; o < body.length; o += CHUNK) sendFrame(T.REQ_DATA, id, body.subarray(o, Math.min(body.length, o + CHUNK)));
          sendFrame(T.REQ_END, id);
        }
      };
      queue.push(start); pump();
    });
  }
  return { request: request };
}
function abortError() {
  try { return new DOMException('La requête a été interrompue.', 'AbortError'); } catch (e) { var x = new Error('La requête a été interrompue.'); x.name = 'AbortError'; return x; }
}

// ---------- Transport exposé au client web ----------
var STATUS_TEXT = { 200: 'OK', 201: 'Created', 204: 'No Content', 206: 'Partial Content', 304: 'Not Modified', 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 409: 'Conflict', 416: 'Range Not Satisfiable', 429: 'Too Many Requests', 500: 'Internal Server Error', 502: 'Bad Gateway', 503: 'Service Unavailable' };

/**
 * Transport stable pour toute la vie de la page : il s'appuie sur le tunnel courant, attend une reconnexion
 * en cours (30 s au plus) et ajoute le jeton de session (Authorization: Bearer) : les cookies ne traversent pas le tunnel.
 * getTunnel() -> tunnel ouvert ou null ; whenReady(ms) -> Promise<tunnel> ; tokens : { get, set, clear }.
 */
export function createTransport(getTunnel, whenReady, tokens) {
  function toPath(input) {
    var u = typeof input === 'string' ? input : (input && input.url) || '';
    if (/^[a-z]+:\/\//i.test(u)) { var p = new URL(u); return p.pathname + p.search; }
    return u.charAt(0) === '/' ? u : '/' + u;
  }
  function headersOf(h) {
    var out = {};
    if (!h) return out;
    if (typeof h.forEach === 'function' && !Array.isArray(h)) h.forEach(function (v, k) { out[String(k).toLowerCase()] = String(v); });
    else if (Array.isArray(h)) h.forEach(function (kv) { out[String(kv[0]).toLowerCase()] = String(kv[1]); });
    else Object.keys(h).forEach(function (k) { out[k.toLowerCase()] = String(h[k]); });
    return out;
  }
  async function raw(method, path, headers, body, signal, onProgress) {
    var tun = getTunnel() || await whenReady(30000);
    var h = {};
    Object.keys(headers).forEach(function (k) { if (ALLOWED.indexOf(k) >= 0) h[k] = headers[k]; });
    var tok = tokens.get();
    if (tok && !h.authorization) h.authorization = 'Bearer ' + tok;
    if (!h['user-agent'] && typeof navigator !== 'undefined') h['user-agent'] = navigator.userAgent;
    return tun.httpChannel.request({ method: method, path: path, headers: h, body: body, signal: signal, onProgress: onProgress });
  }
  function bodyBytes(b) {
    if (b === undefined || b === null) return undefined;
    if (typeof b === 'string') return utf8(b);
    if (b instanceof ArrayBuffer) return new Uint8Array(b);
    if (ArrayBuffer.isView(b)) return new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
    return utf8(String(b));
  }
  // Sessions : le jeton rendu en JSON par l'échange d'invitation et la connexion est gardé pour cet hôte.
  function track(method, path, r) {
    var p = path.split('?')[0];
    if (method === 'POST' && /^\/api\/auth\/(invite\/redeem|login|setup)$/.test(p) && r.status === 200) {
      try { var j = JSON.parse(dec.decode(r.body)); if (j && typeof j.token === 'string') tokens.set(j.token); } catch (e) { /* pas du JSON */ }
    }
    if (method === 'POST' && p === '/api/auth/logout') tokens.clear();
    if (r.status === 401 && p === '/api/me') tokens.clear();
  }
  async function tfetch(input, init) {
    init = init || {};
    var method = String(init.method || (input && input.method) || 'GET').toUpperCase();
    var path = toPath(input);
    var r;
    try {
      r = await raw(method, path, headersOf(init.headers), bodyBytes(init.body), init.signal);
    } catch (e) {
      if (e && e.name === 'AbortError') throw e;
      throw new TypeError('Failed to fetch (tunnel : ' + ((e && e.message) || e) + ')');
    }
    track(method, path, r);
    var nullBody = r.status === 204 || r.status === 304 || method === 'HEAD';
    var res = new Response(nullBody ? null : r.body, { status: r.status, statusText: STATUS_TEXT[r.status] || '', headers: r.headers });
    return res;
  }
  var transport = {
    fetch: tfetch,
    raw: raw,
    WebSocket: null,
    tokens: tokens
  };
  transport.WebSocket = makeWebSocketClass(getTunnel, whenReady, tokens);
  return transport;
}

// ---------- WebSocket au-dessus d'un canal « ws » ----------
function makeWebSocketClass(getTunnel, whenReady, tokens) {
  function TunnelWebSocket(url) {
    var self_ = this;
    this.url = String(url || '/ws');
    this.readyState = 0; this.protocol = ''; this.extensions = ''; this.bufferedAmount = 0; this.binaryType = 'blob';
    this.onopen = null; this.onmessage = null; this.onclose = null; this.onerror = null;
    this._ls = {}; this._dc = null; this._closed = false;
    var tun = getTunnel();
    var go = function (t) {
      if (self_._closed) return;
      var dc;
      try { dc = t.pc.createDataChannel('ws'); } catch (e) { self_._finish(1006, 'tunnel'); return; }
      dc.binaryType = 'arraybuffer';
      self_._dc = dc;
      dc.onopen = function () { dc.send(utf8(JSON.stringify({ t: 'open', auth: tokens.get() || '' })).buffer); };
      dc.onmessage = function (ev) {
        if (typeof ev.data === 'string') { if (self_.readyState === 1) self_._emit('message', { data: ev.data }); return; }
        var c = null; try { c = JSON.parse(new TextDecoder().decode(new Uint8Array(ev.data))); } catch (e) { return; }
        if (c && c.t === 'open' && self_.readyState === 0) { self_.readyState = 1; self_._emit('open', {}); }
        else if (c && c.t === 'close') self_._finish(Number(c.code) || 1006, String(c.reason || ''));
      };
      dc.onclose = function () { self_._finish(1006, ''); };
    };
    if (tun) setTimeout(function () { go(tun); }, 0);
    else whenReady(30000).then(go, function () { self_._finish(1006, 'tunnel'); });
  }
  TunnelWebSocket.CONNECTING = 0; TunnelWebSocket.OPEN = 1; TunnelWebSocket.CLOSING = 2; TunnelWebSocket.CLOSED = 3;
  TunnelWebSocket.prototype.CONNECTING = 0; TunnelWebSocket.prototype.OPEN = 1; TunnelWebSocket.prototype.CLOSING = 2; TunnelWebSocket.prototype.CLOSED = 3;
  TunnelWebSocket.prototype.send = function (data) {
    if (this.readyState !== 1) throw new Error('WebSocket non ouvert');
    this._dc.send(String(data));
  };
  TunnelWebSocket.prototype.close = function (code, reason) {
    if (this.readyState >= 2) return;
    this.readyState = 2;
    var dc = this._dc;
    try { if (dc && dc.readyState === 'open') dc.send(utf8(JSON.stringify({ t: 'close' })).buffer); } catch (e) { /* ignoré */ }
    var self_ = this;
    setTimeout(function () { try { if (dc) dc.close(); } catch (e) { /* ignoré */ } self_._finish(code || 1000, reason || ''); }, 50);
  };
  TunnelWebSocket.prototype._finish = function (code, reason) {
    if (this._closed) return;
    this._closed = true;
    var wasOpen = this.readyState === 1;
    this.readyState = 3;
    try { if (this._dc && this._dc.readyState !== 'closed') this._dc.close(); } catch (e) { /* ignoré */ }
    if (!wasOpen && code === 1006) this._emit('error', {});
    this._emit('close', { code: code, reason: reason, wasClean: code !== 1006 });
  };
  TunnelWebSocket.prototype._emit = function (type, init) {
    var ev = init; ev.type = type; ev.target = this;
    var h = this['on' + type];
    if (typeof h === 'function') { try { h.call(this, ev); } catch (e) { setTimeout(function () { throw e; }); } }
    (this._ls[type] || []).slice().forEach(function (fn) { try { fn.call(this, ev); } catch (e) { setTimeout(function () { throw e; }); } }, this);
  };
  TunnelWebSocket.prototype.addEventListener = function (type, fn) { (this._ls[type] = this._ls[type] || []).push(fn); };
  TunnelWebSocket.prototype.removeEventListener = function (type, fn) { this._ls[type] = (this._ls[type] || []).filter(function (f) { return f !== fn; }); };
  return TunnelWebSocket;
}
