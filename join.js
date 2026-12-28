// Teevee, page de l'invitée : lit le lien (fragment), se connecte au Mac de l'hôte par le tunnel WebRTC,
// puis charge le client web habituel, qui passe par le tunnel sans le savoir (window.__teeveeTransport).
// Syntaxe ES2017 seulement (iOS 12.2).
import { fromB64u, openSession } from './crypto.js';
import { connect, createTransport } from './tunnel.js';
import { loadClient } from './loader.js';
import { createAttach, serveWorkerRequests, stats as mediaStats } from './media.js';

var CFG = self.TEEVEE_JOIN || {};
var SIGNAL = String(CFG.signal || 'https://teevee-boite.9rc9kdhb2v.workers.dev');
var HOST = String(CFG.hostName || '').trim();
var LAST_KEY = 'teevee.join.last';

var $ = function (id) { return document.getElementById(id); };
var store = {
  get: function (k) { try { return localStorage.getItem(k); } catch (e) { return null; } },
  set: function (k, v) { try { localStorage.setItem(k, v); } catch (e) { /* navigation privée */ } },
  del: function (k) { try { localStorage.removeItem(k); } catch (e) { /* navigation privée */ } },
  keys: function () { try { return Object.keys(localStorage); } catch (e) { return []; } }
};
var state = { step: 'start', path: null, tunnel: null, waiters: [], transport: null, link: null, attempt: 0 };
self.__teeveeJoin = { state: state, media: mediaStats };
// Étapes de connexion, reprises par le journal du client (web/js/journal.js) dès qu'il est chargé. Jamais le lien, son secret ni une adresse.
var steps = self.__teeveeEtapes = [];
var born = Date.now();
function step(niv, code, msg, ctx) { steps.push({ at: Date.now(), niv: niv, code: code, msg: msg, ctx: Object.assign({ depuis_ms: Date.now() - born }, ctx) }); }

