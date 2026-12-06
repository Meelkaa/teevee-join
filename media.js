// Teevee, page de l'invitée : lecture vidéo à travers le tunnel (aucune adresse HTTP directe vers le Mac).
//
// Choix (du plus sûr au plus fragile) :
//  - HLS (réencodage, paliers) : hls.js avec un chargeur qui passe par le tunnel, sur Media Source Extensions
//    ou ManagedMediaSource (iPadOS 13+ : MSE ; iPhone iOS 17.1+ : ManagedMediaSource). Les octets ne quittent
//    jamais JavaScript : aucune dépendance au service worker.
//  - MP4 direct (fichier lisible tel quel, sans réencodage, requêtes Range) : servi à <video> par le service worker
//    de la page (join/sw.js), qui relaie chaque Range par le tunnel. S'il ne démarre pas (service worker absent,
//    lecteur qui ne passe pas par lui), on redemande au Mac une version HLS et on bascule sur hls.js.
//  - iPad sans MSE (iOS 12) : MP4 direct par le service worker (cas le plus courant : sans capacités déclarées, le
//    Mac préfère la recopie MP4 au réencodage) ; HLS natif par le service worker en dernier essai ; sinon message clair.
// Syntaxe ES2017 seulement.

var SEG_MAX = 4 * 1024 * 1024; // une réponse Range relayée au service worker : 4 Mio au plus
var FAKE_ORIGIN = 'https://tunnel.invalid'; // origine fictive donnée à hls.js : seul le chargeur du tunnel la lit

export var stats = { swRequests: 0, swBytes: 0, hlsRequests: 0, hlsBytes: 0, mode: null };

function mseKind() {
  if (self.MediaSource && typeof self.MediaSource.isTypeSupported === 'function') return 'mse';
  if (self.ManagedMediaSource) return 'mms';
  return null;
}
function pathOf(url) {
  var u = new URL(url, FAKE_ORIGIN);
  return u.pathname + u.search;
}
function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

// ---------- service worker : réponses aux requêtes de <video> ----------
/**
 * Branche le relais du service worker : le worker poste { t:'req', path, method, range } avec un port ;
 * la page répond { status, headers, body } (ArrayBuffer transféré).
 */
export function serveWorkerRequests(transport, hooks) {
  if (!('serviceWorker' in navigator)) return;
  navigator.serviceWorker.onmessage = function (ev) {
    var d = ev.data, port = ev.ports && ev.ports[0];
    if (!d || d.t !== 'req' || !port) return;
    relay(transport, d, hooks).then(function (out) {
      port.postMessage(out, out.body ? [out.body] : []);
    }, function (e) {
      port.postMessage({ status: 502, headers: { 'content-type': 'text/plain' }, body: null, error: String((e && e.message) || e) });
    });
  };
}
async function relay(transport, d, hooks) {
  var path = String(d.path || '');
  if (!/^\/(stream|api|img)\//.test(path)) return { status: 404, headers: {}, body: null };
  var headers = {};
  var isDirect = /^\/stream\/\d+\/direct/.test(path);
  var m = /^bytes=(\d+)-(\d*)$/.exec(String(d.range || '').trim());
  if (m) {
    var a = Number(m[1]), b = m[2] === '' ? a + SEG_MAX - 1 : Math.min(Number(m[2]), a + SEG_MAX - 1);
    headers.range = 'bytes=' + a + '-' + b;
  } else if (isDirect) headers.range = 'bytes=0-' + (SEG_MAX - 1);
  var r = await transport.raw(d.method === 'HEAD' ? 'HEAD' : 'GET', path, headers);
  stats.swRequests++; stats.swBytes += r.body.length;
  if ((r.status === 401 || r.status === 403) && hooks && hooks.onMediaDenied) hooks.onMediaDenied(path);
  var body = r.body;
  var type = String(r.headers['content-type'] || '');
  if (/mpegurl/i.test(type)) {
    // Playlists : les adresses relatives restent sous le service worker ; les absolues (« /stream/… ») y sont ramenées.
    var base = d.base || '';
    var text = new TextDecoder().decode(body).split('\n').map(function (line) {
      if (line.charAt(0) === '/') return base + line;
      return line.replace(/URI="(\/[^"]*)"/g, function (_, p) { return 'URI="' + base + p + '"'; });
    }).join('\n');
    body = new TextEncoder().encode(text);
  }
  var out = {};
  Object.keys(r.headers).forEach(function (k) { if (/^(content-type|content-range|accept-ranges|cache-control|last-modified|etag)$/.test(k)) out[k] = r.headers[k]; });
  out['content-length'] = String(body.length);
  var buf = body.byteOffset === 0 && body.byteLength === body.buffer.byteLength ? body.buffer : body.slice().buffer;
  return { status: r.status, headers: out, body: buf };
}

