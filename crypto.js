// Teevee, page de l'invitée : dérivations et chiffrement de la signalisation (docs/TUNNEL.md, § 2 et 3).
//   topic = base64url(HMAC-SHA256(k, "teevee-topic-v1")[0..24])
//   clé   = HKDF-SHA256(k, sel vide, info "teevee-sig-v1", 32 octets)
//   enveloppe = "v1." + base64url(nonce 12 || AES-256-GCM(clair) || étiquette 16), AAD = "teevee-sig-v1:" + topic
// WebCrypto d'abord ; repli en JavaScript pur si crypto.subtle manque (contexte non sécurisé, vieux Safari) ou échoue.
// Syntaxe ES2017 seulement (iOS 12.2) : ni ?. ni ??, ni champs de classe.

var enc = new TextEncoder();
var dec = new TextDecoder();
export var MAX_ENVELOPE = 4000;
export var MAX_PLAINTEXT = 2900;

// ---------- base64url ----------
var ALPHA = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
var REV = {};
for (var ai = 0; ai < ALPHA.length; ai++) REV[ALPHA[ai]] = ai;

export function b64u(bytes) {
  var b = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  var out = '';
  for (var i = 0; i < b.length; i += 3) {
    var n = (b[i] << 16) | ((i + 1 < b.length ? b[i + 1] : 0) << 8) | (i + 2 < b.length ? b[i + 2] : 0);
    out += ALPHA[(n >> 18) & 63] + ALPHA[(n >> 12) & 63];
    if (i + 1 < b.length) out += ALPHA[(n >> 6) & 63];
    if (i + 2 < b.length) out += ALPHA[n & 63];
  }
  return out;
}
/** Décode du base64url sans remplissage ; null si invalide ou de mauvaise longueur. */
export function fromB64u(s, len) {
  if (typeof s !== 'string' || !/^[A-Za-z0-9_-]*$/.test(s) || s.length % 4 === 1) return null;
  var out = new Uint8Array(Math.floor(s.length * 3 / 4));
  var o = 0, acc = 0, bits = 0;
  for (var i = 0; i < s.length; i++) {
    acc = (acc << 6) | REV[s[i]]; bits += 6;
    if (bits >= 8) { bits -= 8; out[o++] = (acc >> bits) & 255; }
  }
  if (len !== undefined && out.length !== len) return null;
  return out;
}
export function utf8(s) { return enc.encode(s); }
export function concat() {
  var n = 0, i;
  for (i = 0; i < arguments.length; i++) n += arguments[i].length;
  var out = new Uint8Array(n), o = 0;
  for (i = 0; i < arguments.length; i++) { out.set(arguments[i], o); o += arguments[i].length; }
  return out;
}
export function randomBytes(n) {
  var b = new Uint8Array(n);
  (self.crypto || self.msCrypto).getRandomValues(b);
  return b;
}
export function newId() { return b64u(randomBytes(16)); }
export function equalBytes(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  var d = 0;
  for (var i = 0; i < a.length; i++) d |= a[i] ^ b[i];
  return d === 0;
}

// ---------- SHA-256, HMAC, HKDF en JavaScript pur ----------
var K256 = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2]);

