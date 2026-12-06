// Teevee, page de l'invitée : lit le lien (fragment), se connecte au Mac de l'hôte par le tunnel WebRTC,
// puis charge le client web habituel, qui passe par le tunnel sans le savoir (window.__teeveeTransport).
// Syntaxe ES2017 seulement (iOS 12.2).
import { fromB64u } from './crypto.js';
import { connect, createTransport } from './tunnel.js';
import { loadClient } from './loader.js';
import { createAttach, serveWorkerRequests, stats as mediaStats } from './media.js';

var CFG = self.TEEVEE_JOIN || {};
var SIGNAL = String(CFG.signal || 'https://ntfy.sh');
var HOST = String(CFG.hostName || '').trim();
var LAST_KEY = 'teevee.join.last';

var $ = function (id) { return document.getElementById(id); };
var store = {
  get: function (k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
  set: function (k, v) { try { localStorage.setItem(k, v); } catch (e) { /* navigation privée */ } },
  del: function (k) { try { localStorage.removeItem(k); } catch (e) { /* navigation privée */ } }
};
var who = function () { return HOST || 'ton hôte'; };
var state = { step: 'start', path: null, tunnel: null, waiters: [], transport: null, link: null, attempt: 0 };
self.__teeveeJoin = { state: state, media: mediaStats };

// ---------- interface ----------
var MSG = {
  bad_link: ['Lien incomplet', 'Ce lien d\'invitation est incomplet ou abîmé. Demande à ' + who() + ' de te le renvoyer.'],
  no_webrtc: ['Navigateur non compatible', 'Ce navigateur ne permet pas la connexion directe (WebRTC). Ouvre le lien dans Safari ou Chrome, à jour.'],
  fingerprint: ['Connexion refusée', 'L\'appareil qui a répondu n\'est pas le Mac de l\'invitation (empreinte de sécurité différente). Par prudence, la connexion a été coupée.'],
  suspended: ['Accès suspendus', who().charAt(0).toUpperCase() + who().slice(1) + ' a suspendu les accès pour le moment. Réessaie un peu plus tard.'],
  rate_limited: ['Trop de tentatives', 'Patiente une minute avant de réessayer.'],
  replaced: ['Connexion reprise ailleurs', 'Cette invitation vient d\'être ouverte sur un autre appareil.'],
  ice_failed: ['Échec de connexion', 'Impossible de joindre le Mac, ni en direct ni par un relais. Vérifie ta connexion Internet et réessaie.'],
  used: ['Invitation déjà utilisée', 'Ce lien a déjà servi sur un autre appareil ou navigateur. Demande à ' + who() + ' de t\'envoyer un nouveau lien.'],
  client: ['Chargement impossible', 'La connexion est établie, mais Teevee n\'a pas pu se charger. Réessaie.'],
  generic: ['Échec de connexion', 'La connexion n\'a pas abouti. Réessaie dans un instant.']
};
function show(step, title, text, opts) {
  opts = opts || {};
  state.step = step;
  document.documentElement.setAttribute('data-join', step);
  $('join-title').textContent = title;
  $('join-text').textContent = text || '';
  $('join-hint').textContent = opts.hint || '';
  $('join-spinner').hidden = !opts.busy;
  $('join-retry').hidden = !opts.retry;
}
function setPath(path) {
  state.path = path;
  document.documentElement.setAttribute('data-tunnel', path);
  var pill = $('join-pill');
  pill.className = 'pill ' + path;
  pill.textContent = path === 'direct' ? 'Connexion directe' : path === 'relay' ? 'Via relais' : path === 'failed' ? 'Échec de connexion' : 'Reconnexion…';
  pill.hidden = false;
}
function fail(code) {
  var m = MSG[code] || MSG.generic;
  setPath('failed');
  show('error', m[0], m[1], { retry: code !== 'bad_link' && code !== 'used' && code !== 'no_webrtc' });
}
function flash(path) {
  var t = $('tunnel-toast');
  t.className = 'tunnel-toast ' + path;
  t.textContent = path === 'direct' ? 'Connexion directe' : path === 'relay' ? 'Connecté via relais' : path === 'lost' ? 'Connexion au Mac perdue. Reconnexion…' : 'Échec de connexion';
  t.hidden = false;
  clearTimeout(flash.tm);
  if (path === 'direct' || path === 'relay') flash.tm = setTimeout(function () { t.hidden = true; }, 3500);
}

// ---------- lien ----------
function readLink() {
  var frag = location.hash.replace(/^#/, '');
  var p = null;
  if (/(^|&)k=/.test(frag)) {
    p = new URLSearchParams(frag);
    // Le fragment ne part vers aucun serveur ; on l'efface tout de même de la barre d'adresse et de l'historique.
    try { history.replaceState(null, '', location.pathname + location.search); } catch (e) { /* ignoré */ }
  } else {
    var last = store.get(LAST_KEY); // ouverture depuis l'écran d'accueil : dernier lien reçu
    if (last) p = new URLSearchParams(last);
  }
  if (!p) return null;
  var link = { v: p.get('v'), h: p.get('h'), i: p.get('i'), k: fromB64u(p.get('k'), 32), f: fromB64u(p.get('f'), 32) };
  if (link.v !== '1' || !/^[A-Za-z0-9_-]{8,32}$/.test(link.h || '') || !/^[A-Za-z0-9_-]{8,32}$/.test(link.i || '') || !link.k || !link.f) return null;
  store.set(LAST_KEY, 'v=1&h=' + link.h + '&i=' + link.i + '&k=' + p.get('k') + '&f=' + p.get('f'));
  return link;
}

// ---------- service worker (lecture MP4 directe, iPad sans MSE) ----------
var swBase = new URL('./', location.href).pathname;
var sw = {
  active: function () { return !!(navigator.serviceWorker && navigator.serviceWorker.controller) && !CFG.noServiceWorker; },
  url: function (path) { return swBase + 'tv' + path; }
};
function registerWorker() {
  if (!('serviceWorker' in navigator) || CFG.noServiceWorker || !self.isSecureContext) return Promise.resolve(false);
  return navigator.serviceWorker.register('sw.js', { scope: './' }).then(function () {
    if (navigator.serviceWorker.controller) return true;
    return new Promise(function (resolve) {
      var tm = setTimeout(function () { resolve(false); }, 4000);
      navigator.serviceWorker.addEventListener('controllerchange', function () { clearTimeout(tm); resolve(true); });
    });
  }).catch(function () { return false; });
}

// ---------- connexion ----------
function whenReady(ms) {
  if (state.tunnel && state.tunnel.isOpen()) return Promise.resolve(state.tunnel);
  return new Promise(function (resolve, reject) {
    var w = function (t) { clearTimeout(tm); resolve(t); };
    var tm = setTimeout(function () { state.waiters = state.waiters.filter(function (x) { return x !== w; }); reject(new Error('tunnel indisponible')); }, ms);
    state.waiters.push(w);
  });
}
async function open(link, quiet) {
  var t = await connect(link, {
    signal: SIGNAL,
    pureCrypto: !!CFG.pureCrypto,
    onStep: function (step, info) {
      if (quiet) return;
      if (step === 'waiting') {
        var hint = '';
        if (info.clockSuspect) hint = 'L\'heure de cet appareil semble décalée. Vérifie Réglages > Général > Date et heure (réglage automatique).';
        else if (info.elapsed > 15000) hint = 'Le Mac de ' + who() + ' doit être allumé, avec Teevee ouvert.';
        show('waiting', 'En attente de ' + who() + '…', 'Connexion sécurisée de bout en bout.', { busy: true, hint: hint });
      } else if (step === 'connecting') show('connecting', 'Connexion…', 'Recherche du chemin le plus direct.', { busy: true });
    }
  });
  state.tunnel = t;
  setPath(t.path);
  state.waiters.splice(0).forEach(function (w) { w(t); });
  t.onClose(function (reason) { if (state.tunnel === t) { state.tunnel = null; lost(reason); } });
  return t;
}
async function lost(reason) {
  if (reason === 'fingerprint') { fail('fingerprint'); return; }
  setPath('lost'); flash('lost');
  for (var i = 0; i < 1000 && !state.tunnel; i++) {
    await new Promise(function (r) { setTimeout(r, Math.min(15000, 1000 * Math.pow(2, Math.min(i, 4)))); });
    try { var t = await open(state.link, true); flash(t.path); return; } catch (e) {
      if (e && (e.code === 'fingerprint' || e.code === 'suspended')) { flash('failed'); fail(e.code); return; }
    }
  }
}

async function main() {
  var link = readLink();
  if (!link) { fail('bad_link'); return; }
  state.link = link;
  var tokenKey = 'teevee.join.' + link.h + '.token';
  var tokens = { get: function () { return store.get(tokenKey); }, set: function (v) { store.set(tokenKey, v); }, clear: function () { store.del(tokenKey); } };
  var transport = createTransport(function () { return state.tunnel && state.tunnel.isOpen() ? state.tunnel : null; }, whenReady, tokens);
  state.transport = transport;
  transport.attachSource = createAttach({
    transport: transport, sw: sw,
    messages: {
      noMse: 'Cet appareil ne sait pas lire cette vidéo à distance.',
      error: 'Lecture impossible.',
      cannotPlay: 'Impossible de lire cette vidéo à travers la connexion.',
      cannotPlayOld: 'Cet iPad est trop ancien pour lire cette vidéo à distance. Mets à jour iPadOS (13 ou plus récent) si possible.'
    }
  });
  serveWorkerRequests(transport, {});
  var swReady = registerWorker();

  show('start', 'Teevee', 'Préparation de la connexion…', { busy: true });
  var t;
  try { t = await open(link, false); } catch (e) { fail((e && e.code) || 'generic'); return; }
  flash(t.path);
  show('loading', 'Connecté', 'Chargement de Teevee…', { busy: true });

  // Session : jeton gardé pour cet hôte s'il est encore valable, sinon le code d'invitation transmis par le Mac.
  var route = '#/';
  if (tokens.get()) {
    try { var me = await transport.raw('GET', '/api/me', {}); if (me.status === 401) tokens.clear(); } catch (e) { /* on garde le jeton */ }
  }
  if (!tokens.get()) {
    if (t.config.invite) route = '#/invite/' + encodeURIComponent(t.config.invite);
    else { fail('used'); return; }
  }
  try { history.replaceState(null, '', location.pathname + location.search + route); } catch (e) { location.replace(route); }

  await Promise.race([swReady, new Promise(function (r) { setTimeout(r, 4000); })]);
  self.__teeveeTransport = transport;
  try {
    state.client = await loadClient(transport, { legacy: !!CFG.legacy });
  } catch (e) { fail('client'); return; }
  document.documentElement.setAttribute('data-join', 'app');
  $('join').hidden = true;
}

$('join-retry').addEventListener('click', function () { location.reload(); });
main();