// ---------- hls.js : chargé depuis le Mac, par le tunnel ----------
var hlsPromise = null;
function loadHls(transport) {
  if (self.Hls) return Promise.resolve(self.Hls);
  if (!hlsPromise) {
    hlsPromise = transport.raw('GET', '/vendor/hls.min.js', {}).then(function (r) {
      if (r.status !== 200) throw new Error('hls.js indisponible (' + r.status + ')');
      return new Promise(function (resolve, reject) {
        var url = URL.createObjectURL(new Blob([r.body], { type: 'text/javascript' }));
        var s = document.createElement('script');
        s.src = url;
        s.onload = function () { URL.revokeObjectURL(url); if (self.Hls) resolve(self.Hls); else reject(new Error('hls.js')); };
        s.onerror = function () { reject(new Error('hls.js')); };
        document.head.appendChild(s);
      });
    });
    hlsPromise.catch(function () { hlsPromise = null; });
  }
  return hlsPromise;
}
function newStats() {
  return { aborted: false, loaded: 0, retry: 0, total: 0, chunkCount: 0, bwEstimate: 0, loading: { start: 0, first: 0, end: 0 }, parsing: { start: 0, end: 0 }, buffering: { start: 0, first: 0, end: 0 } };
}
/** Chargeur hls.js (playlists et segments) : chaque requête devient un flux du canal http. */
function makeLoader(transport) {
  function TunnelLoader(config) { this.config = config; this.context = null; this.callbacks = null; this.ctrl = null; this.timer = 0; this.stats = newStats(); this.headers = {}; }
  TunnelLoader.prototype.load = function (context, config, callbacks) {
    var self_ = this, st = this.stats;
    if (st.loading.start) throw new Error('chargeur déjà utilisé');
    this.context = context; this.callbacks = callbacks;
    st.loading.start = performance.now();
    var headers = {};
    if (context.rangeEnd) headers.range = 'bytes=' + context.rangeStart + '-' + (context.rangeEnd - 1);
    else if (context.rangeStart) headers.range = 'bytes=' + context.rangeStart + '-';
    var path;
    try {
      var u = new URL(context.url, FAKE_ORIGIN);
      if (u.origin !== FAKE_ORIGIN) throw new Error('adresse hors tunnel');
      path = u.pathname + u.search;
    } catch (e) { setTimeout(function () { callbacks.onError({ code: 0, text: e.message }, context, null, st); }); return; }
    this.ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    var policy = config && config.loadPolicy;
    var limit = (policy && policy.maxLoadTimeMs) || (config && config.timeout) || 0;
    if (limit) this.timer = setTimeout(function () { self_.abortInternal(); if (callbacks.onTimeout) callbacks.onTimeout(st, context, null); }, limit);
    transport.raw('GET', path, headers, undefined, this.ctrl ? this.ctrl.signal : undefined, function (n) {
      if (!st.loading.first) st.loading.first = Math.max(performance.now(), st.loading.start);
      st.loaded = n; st.chunkCount++;
    }).then(function (r) {
      clearTimeout(self_.timer);
      if (st.aborted) return;
      st.loading.end = Math.max(performance.now(), st.loading.first || st.loading.start);
      if (!st.loading.first) st.loading.first = st.loading.end;
      self_.headers = r.headers || {};
      if (r.status >= 200 && r.status < 300) {
        stats.hlsRequests++; stats.hlsBytes += r.body.length;
        var data = context.responseType === 'arraybuffer' ? r.body.buffer.slice(r.body.byteOffset, r.body.byteOffset + r.body.byteLength) : new TextDecoder().decode(r.body);
        st.loaded = st.total = r.body.length;
        callbacks.onSuccess({ url: context.url, data: data, code: r.status }, st, context, null);
      } else {
        callbacks.onError({ code: r.status, text: 'HTTP ' + r.status }, context, null, st);
      }
    }, function (e) {
      clearTimeout(self_.timer);
      if (st.aborted) return;
      callbacks.onError({ code: 0, text: (e && e.message) || 'tunnel' }, context, null, st);
    });
  };
  TunnelLoader.prototype.abortInternal = function () {
    clearTimeout(this.timer);
    this.stats.aborted = true;
    if (this.ctrl) try { this.ctrl.abort(); } catch (e) { /* ignoré */ }
  };
  TunnelLoader.prototype.abort = function () {
    this.abortInternal();
    if (this.callbacks && this.callbacks.onAbort) this.callbacks.onAbort(this.stats, this.context, null);
  };
  TunnelLoader.prototype.destroy = function () { this.abortInternal(); this.callbacks = null; this.context = null; };
  TunnelLoader.prototype.getCacheAge = function () { return null; };
  TunnelLoader.prototype.getResponseHeader = function (name) { return this.headers[String(name).toLowerCase()] || null; };
  return TunnelLoader;
}