// ---------- textes (français, anglais, russe : cette page s'affiche avant le client) ----------
var TEXTS = {
  fr: {
    host: 'ton hôte',
    bad_link: ['Lien incomplet', 'Ce lien d\'invitation est incomplet ou abîmé. Demande à {who} de te le renvoyer.'],
    no_link: ['Il manque ton lien', 'Touche le lien reçu dans ton message pour revenir ici. S\'il ne marche plus, demande à {who} de te le renvoyer.'],
    no_webrtc: ['Navigateur non compatible', 'Teevee ne peut pas se connecter depuis ce navigateur. Ouvre cette page dans Safari ou Chrome, à jour.'],
    fingerprint: ['Connexion refusée', 'L\'appareil qui a répondu n\'est pas le Mac de l\'invitation (empreinte de sécurité différente). Par prudence, la connexion a été coupée.'],
    suspended: ['Accès suspendus', 'Les accès sont suspendus pour le moment. Réessaie un peu plus tard, ou préviens {who}.'],
    rate_limited: ['Trop de tentatives', 'Patiente une minute avant de réessayer.'],
    replaced: ['Connexion reprise ailleurs', 'Cette invitation vient d\'être ouverte sur un autre appareil.'],
    ice_failed: ['Échec de connexion', 'Ton réseau et celui du Mac refusent de se parler directement. C\'est fréquent en 4G ou sur un Wi-Fi d\'hôtel : passe sur un autre réseau (un Wi-Fi si tu es en 4G, la 4G si tu es en Wi-Fi), puis réessaie.'],
    used: ['Lien à renouveler', 'Ce lien a déjà servi ailleurs ou n\'est plus valable. Demande à {who} de t\'en envoyer un nouveau.'],
    removed: ['Accès refusé ou retiré', 'Ta demande n\'a pas été acceptée, ou ton accès a été retiré. Demande un nouveau lien à {who} si c\'est une erreur.'],
    client: ['Chargement impossible', 'La connexion est établie, mais Teevee n\'a pas pu se charger. Réessaie.'],
    generic: ['Échec de connexion', 'La connexion n\'a pas abouti. Réessaie dans un instant.'],
    direct: 'Connexion directe', relay: 'Via relais', viaRelay: 'Connecté via relais', failed: 'Échec de connexion', reconnecting: 'Reconnexion…', lost: 'Connexion au Mac perdue. Reconnexion…',
    lostLong: 'Toujours pas de liaison. Vérifie ta connexion ; le Mac de {who} doit être allumé, avec Teevee ouvert.',
    noBox: 'Le service qui relie les deux appareils ne répond pas. Vérifie ta connexion Internet ; nouvel essai automatique.',
    clock: 'L\'heure de cet appareil semble décalée. Vérifie Réglages > Général > Date et heure (réglage automatique).',
    macOn: 'Le Mac de {who} doit être allumé, avec Teevee ouvert. Si l\'attente dure, demande un nouveau lien.',
    waiting: 'En attente de {who}…', secure: 'Connexion sécurisée de bout en bout.', connecting: 'Connexion…', path: 'Recherche du chemin le plus direct.',
    preparing: 'Préparation de la connexion…', connected: 'Connecté', loading: 'Chargement de Teevee…', retry: 'Réessayer', copyDiag: 'Copier le diagnostic', copied: 'Copié',
    noMse: 'Cet appareil ne sait pas lire cette vidéo à distance.',
    disk: 'Le disque du Mac est presque plein. Demande à {who} d\'y libérer de la place, puis réessaie.',
    error: 'Le Mac n\'a pas pu envoyer la vidéo. Réessaie ; si cela continue, préviens {who}.',
    cannotPlay: 'La vidéo ne démarre pas à travers la connexion. Réessaie ; si cela continue, préviens {who}.',
    cannotPlayOld: 'Cet iPad est trop ancien pour lire cette vidéo à distance. Mets à jour iPadOS (13 ou plus récent) si possible.'
  },
  en: {
    host: 'your host',
    bad_link: ['Incomplete link', 'This invitation link is incomplete or damaged. Ask {who} to send it again.'],
    no_link: ['Your link is missing', 'Tap the link you received in your message to come back here. If it no longer works, ask {who} to send it again.'],
    no_webrtc: ['Unsupported browser', 'Teevee cannot connect from this browser. Open this page in an up-to-date Safari or Chrome.'],
    fingerprint: ['Connection refused', 'The device that answered is not the Mac from the invitation (different security fingerprint). The connection was cut as a precaution.'],
    suspended: ['Access paused', 'Access is paused for now. Try again a little later, or tell {who}.'],
    rate_limited: ['Too many attempts', 'Wait a minute before trying again.'],
    replaced: ['Opened elsewhere', 'This invitation has just been opened on another device.'],
    ice_failed: ['Connection failed', 'Your network and the Mac\'s network will not talk to each other directly. This is common on mobile data or hotel Wi-Fi: switch to another network (Wi-Fi if you are on mobile data, mobile data if you are on Wi-Fi), then try again.'],
    used: ['New link needed', 'This link was already used elsewhere or is no longer valid. Ask {who} for a new one.'],
    removed: ['Access refused or removed', 'Your request was not accepted, or your access was removed. Ask {who} for a new link if this is a mistake.'],
    client: ['Loading failed', 'You are connected, but Teevee could not load. Try again.'],
    generic: ['Connection failed', 'The connection did not succeed. Try again in a moment.'],
    direct: 'Direct connection', relay: 'Via relay', viaRelay: 'Connected via relay', failed: 'Connection failed', reconnecting: 'Reconnecting…', lost: 'Connection to the Mac lost. Reconnecting…',
    lostLong: 'Still not connected. Check your connection; {who}\'s Mac must be on, with Teevee open.',
    noBox: 'The service that links the two devices is not answering. Check your Internet connection; retrying automatically.',
    clock: 'This device\'s clock seems wrong. Check Settings > General > Date & Time (set automatically).',
    macOn: '{who}\'s Mac must be on, with Teevee open. If this takes long, ask for a new link.',
    waiting: 'Waiting for {who}…', secure: 'End-to-end secure connection.', connecting: 'Connecting…', path: 'Looking for the most direct route.',
    preparing: 'Preparing the connection…', connected: 'Connected', loading: 'Loading Teevee…', retry: 'Try again', copyDiag: 'Copy diagnostics', copied: 'Copied',
    noMse: 'This device cannot play this video remotely.',
    disk: 'The Mac\'s disk is almost full. Ask {who} to free up some space, then try again.',
    error: 'The Mac could not send the video. Try again; if it keeps happening, tell {who}.',
    cannotPlay: 'The video does not start over this connection. Try again; if it keeps happening, tell {who}.',
    cannotPlayOld: 'This iPad is too old to play this video remotely. Update iPadOS (13 or later) if you can.'
  },
  ru: {
    host: 'хозяин',
    bad_link: ['Неполная ссылка', 'Ссылка-приглашение неполная или повреждена. Попроси отправить её ещё раз (пригласил(а): {who}).'],
    no_link: ['Нет ссылки', 'Нажми на полученную ссылку в сообщении, чтобы вернуться сюда. Если она больше не работает, попроси отправить её ещё раз (пригласил(а): {who}).'],
    no_webrtc: ['Браузер не поддерживается', 'Teevee не может подключиться из этого браузера. Открой эту страницу в обновлённом Safari или Chrome.'],
    fingerprint: ['Соединение отклонено', 'Ответившее устройство — не тот Mac из приглашения (другой отпечаток безопасности). Из предосторожности соединение разорвано.'],
    suspended: ['Доступ приостановлен', 'Доступ временно приостановлен. Повтори попытку позже или сообщи хозяину ({who}).'],
    rate_limited: ['Слишком много попыток', 'Подожди минуту перед новой попыткой.'],
    replaced: ['Открыто на другом устройстве', 'Это приглашение только что открыли на другом устройстве.'],
    ice_failed: ['Не удалось подключиться', 'Твоя сеть и сеть Mac не могут соединиться напрямую. Так часто бывает в мобильной сети или в Wi-Fi гостиницы: перейди в другую сеть (на Wi-Fi вместо мобильной или наоборот) и повтори попытку.'],
    used: ['Нужна новая ссылка', 'Эта ссылка уже использована или больше не действует. Попроси новую (пригласил(а): {who}).'],
    removed: ['Доступ отклонён или закрыт', 'Запрос не принят, или доступ закрыт. Если это ошибка, попроси новую ссылку (пригласил(а): {who}).'],
    client: ['Не удалось загрузить', 'Соединение есть, но Teevee не загрузился. Повтори попытку.'],
    generic: ['Не удалось подключиться', 'Соединение не установлено. Повтори попытку чуть позже.'],
    direct: 'Прямое соединение', relay: 'Через ретранслятор', viaRelay: 'Подключено через ретранслятор', failed: 'Не удалось подключиться', reconnecting: 'Переподключение…', lost: 'Связь с Mac потеряна. Переподключение…',
    lostLong: 'Связи всё ещё нет. Проверь интернет; Mac хозяина ({who}) должен быть включён, а Teevee открыт.',
    noBox: 'Служба, которая связывает устройства, не отвечает. Проверь интернет; попытки продолжаются автоматически.',
    clock: 'Похоже, время на устройстве неверно. Проверь: Настройки > Основные > Дата и время (автоматически).',
    macOn: 'Mac хозяина ({who}) должен быть включён, а Teevee открыт. Если ждёшь долго, попроси новую ссылку.',
    waiting: 'Ждём подключения: {who}…', secure: 'Соединение защищено сквозным шифрованием.', connecting: 'Подключение…', path: 'Ищем самый прямой путь.',
    preparing: 'Подготовка соединения…', connected: 'Подключено', loading: 'Загрузка Teevee…', retry: 'Повторить', copyDiag: 'Скопировать диагностику', copied: 'Скопировано',
    noMse: 'Это устройство не может воспроизвести видео на расстоянии.',
    disk: 'Диск Mac почти заполнен. Попроси хозяина ({who}) освободить место и повтори попытку.',
    error: 'Mac не смог отправить видео. Повтори попытку; если не поможет, сообщи хозяину ({who}).',
    cannotPlay: 'Видео не запускается через это соединение. Повтори попытку; если не поможет, сообщи хозяину ({who}).',
    cannotPlayOld: 'Этот iPad слишком старый, чтобы воспроизвести видео на расстоянии. По возможности обнови iPadOS (13 или новее).'
  }
};
var LANG = String(navigator.language || 'fr').slice(0, 2).toLowerCase();
if (!TEXTS[LANG]) LANG = 'fr';
var T = TEXTS[LANG];
function fill(s) { var out = s.replace(/\{who\}/g, HOST || T.host); return out.charAt(0).toUpperCase() + out.slice(1); }
document.documentElement.lang = LANG;
$('join-retry').textContent = T.retry;

