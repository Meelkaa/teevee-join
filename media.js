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

var SEG_MAX = 4 * 1024 * 1024; // une réponse Range relayée au service worker : 4 Mio au plus…
var SEG_MIN = 512 * 1024;      // … et environ une seconde du débit constaté : rien n'est affiché avant qu'elle soit entière
var segSize = 1024 * 1024;
var swDeaf = false, refused = {}; // lecteur sourd au service worker (certains Safari) ; refus de décodage du fichier direct, par vidéo
var FAKE_ORIGIN = 'https://tunnel.invalid'; // origine fictive donnée à hls.js : seul le chargeur du tunnel la lit

export var stats = { swAsked: 0, swRequests: 0, swBytes: 0, hlsRequests: 0, hlsBytes: 0, mode: null };

function mseKind() {
  if (self.MediaSource && typeof self.MediaSource.isTypeSupported === 'function') return 'mse';
  if (self.ManagedMediaSource) return 'mms';
  return null;
}
function pathOf(url) {
  var u = new URL(url, FAKE_ORIGIN);
  return u.pathname + u.search;
}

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
    stats.swAsked++;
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
    var a = Number(m[1]), b = m[2] === '' ? a + segSize - 1 : Math.min(Number(m[2]), a + segSize - 1);
    headers.range = 'bytes=' + a + '-' + b;
  } else if (isDirect) headers.range = 'bytes=0-' + (segSize - 1);
  var method = d.method === 'HEAD' ? 'HEAD' : 'GET', t0 = Date.now(), r;
  try { r = await transport.raw(method, path, headers); } catch (e) {
    if (!e || e.code !== 'network') throw e;
    t0 = Date.now(); r = await transport.raw(method, path, headers); // tunnel tombé en route : même demande par le suivant, sans erreur dans le lecteur
  }
  if (r.body.length >= SEG_MIN / 2) segSize = Math.round(Math.max(SEG_MIN, Math.min(SEG_MAX, (segSize + r.body.length * 1000 / Math.max(1, Date.now() - t0)) / 2)));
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
var hlsPromise = null, libTransfer = null; // libTransfer : premier gros transfert par le tunnel, donc première mesure du lien
function loadHls(transport) {
  if (self.Hls) return Promise.resolve(self.Hls);
  if (!hlsPromise) {
    var asked = performance.now(); // fichier déjà prêt sur le Mac : de la demande à la fin, sans se fier au premier octet (page occupée à démarrer)
    // Un canal qui démarre monte en débit : le début du transfert (aller-retour, montée) faisait passer un bon lien pour un lien à 2 Mb/s, donc
    // un premier palier de 240p. Seule compte la fin, à partir du premier tiers reçu ; trois fois la moyenne au plus, si tout arrive d'un bloc.
    var tiers = null;
    hlsPromise = transport.raw('GET', '/vendor/hls.min.js', {}, undefined, undefined, function (n) {
      if (!tiers && n > 150 * 1024) tiers = { n: n, at: performance.now() };
    }).then(function (r) {
      var fin = performance.now(), ms = fin - asked, reste = tiers ? r.body.length - tiers.n : 0;
      if (reste > 128 * 1024) ms = Math.max(ms / 3, Math.min(ms, (fin - tiers.at) * r.body.length / reste));
      libTransfer = { bytes: r.body.length, ms: ms };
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
    if (this.context) throw new Error('chargeur déjà utilisé');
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
      self_.done = true;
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
    if (this.done) return; // hls.js détruit aussi un chargeur qui a fini : le dire « abandonné » lui faisait jeter toutes ses mesures de débit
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
    var D = opts.debit; // web/js/debit.js, venu du Mac : débit du lien sans le temps de conversion (absent d'une version plus ancienne de l'app)
    if (D && libTransfer) D.noterTransfert(libTransfer.bytes, libTransfer.ms);
    var hls = new Hls(D ? D.reglages(makeLoader(transport), L, opts.depart) : {
      loader: makeLoader(transport), enableWorker: true,
      maxBufferLength: L.hlsAhead || 30, maxMaxBufferLength: L.hlsMax || 60, maxBufferSize: L.hlsBytes || 60 * 1000 * 1000, backBufferLength: L.hlsBack != null ? L.hlsBack : 30
    });
    if (D) D.piloter(hls, Hls, video);
    stats.mode = 'hls.js+' + (mseKind() || 'mse');
    var httpFails = 0, reloadTimer = 0;
    var diag = opts.onDiag || function () {}; // journal de l'appareil (web/js/journal.js) : valeurs techniques seulement
    hls.on(Hls.Events.FRAG_LOADED, function (_e, d) {
      httpFails = 0; var f = d.frag || {}, s = f.stats || {}, l = s.loading || {};
      diag('segment', D ? D.noteSegment(f) : { segment: f.sn, niveau: f.level, octets: s.total, ms: (l.end || 0) - (l.start || 0) });
    });
    hls.on(Hls.Events.LEVEL_SWITCHED, function (_e, d) { diag('palier', { niveau: d.level }); });
    hls.on(Hls.Events.ERROR, function (_e, data) {
      var code = data.response && data.response.code;
      diag('erreur', { fatal: !!data.fatal, type: data.type, detail: data.details, statut: code, segment: data.frag && data.frag.sn });
      if (data.type === Hls.ErrorTypes.NETWORK_ERROR && (code === 401 || code === 403) && opts.onExpired) { opts.onExpired(!!data.fatal); return; }
      if (!data.fatal) return;
      if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
        // Refus répété du Mac : on le dit au lieu de tourner sans fin. Une coupure réseau (pas de code) se réessaie toujours.
        var manifest = /^manifest/.test(data.details || '');
        if (code === 507) { hls.stopLoad(); if (opts.onFatal) opts.onFatal(new Error(msg.disk || msg.error)); }
        else if (code >= 400 && (manifest || ++httpFails > 2)) { hls.stopLoad(); if (opts.onFatal) opts.onFatal(new Error(msg.error)); }
        else if (manifest) { clearTimeout(reloadTimer); reloadTimer = setTimeout(function () { hls.loadSource(FAKE_ORIGIN + url); }, 3000); }
        else hls.startLoad();
      } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) hls.recoverMediaError();
      else if (opts.onFatal) opts.onFatal(new Error(msg.error));
    });
    hls.loadSource(FAKE_ORIGIN + url);
    hls.attachMedia(video);
    return function () { clearTimeout(reloadTimer); try { hls.destroy(); } catch (e) { /* ignoré */ } };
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
// Seule la piste affichée est demandée, une fois l'image là : extraire des sous-titres intégrés fait relire tout le film au Mac, et les
// demander tous d'emblée retardait la première image.
function tunnelTracks(transport, video, pb) {
  var subs = pb.subtitles || [], asked = {}, off = false;
  var tracks = Array.prototype.slice.call(video.querySelectorAll('track'));
  tracks.forEach(function (tr) { tr.removeAttribute('src'); });
  function check() {
    if (off || video.readyState < 2) return;
    tracks.forEach(function (tr, i) { if (tr.track && tr.track.mode !== 'disabled' && subs[i] && subs[i].url && !asked[i]) load(tr, i); });
  }
  async function load(tr, i) {
    asked[i] = true;
    try {
      var r = await transport.raw('GET', pathOf(subs[i].url), {});
      if (r.status !== 200) throw new Error(String(r.status));
      if (!off) tr.src = URL.createObjectURL(new Blob([r.body], { type: 'text/vtt' }));
    } catch (e) { setTimeout(function () { asked[i] = false; check(); }, 15000); /* sous-titre indisponible : redemandé plus tard */ }
  }
  var timer = setInterval(check, 500); // iOS 12 n'annonce pas toujours « change » sur textTracks
  video.addEventListener('loadeddata', check);
  return function () { off = true; clearInterval(timer); video.removeEventListener('loadeddata', check); };
}

/**
 * Remplace attachSource de web/js/player.js quand la page tourne à travers le tunnel.
 * env : { transport, sw: { active, url(path) }, messages }.
 */
export function createAttach(env) {
  var msg = env.messages;
  // Lecteur chargé d'avance, une fois l'accueil affiché : 600 Ko de moins à attendre au premier film, et le lien est déjà mesuré.
  if (mseKind()) setTimeout(function () { loadHls(env.transport).catch(function () { /* redemandé à la lecture */ }); }, 1500);
  return async function attachSource(video, pb, opts) {
    opts = opts || {};
    var cleanups = [], gone = false;
    var cleanup = function () { cleanups.splice(0).forEach(function (f) { try { f(); } catch (e) { /* ignoré */ } }); };
    // Les <track> ont déjà été posés par le lecteur avec l'adresse du Mac : jamais chargés (mode « disabled »), on les remplace.
    var stopSubs = tunnelTracks(env.transport, video, pb);
    var url = String(pb.url || '');
    var item = (/^\/stream\/(\d+)\//.exec(url) || [])[1] || '';
    var isHls = pb.mode === 'hls' || /\.m3u8(\?|$)/.test(url);
    var mse = mseKind();
    var sw = env.sw;
    try {
      if (isHls && mse) {
        cleanups.push(await attachHls(env.transport, video, url, opts, msg));
      } else if (!isHls && sw.active() && !(mse && (swDeaf || refused[item] >= 2))) {
        stats.mode = 'sw-direct';
        var served = stats.swAsked;
        video.src = sw.url(url);
        cleanups.push(function () { try { video.removeAttribute('src'); video.load(); } catch (e) { /* ignoré */ } });
        // Garde-fou : si le lecteur ne démarre pas par le service worker, version HLS par MSE (si possible).
        if (mse) {
          playable(video, 5000).then(async function (ok) {
            if (!ok && !video.error && stats.swAsked > served) ok = await playable(video, 25000); // il est bien servi : lien lent, on patiente
            if (ok || gone) return;
            if (stats.swAsked === served) swDeaf = true; // le lecteur ne passe pas par le service worker : inutile de réessayer
            else refused[item] = (refused[item] || 0) + 1;
            if (video.error) return; // le client recharge de lui-même (web/js/views/play.js) et revient ici, vers la bonne version
            cleanup();
            try {
              var alt = await hlsFallback(env.transport, url, pb); if (gone) return;
              var off = await attachHls(env.transport, video, alt, opts, msg); if (gone) off(); else cleanups.push(off);
            } catch (e) { if (!gone && opts.onFatal) opts.onFatal(new Error(msg.cannotPlay)); }
          });
        } else {
          playable(video, 15000).then(function (ok) { if (!ok && cleanups.length && opts.onFatal) opts.onFatal(new Error(msg.cannotPlayOld)); });
        }
      } else if (!isHls && mse) {
        cleanups.push(await attachHls(env.transport, video, await hlsFallback(env.transport, url, pb), opts, msg));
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
      cleanup(); stopSubs();
      throw e instanceof Error ? e : new Error(msg.cannotPlay);
    }
    return function () { gone = true; stopSubs(); cleanup(); };
  };
}

/** MP4 direct impossible ici : on redemande la même vidéo en HLS (paliers si le lien est lent, sinon le plus haut). */
async function hlsFallback(transport, directUrl, pb) {
  var m = /^\/stream\/(\d+)\//.exec(directUrl);
  if (!m) throw new Error('adresse inattendue');
  var audio = /[?&]audio=(\d+)/.exec(directUrl), op = /[?&]op=([\w-]+)/.exec(directUrl); // op : numéro d'opération du journal
  var ask = async function (quality) {
    var r = await transport.raw('GET', '/api/items/' + m[1] + '/playback?direct=0&cap=' + (pb.quality && pb.quality.cap || '1080p') + '&quality=' + quality + (audio ? '&audio=' + audio[1] : '') + (op ? '&op=' + op[1] : ''), { accept: 'application/json' });
    return r.status === 200 ? JSON.parse(new TextDecoder().decode(r.body)) : null;
  };
  var j = await ask('auto'); // la liste à paliers, sans dépasser le réglage de la personne (un Mac plus ancien ne la rend que si le lien est lent)
  if (!j || j.mode !== 'hls') j = await ask('1080p');
  if (!j || j.mode !== 'hls' || !j.url) throw new Error('HLS indisponible');
  return j.url;
}