export function sha256(data) {
  var msg = data instanceof Uint8Array ? data : new Uint8Array(data);
  var l = msg.length;
  var padLen = ((l + 9 + 63) >> 6) << 6;
  var p = new Uint8Array(padLen);
  p.set(msg); p[l] = 0x80;
  var bitsHi = Math.floor(l / 0x20000000), bitsLo = (l << 3) >>> 0;
  p[padLen - 8] = bitsHi >>> 24; p[padLen - 7] = bitsHi >>> 16; p[padLen - 6] = bitsHi >>> 8; p[padLen - 5] = bitsHi;
  p[padLen - 4] = bitsLo >>> 24; p[padLen - 3] = bitsLo >>> 16; p[padLen - 2] = bitsLo >>> 8; p[padLen - 1] = bitsLo;
  var h = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  var w = new Uint32Array(64);
  for (var off = 0; off < padLen; off += 64) {
    for (var i = 0; i < 16; i++) w[i] = (p[off + 4 * i] << 24) | (p[off + 4 * i + 1] << 16) | (p[off + 4 * i + 2] << 8) | p[off + 4 * i + 3];
    for (i = 16; i < 64; i++) {
      var x = w[i - 15], y = w[i - 2];
      var s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
      var s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }
    var a = h[0], b = h[1], c = h[2], d = h[3], e = h[4], f = h[5], g = h[6], hh = h[7];
    for (i = 0; i < 64; i++) {
      var S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      var ch = (e & f) ^ (~e & g);
      var t1 = (hh + S1 + ch + K256[i] + w[i]) | 0;
      var S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      var maj = (a & b) ^ (a & c) ^ (b & c);
      var t2 = (S0 + maj) | 0;
      hh = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
    }
    h[0] += a; h[1] += b; h[2] += c; h[3] += d; h[4] += e; h[5] += f; h[6] += g; h[7] += hh;
  }
  var out = new Uint8Array(32);
  for (i = 0; i < 8; i++) { out[4 * i] = h[i] >>> 24; out[4 * i + 1] = h[i] >>> 16; out[4 * i + 2] = h[i] >>> 8; out[4 * i + 3] = h[i]; }
  return out;
}
export function hmacSha256(key, msg) {
  var k = key.length > 64 ? sha256(key) : key;
  var ipad = new Uint8Array(64), opad = new Uint8Array(64);
  for (var i = 0; i < 64; i++) { var v = i < k.length ? k[i] : 0; ipad[i] = v ^ 0x36; opad[i] = v ^ 0x5c; }
  return sha256(concat(opad, sha256(concat(ipad, msg))));
}
/** HKDF-SHA256, 32 octets au plus (un seul bloc d'expansion suffit ici). */
export function hkdf32(ikm, salt, info) {
  var prk = hmacSha256(salt && salt.length ? salt : new Uint8Array(32), ikm);
  return hmacSha256(prk, concat(info, new Uint8Array([1])));
}

// ---------- AES-256 et GCM en JavaScript pur ----------
var SBOX = new Uint8Array(256);
(function initSbox() {
  var p = 1, q = 1;
  do {
    p = p ^ ((p << 1) & 0xff) ^ (p & 0x80 ? 0x1b : 0);
    q ^= q << 1; q ^= q << 2; q ^= q << 4; q &= 0xff; if (q & 0x80) q ^= 0x09;
    var x = q ^ ((q << 1) | (q >> 7)) ^ ((q << 2) | (q >> 6)) ^ ((q << 3) | (q >> 5)) ^ ((q << 4) | (q >> 4));
    SBOX[p] = (x ^ 0x63) & 0xff;
  } while (p !== 1);
  SBOX[0] = 0x63;
})();
function xt(a) { return ((a << 1) ^ (a & 0x80 ? 0x1b : 0)) & 0xff; }