// ---------- interface ----------
function show(name, title, text, opts) {
  opts = opts || {};
  state.step = name;
  document.documentElement.setAttribute('data-join', name);
  $('join-title').textContent = title;
  $('join-text').textContent = text || '';
  $('join-hint').textContent = opts.hint || '';
  $('join-spinner').hidden = !opts.busy;
  $('join-retry').hidden = !opts.retry;
  $('join-diag').hidden = name !== 'error';
}
function setPath(path) {
  state.path = path;
  document.documentElement.setAttribute('data-tunnel', path);
  var pill = $('join-pill');
  pill.className = 'pill ' + path;
  pill.textContent = path === 'direct' ? T.direct : path === 'relay' ? T.relay : path === 'failed' ? T.failed : T.reconnecting;
  pill.hidden = false;
}
function fail(code) {
  var m = T[code] && typeof T[code] !== 'string' ? T[code] : T.generic;
  step('erreur', 'TUN-105', 'Connexion refusée ou impossible', { raison: String(code).slice(0, 23) });
  // « Ouvrir dans Safari » depuis une autre app reprend l'adresse affichée : le lien effacé y revient, sinon Safari dirait « il manque ton lien ».
  if (code === 'no_webrtc') { try { history.replaceState(null, '', location.pathname + location.search + '#' + state.link.frag); } catch (e) { /* ignoré */ } }
  // Échec après le chargement du client : la carte est masquée, on la ramène devant le lecteur.
  $('join').hidden = false;
  $('app').hidden = true;
  Array.prototype.forEach.call(document.querySelectorAll('video'), function (v) { v.pause(); });
  setPath('failed');
  if (code === 'no_link' || code === 'bad_link') $('join-pill').hidden = true; // rien n'a été tenté : pas d'« échec de connexion »
  show('error', m[0], fill(m[1]), { retry: code !== 'bad_link' && code !== 'no_link' && code !== 'used' && code !== 'removed' && code !== 'no_webrtc' });
}
function flash(path, long, blocked) {
  var t = $('tunnel-toast');
  t.className = 'tunnel-toast ' + path;
  t.textContent = path === 'direct' ? T.direct : path === 'relay' ? T.viaRelay : path === 'lost' ? T.lost : T.failed;
  if (long) {
    t.textContent = blocked ? T.ice_failed[1] : fill(T.lostLong);
    var b = document.createElement('button'); b.type = 'button'; b.textContent = T.retry; b.addEventListener('click', function () { location.reload(); });
    t.appendChild(b); t.className += ' long';
  }
  t.hidden = false;
  clearTimeout(flash.tm);
  if (path === 'direct' || path === 'relay') flash.tm = setTimeout(function () { t.hidden = true; }, 3500);
}