function attachHls(transport, video, url, opts, msg) {
  return loadHls(transport).then(function (Hls) {
    if (!Hls || !Hls.isSupported || !Hls.isSupported()) throw new Error(msg.noMse);
    if (!self.MediaSource && self.ManagedMediaSource) video.disableRemotePlayback = true; // exigé par ManagedMediaSource (pas d'AirPlay)
    var L = opts.limits || {};
    var hls = new Hls({
      loader: makeLoader(transport), enableWorker: true,
      maxBufferLength: L.hlsAhead || 30, maxMaxBufferLength: L.hlsMax || 60, maxBufferSize: L.hlsBytes || 60 * 1000 * 1000, backBufferLength: L.hlsBack != null ? L.hlsBack : 30
    });
    stats.mode = 'hls.js+' + (mseKind() || 'mse');
    hls.on(Hls.Events.ERROR, function (_e, data) {
      var code = data.response && data.response.code;
      if (data.type === Hls.ErrorTypes.NETWORK_ERROR && (code === 401 || code === 403) && opts.onExpired) { opts.onExpired(!!data.fatal); return; }
      if (!data.fatal) return;
      if (data.type === Hls.ErrorTypes.NETWORK_ERROR) hls.startLoad();
      else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) hls.recoverMediaError();
      else if (opts.onFatal) opts.onFatal(new Error(msg.error));
    });
    hls.loadSource(FAKE_ORIGIN + url);
    hls.attachMedia(video);
    return function () { try { hls.destroy(); } catch (e) { /* ignoré */ } };
  });
}

/** Attend que <video> sache lire (métadonnées) ; false après ms ou sur erreur. */
function playable(video, ms) {
  return new Promise(function (resolve) {
    if (video.readyState >= 1) { resolve(true); return; }
    var done = function (v) { clearTimeout(tm); video.removeEventListener('loadedmetadata', ok); video.removeEventListener('error', ko); resolve(v); };
    var ok = function () { done(true); }, ko = function () { done(false); };
    var tm = setTimeout(function () { done(video.readyState >= 1); }, ms);
    video.addEventListener('loadedmetadata', ok); video.addEventListener('error', ko);
  });
}