function expandKey(key) { // 32 octets -> 240 octets (15 clés de tour)
  var w = new Uint8Array(240); w.set(key);
  var rcon = 1;
  for (var i = 32; i < 240; i += 4) {
    var t0 = w[i - 4], t1 = w[i - 3], t2 = w[i - 2], t3 = w[i - 1];
    if (i % 32 === 0) { var tmp = t0; t0 = SBOX[t1] ^ rcon; t1 = SBOX[t2]; t2 = SBOX[t3]; t3 = SBOX[tmp]; rcon = xt(rcon); }
    else if (i % 32 === 16) { t0 = SBOX[t0]; t1 = SBOX[t1]; t2 = SBOX[t2]; t3 = SBOX[t3]; }
    w[i] = w[i - 32] ^ t0; w[i + 1] = w[i - 31] ^ t1; w[i + 2] = w[i - 30] ^ t2; w[i + 3] = w[i - 29] ^ t3;
  }
  return w;
}
function aesBlock(rk, input) {
  var s = new Uint8Array(16), t = new Uint8Array(16), i, r, c;
  for (i = 0; i < 16; i++) s[i] = input[i] ^ rk[i];
  for (r = 1; r <= 14; r++) {
    for (i = 0; i < 16; i++) t[i] = SBOX[s[(i + 4 * (i % 4)) % 16]]; // SubBytes + ShiftRows (état en colonnes)
    if (r < 14) {
      for (c = 0; c < 4; c++) {
        var a0 = t[4 * c], a1 = t[4 * c + 1], a2 = t[4 * c + 2], a3 = t[4 * c + 3], all = a0 ^ a1 ^ a2 ^ a3;
        s[4 * c] = a0 ^ all ^ xt(a0 ^ a1); s[4 * c + 1] = a1 ^ all ^ xt(a1 ^ a2);
        s[4 * c + 2] = a2 ^ all ^ xt(a2 ^ a3); s[4 * c + 3] = a3 ^ all ^ xt(a3 ^ a0);
      }
    } else s.set(t);
    for (i = 0; i < 16; i++) s[i] ^= rk[16 * r + i];
  }
  return s;
}
function gmul(x, y) { // multiplication dans GF(2^128), convention GCM
  var z = new Uint32Array(4), v = new Uint32Array(4), i;
  for (i = 0; i < 4; i++) v[i] = (y[4 * i] << 24) | (y[4 * i + 1] << 16) | (y[4 * i + 2] << 8) | y[4 * i + 3];
  for (i = 0; i < 128; i++) {
    if ((x[i >> 3] >> (7 - (i & 7))) & 1) { z[0] ^= v[0]; z[1] ^= v[1]; z[2] ^= v[2]; z[3] ^= v[3]; }
    var lsb = v[3] & 1;
    v[3] = (v[3] >>> 1) | (v[2] << 31); v[2] = (v[2] >>> 1) | (v[1] << 31); v[1] = (v[1] >>> 1) | (v[0] << 31); v[0] = v[0] >>> 1;
    if (lsb) v[0] ^= 0xe1000000;
  }
  var out = new Uint8Array(16);
  for (i = 0; i < 4; i++) { out[4 * i] = z[i] >>> 24; out[4 * i + 1] = z[i] >>> 16; out[4 * i + 2] = z[i] >>> 8; out[4 * i + 3] = z[i]; }
  return out;
}
function ghash(h, aad, ct) {
  var y = new Uint8Array(16);
  function absorb(data) {
    for (var o = 0; o < data.length; o += 16) {
      for (var i = 0; i < 16 && o + i < data.length; i++) y[i] ^= data[o + i];
      y = gmul(y, h);
    }
  }
  absorb(aad); absorb(ct);
  var len = new Uint8Array(16);
  function put64(off, n) { var bits = n * 8; var hi = Math.floor(bits / 0x100000000), lo = bits >>> 0; len[off] = hi >>> 24; len[off + 1] = hi >>> 16; len[off + 2] = hi >>> 8; len[off + 3] = hi; len[off + 4] = lo >>> 24; len[off + 5] = lo >>> 16; len[off + 6] = lo >>> 8; len[off + 7] = lo; }
  put64(0, aad.length); put64(8, ct.length);
  absorb(len);
  return y;
}
function gctr(rk, iv, data) {
  var out = new Uint8Array(data.length), ctr = new Uint8Array(16);
  ctr.set(iv); ctr[15] = 2; // J0 + 1 (IV de 96 bits)
  for (var o = 0; o < data.length; o += 16) {
    var ks = aesBlock(rk, ctr);
    for (var i = 0; i < 16 && o + i < data.length; i++) out[o + i] = data[o + i] ^ ks[i];
    for (var j = 15; j >= 12; j--) { ctr[j] = (ctr[j] + 1) & 255; if (ctr[j]) break; }
  }
  return out;
}
function j0Tag(rk, iv, s) { var j0 = new Uint8Array(16); j0.set(iv); j0[15] = 1; var e = aesBlock(rk, j0); for (var i = 0; i < 16; i++) e[i] ^= s[i]; return e; }
export function gcmEncryptPure(key, iv, plain, aad) {
  var rk = expandKey(key), h = aesBlock(rk, new Uint8Array(16));
  var ct = gctr(rk, iv, plain);
  return concat(ct, j0Tag(rk, iv, ghash(h, aad, ct)));
}
export function gcmDecryptPure(key, iv, data, aad) {
  if (data.length < 16) return null;
  var rk = expandKey(key), h = aesBlock(rk, new Uint8Array(16));
  var ct = data.subarray(0, data.length - 16), tag = data.subarray(data.length - 16);
  if (!equalBytes(j0Tag(rk, iv, ghash(h, aad, ct)), tag)) return null;
  return gctr(rk, iv, ct);
}

