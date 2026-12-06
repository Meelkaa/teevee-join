// Teevee, page de l'invitée : service worker de relais. Il ne garde rien en cache et ne parle à aucun serveur :
// les requêtes de <video> vers « <page>/tv/<chemin> » sont confiées à la page, seule à tenir la connexion WebRTC,
// qui répond avec les octets reçus par le tunnel (Range relayées telles quelles, 4 Mio au plus par réponse).
'use strict';
var PREFIX = new URL('tv/', self.registration.scope).pathname;

self.addEventListener('install', function () { self.skipWaiting(); });
self.addEventListener('activate', function (e) { e.waitUntil(self.clients.claim()); });

function pickClient(id) {
  return (id ? self.clients.get(id) : Promise.resolve(null)).then(function (c) {
    if (c) return c;
    return self.clients.matchAll({ type: 'window' }).then(function (list) {
      // la page la plus récente qui tient le tunnel (même portée)
      return list.filter(function (w) { return w.url.indexOf(self.registration.scope) === 0; }).pop() || null;
    });
  });
}

self.addEventListener('fetch', function (e) {
  var url = new URL(e.request.url);
  if (url.origin !== self.location.origin || url.pathname.indexOf(PREFIX) !== 0) return;
  if (e.request.method !== 'GET' && e.request.method !== 'HEAD') { e.respondWith(new Response(null, { status: 405 })); return; }
  var path = '/' + url.pathname.slice(PREFIX.length) + url.search;
  e.respondWith(pickClient(e.clientId || e.resultingClientId).then(function (client) {
    if (!client) return new Response('Teevee : page de connexion fermée.', { status: 503 });
    return new Promise(function (resolve) {
      var ch = new MessageChannel();
      var tm = setTimeout(function () { resolve(new Response('Teevee : délai dépassé.', { status: 504 })); }, 60000);
      ch.port1.onmessage = function (ev) {
        clearTimeout(tm);
        var d = ev.data || {};
        resolve(new Response(d.body || null, { status: d.status || 502, headers: d.headers || {} }));
      };
      client.postMessage({ t: 'req', path: path, method: e.request.method, range: e.request.headers.get('range') || '', base: PREFIX.replace(/\/$/, '') }, [ch.port2]);
    });
  }));
});