// ---------- sous-titres : WebVTT par le tunnel, en adresses blob ----------
async function tunnelTracks(transport, video, pb) {
  var subs = pb.subtitles || [];
  var tracks = Array.prototype.slice.call(video.querySelectorAll('track'));
  await Promise.all(tracks.map(async function (tr, i) {
    var s = subs[i]; if (!s || !s.url) return;
    try {
      var r = await transport.raw('GET', pathOf(s.url), {});
      if (r.status !== 200) return;
      var blobUrl = URL.createObjectURL(new Blob([r.body], { type: 'text/vtt' }));
      var mode = tr.track ? tr.track.mode : 'disabled';
      tr.src = blobUrl;
      if (tr.track) tr.track.mode = mode;
    } catch (e) { /* sous-titre indisponible */ }
  }));
}

/**
 * Remplace attachSource de web/js/player.js quand la page tourne à travers le tunnel.
 * env : { transport, sw: { active, url(path) }, messages }.
 */
export function createAttach(env) {
  var msg = env.messages;
  return async function attachSource(video, pb, opts) {
    opts = opts || {};
    var cleanups = [];
    var cleanup = function () { cleanups.splice(0).forEach(function (f) { try { f(); } catch (e) { /* ignoré */ } }); };
    // Les <track> ont déjà été posés par le lecteur avec l'adresse du Mac : jamais chargés (mode « disabled »), on les remplace.
    var subsReady = tunnelTracks(env.transport, video, pb);
    var url = String(pb.url || '');
    var isHls = pb.mode === 'hls' || /\.m3u8(\?|$)/.test(url);
    var mse = mseKind();
    var sw = env.sw;
    try {
      if (isHls && mse) {
        cleanups.push(await attachHls(env.transport, video, url, opts, msg));
      } else if (!isHls && sw.active()) {
        stats.mode = 'sw-direct';
        video.src = sw.url(url);
        cleanups.push(function () { try { video.removeAttribute('src'); video.load(); } catch (e) { /* ignoré */ } });
        // Garde-fou : si le lecteur ne démarre pas par le service worker, version HLS par MSE (si possible).
        if (mse) {
          playable(video, 12000).then(async function (ok) {
            if (ok || !cleanups.length) return;
            cleanup();
            try { var alt = await hlsFallback(env.transport, url); cleanups.push(await attachHls(env.transport, video, alt, opts, msg)); }
            catch (e) { if (opts.onFatal) opts.onFatal(new Error(msg.cannotPlay)); }
          });
        } else {
          playable(video, 15000).then(function (ok) { if (!ok && cleanups.length && opts.onFatal) opts.onFatal(new Error(msg.cannotPlayOld)); });
        }
      } else if (!isHls && mse) {
        cleanups.push(await attachHls(env.transport, video, await hlsFallback(env.transport, url), opts, msg));
      } else if (isHls && sw.active() && video.canPlayType('application/vnd.apple.mpegurl')) {
        // iPad sans MSE : HLS natif par le service worker, quand le lecteur de Safari passe par lui.
        stats.mode = 'sw-hls';
        video.src = sw.url(url);
        cleanups.push(function () { try { video.removeAttribute('src'); video.load(); } catch (e) { /* ignoré */ } });
        playable(video, 15000).then(function (ok) { if (!ok && cleanups.length && opts.onFatal) opts.onFatal(new Error(msg.cannotPlayOld)); });
      } else {
        throw new Error(msg.cannotPlayOld);
      }
    } catch (e) {
      cleanup();
      throw e instanceof Error ? e : new Error(msg.cannotPlay);
    }
    await Promise.race([subsReady, sleep(3000)]);
    return cleanup;
  };
}

/** MP4 direct impossible ici : on redemande la même vidéo en HLS (palier le plus haut, plafonné à la source par le Mac). */
async function hlsFallback(transport, directUrl) {
  var m = /^\/stream\/(\d+)\//.exec(directUrl);
  if (!m) throw new Error('adresse inattendue');
  var audio = /[?&]audio=(\d+)/.exec(directUrl);
  var r = await transport.raw('GET', '/api/items/' + m[1] + '/playback?quality=1080p' + (audio ? '&audio=' + audio[1] : ''), { accept: 'application/json' });
  var j = JSON.parse(new TextDecoder().decode(r.body));
  if (r.status !== 200 || !j || j.mode !== 'hls' || !j.url) throw new Error('HLS indisponible');
  return j.url;
}