// ---------- Moteurs ----------
function subtleOf() { var c = self.crypto; return c && c.subtle && typeof c.subtle.importKey === 'function' ? c.subtle : null; }

function pureEngine(k) {
  var keyBytes = hkdf32(k, new Uint8Array(0), utf8('teevee-sig-v1'));
  return {
    kind: 'js',
    topic: b64u(hmacSha256(k, utf8('teevee-topic-v1')).subarray(0, 24)),
    keyBytes: keyBytes,
    encrypt: function (iv, plain, aad) { return Promise.resolve(gcmEncryptPure(keyBytes, iv, plain, aad)); },
    decrypt: function (iv, data, aad) { return Promise.resolve(gcmDecryptPure(keyBytes, iv, data, aad)); }
  };
}
async function webEngine(k, subtle) {
  var hk = await subtle.importKey('raw', k, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  var tag = new Uint8Array(await subtle.sign('HMAC', hk, utf8('teevee-topic-v1')));
  var base = await subtle.importKey('raw', k, 'HKDF', false, ['deriveBits']);
  var bits = new Uint8Array(await subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: utf8('teevee-sig-v1') }, base, 256));
  var key = await subtle.importKey('raw', bits, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
  return {
    kind: 'webcrypto',
    topic: b64u(tag.subarray(0, 24)),
    keyBytes: bits,
    encrypt: async function (iv, plain, aad) { return new Uint8Array(await subtle.encrypt({ name: 'AES-GCM', iv: iv, additionalData: aad, tagLength: 128 }, key, plain)); },
    decrypt: async function (iv, data, aad) {
      try { return new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: iv, additionalData: aad, tagLength: 128 }, key, data)); } catch (e) { return null; }
    }
  };
}

/**
 * Prépare la signalisation d'une invitation à partir du secret k (32 octets).
 * Rend { kind, topic, keyBytes, seal(obj) -> Promise<string>, open(text) -> Promise<objet|null> }.
 * options.pure : force le repli JavaScript (tests, navigateurs sans WebCrypto).
 */