// ---------- lien ----------
function readLink() {
  var frag = location.hash.replace(/^#/, '');
  var p = null;
  state.given = !!frag;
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
  link.session = openSession(store, link, store.get(LAST_KEY)); // avant de remplacer le dernier lien connu
  link.frag = 'v=1&h=' + link.h + '&i=' + link.i + '&k=' + p.get('k') + '&f=' + p.get('f');
  store.set(LAST_KEY, link.frag);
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
  var t0 = Date.now(), seen = '';
  step('info', 'TUN-101', 'Recherche de l\'hôte', { reprise: !!quiet });
  var t = await connect(link, {
    signal: SIGNAL,
    pureCrypto: !!CFG.pureCrypto,
    onStep: function (name, info) {
      if (name !== seen) { seen = name; if (name === 'connecting') step('info', 'TUN-102', 'Hôte trouvé, connexion', { ms: Date.now() - t0 }); }
      if (quiet) return;
      if (name === 'waiting') {
        var hint = '';
        if (info.unreachable) hint = T.noBox; // le Mac n'y est pour rien : ne pas envoyer la personne le vérifier
        else if (info.clockSuspect) hint = T.clock;
        else if (info.elapsed > 15000) hint = fill(T.macOn);
        show('waiting', fill(T.waiting), T.secure, { busy: true, hint: hint, retry: info.elapsed > 15000 });
      } else if (name === 'connecting') show('connecting', T.connecting, T.path, { busy: true });
    }
  });
  state.tunnel = t;
  step('info', 'TUN-103', 'Tunnel ouvert', { chemin: t.path, ms: Date.now() - t0 });
  setPath(t.path);
  state.waiters.splice(0).forEach(function (w) { w(t); });
  t.onClose(function (reason) { if (state.tunnel === t) { state.tunnel = null; lost(reason); } });
  return t;
}
async function lost(reason) {
  if (reason === 'closed') return; // page quittée
  if (reason === 'fingerprint' || reason === 'suspended' || reason === 'replaced') { fail(reason); return; }
  // Refus, retrait ou compte supprimé chez l'hôte : la session ne vaut plus rien, elle ne reste pas sur l'appareil.
  if (reason === 'kicked' || reason === 'revoked' || reason === 'user_deleted') { state.link.session.clear(); store.del(LAST_KEY); fail('removed'); return; }
  step('avis', 'TUN-104', 'Tunnel perdu, reconnexion', { raison: String(reason).slice(0, 23) });
  setPath('lost'); flash('lost');
  var blocked = false; // le Mac répond, mais le nouveau réseau (4G…) empêche la liaison directe : le dire, au lieu d'accuser le Mac
  var slow = setTimeout(function () { if (!state.tunnel) flash('lost', true, blocked); }, 15000);
  for (var i = 0; i < 1000 && !state.tunnel; i++) {
    await new Promise(function (r) { setTimeout(r, Math.min(15000, 1000 * Math.pow(2, Math.min(i, 4)))); });
    try {
      var t = await open(state.link, true); clearTimeout(slow); flash(t.path);
      window.dispatchEvent(new Event('teevee:reconnexion')); // le lecteur arrêté sur une erreur repart seul (web/js/views/play.js)
      return;
    } catch (e) {
      step('avis', 'TUN-106', 'Reconnexion ratée', { essai: i + 1, raison: String((e && e.code) || 'erreur').slice(0, 23) });
      if (e && e.code === 'ice_failed') { blocked = true; flash('lost', true, true); }
      if (e && (e.code === 'fingerprint' || e.code === 'suspended')) { clearTimeout(slow); flash('failed'); fail(e.code); return; }
    }
  }
}

async function main() {
  var link = readLink();
  if (!link) { fail(state.given ? 'bad_link' : 'no_link'); return; }
  state.link = link;
  var tokens = link.session;
  var transport = createTransport(function () { return state.tunnel && state.tunnel.isOpen() ? state.tunnel : null; }, whenReady, tokens);
  state.transport = transport;
  transport.attachSource = createAttach({
    transport: transport, sw: sw,
    messages: { noMse: T.noMse, error: fill(T.error), disk: fill(T.disk), cannotPlay: fill(T.cannotPlay), cannotPlayOld: T.cannotPlayOld }
  });
  serveWorkerRequests(transport, {});
  var swReady = registerWorker();

  show('start', 'Teevee', T.preparing, { busy: true });
  var t;
  for (var n = 0; !t; n++) {
    try { t = await open(link, false); } catch (e) {
      // « bye » : place pas encore libérée par la page précédente (rechargements rapprochés) ou page du Mac en reprise ; ça se règle en quelques secondes.
      if (!e || e.code !== 'bye' || n >= 5) { fail((e && e.code) || 'generic'); return; }
      await new Promise(function (r) { setTimeout(r, 4000); });
    }
  }
  flash(t.path);
  show('loading', T.connected, T.loading, { busy: true });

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

// Connexion impossible : le diagnostic ne peut pas partir par le tunnel, la personne le copie et l'envoie comme elle veut.
$('join-diag').textContent = T.copyDiag;
$('join-diag').addEventListener('click', function () {
  var b = $('join-diag');
  var head = { app: 'Teevee', composant: 'page_invite', langue: navigator.language, en_ligne: navigator.onLine !== false, webrtc: typeof RTCPeerConnection === 'function', systeme: ((/(iPhone OS|CPU OS|Mac OS X|Android|Windows NT)[ _]?[\d_.]*/.exec(navigator.userAgent) || [''])[0]) };
  var text = [{ t: new Date(born).toISOString(), niv: 'info', zone: 'session', code: 'SES-001', msg: 'Début de session', ctx: head }].concat(steps.map(function (s) { return { t: new Date(s.at).toISOString(), mono: s.at - born, niv: s.niv, zone: 'tunnel', code: s.code, msg: s.msg, ctx: s.ctx }; }))
    .map(function (e, i) { e.n = i + 1; return JSON.stringify(e); }).join('\n');
  var done = function () { b.textContent = T.copied; };
  var old = function () { var a = document.createElement('textarea'); a.value = text; document.body.appendChild(a); a.select(); try { if (document.execCommand('copy')) done(); } catch (e) { /* refusé */ } a.parentNode.removeChild(a); };
  if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(done, old); else old();
});
// Page quittée ou rechargée : la place est rendue tout de suite au Mac (deux connexions au plus par invitation).
window.addEventListener('pagehide', function () { if (state.tunnel) state.tunnel.close('closed'); });
window.addEventListener('pageshow', function (e) { if (e.persisted) location.reload(); }); // revenue du cache de Safari, sans tunnel
$('join-retry').addEventListener('click', function () { location.reload(); });
main();