export async function createSigCrypto(k, options) {
  var eng = null;
  var subtle = options && options.pure ? null : subtleOf();
  if (subtle) {
    try {
      eng = await webEngine(k, subtle);
      // Contrôle croisé du moteur natif (un vieux WebKit peut connaître HKDF de travers) : le repli décide.
      var pure = pureEngine(k);
      if (eng.topic !== pure.topic || !equalBytes(eng.keyBytes, pure.keyBytes)) eng = pure;
    } catch (e) { eng = null; }
  }
  if (!eng) eng = pureEngine(k);
  var topic = eng.topic;
  var aad = utf8('teevee-sig-v1:' + topic);
  return {
    kind: eng.kind,
    topic: topic,
    keyBytes: eng.keyBytes,
    seal: async function (obj) {
      var plain = utf8(JSON.stringify(obj));
      if (plain.length > MAX_PLAINTEXT) throw new Error('message de signalisation trop long');
      var nonce = randomBytes(12);
      var ct = await eng.encrypt(nonce, plain, aad);
      return 'v1.' + b64u(concat(nonce, ct));
    },
    open: async function (text) {
      if (typeof text !== 'string' || text.length > MAX_ENVELOPE || text.slice(0, 3) !== 'v1.') return null;
      var raw = fromB64u(text.slice(3));
      if (!raw || raw.length < 12 + 16 + 2) return null;
      var plain = await eng.decrypt(raw.subarray(0, 12), raw.subarray(12), aad);
      if (!plain || plain.length > MAX_PLAINTEXT) return null;
      try {
        var v = JSON.parse(dec.decode(plain));
        return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
      } catch (e) { return null; }
    }
  };
}

/**
 * Empreinte a=fingerprint:sha-256 d'une description SDP, en 32 octets ; null si absente ou ambiguë.
 * Toutes les lignes a=fingerprint doivent annoncer la même empreinte sha-256 : le navigateur peut retenir celle d'une section
 * média plutôt que la première, un faux hôte pourrait donc montrer la bonne ici et présenter la sienne en DTLS.
 */
export function sdpFingerprint(sdp) {
  var lines = String(sdp || '').split('\n'), out = null;
  for (var l = 0; l < lines.length; l++) {
    var line = lines[l].replace(/\r$/, '');
    if (!/^a=fingerprint/i.test(line)) continue;
    var m = /^a=fingerprint:sha-256 ((?:[0-9a-f]{2}:){31}[0-9a-f]{2})$/i.exec(line);
    if (!m) return null;
    var hex = m[1].replace(/:/g, ''), fp = new Uint8Array(32);
    for (var i = 0; i < 32; i++) fp[i] = parseInt(hex.substr(2 * i, 2), 16);
    if (out && !equalBytes(out, fp)) return null;
    out = fp;
  }
  return out;
}

/**
 * Clé de stockage du jeton de session : hôte ET empreinte DTLS du lien. L'identifiant d'hôte `h` n'est pas une preuve (il est
 * dans chaque lien) : rangé sous `h` seul, le jeton partirait vers le Mac d'un lien forgé avec le même `h` et une autre empreinte.
 */
export function sessionKey(link) { return 'teevee.join.' + link.h + '.' + b64u(link.f) + '.token'; }

/**
 * Jeton de session de CE Mac, et de lui seul. La page exécute le client envoyé par le Mac joint, sur une origine commune à tous :
 * ce code peut lire tout le stockage. Avant de le charger, on efface donc les jetons de tous les autres Mac et ce que leur client
 * a laissé (journal, repères, réglages) ; revenir chez l'un d'eux demande un nouveau lien. `last` : fragment mémorisé avant ce
 * lien ; il rattache un jeton rangé sans empreinte (première version) au Mac qui l'a émis, jamais à un lien forgé de même `h`.
 * store : { get, set, del, keys } ; rend { get, set, clear }.
 */
export function openSession(store, link, last) {
  var p = new URLSearchParams(last || ''), f = fromB64u(p.get('f'), 32);
  var own = sessionKey(link), old = 'teevee.join.' + link.h + '.token';
  var same = !!f && !!p.get('h') && sessionKey({ h: p.get('h'), f: f }) === own;
  if (same && store.get(old) && !store.get(own)) store.set(own, store.get(old));
  store.keys().forEach(function (name) {
    if (/^teevee\.join\./.test(name) ? /\.token$/.test(name) && name !== own : last && !same && /^teevee/.test(name)) store.del(name);
  });
  return {
    get: function () { return store.get(own); },
    set: function (v) { store.set(own, v); },
    clear: function () { store.del(own); }
  };
}
