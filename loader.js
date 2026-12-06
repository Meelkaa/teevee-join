// Teevee, page de l'invitée : charge le client web habituel depuis le Mac, par le tunnel (toujours la version qui
// correspond au moteur). Modules modernes : chaque module est relu en adresse blob, ses imports relatifs réécrits
// vers les blobs de ses dépendances. Navigateur sans la syntaxe moderne : paquet de repli /legacy/app.legacy.js.
// Feuille de style : /styles.css (et /styles.nogap.css sans « gap » en flexbox), insérées en <style>.
// Syntaxe ES2017 seulement.

var IMPORT_RE = /(\bimport\s*(?:[\w$*{}\s,]+?\s*from\s*)?|\bexport\s*(?:[\w$*{}\s,]+?\s*from\s*)|\bimport\s*\(\s*)(['"])(\.{1,2}\/[^'"\n]+)\2/g;
var dec = new TextDecoder();

function resolvePath(base, rel) {
  var parts = base.split('/'); parts.pop();
  rel.split('/').forEach(function (p) { if (p === '..') parts.pop(); else if (p !== '.') parts.push(p); });
  return parts.join('/');
}
async function getText(transport, path) {
  var r = await transport.raw('GET', path, {});
  if (r.status !== 200) throw new Error(path + ' : ' + r.status);
  return dec.decode(r.body);
}
function blobUrl(text, type) { return URL.createObjectURL(new Blob([text], { type: type })); }

/** Graphe des modules depuis /app.js ; rend l'adresse blob du module d'entrée. */
async function loadModules(transport, entry) {
  var texts = {}, pending = {};
  async function fetchAll(path) {
    if (pending[path]) return pending[path];
    pending[path] = getText(transport, path).then(function (src) {
      texts[path] = src;
      var deps = [], m;
      IMPORT_RE.lastIndex = 0;
      while ((m = IMPORT_RE.exec(src))) deps.push(resolvePath(path, m[3]));
      return Promise.all(deps.map(fetchAll));
    });
    return pending[path];
  }
  await fetchAll(entry);
  var urls = {}, state = {};
  function build(path, stack) {
    if (urls[path]) return urls[path];
    if (state[path] === 1) throw new Error('import circulaire : ' + stack.concat(path).join(' > '));
    state[path] = 1;
    var src = texts[path].replace(IMPORT_RE, function (all, head, q, rel) {
      return head + q + build(resolvePath(path, rel), stack.concat(path)) + q;
    });
    urls[path] = blobUrl(src + '\n//# sourceURL=teevee-tunnel://' + path, 'text/javascript');
    state[path] = 2;
    return urls[path];
  }
  return build(entry, []);
}

function addScript(src, isModule) {
  return new Promise(function (resolve, reject) {
    var s = document.createElement('script');
    if (isModule) s.type = 'module';
    s.src = src;
    s.onload = function () { resolve(); };
    s.onerror = function () { reject(new Error('script')); };
    document.body.appendChild(s);
  });
}
function flexGapSupported() {
  try {
    var f = document.createElement('div');
    f.style.display = 'flex'; f.style.flexDirection = 'column'; f.style.rowGap = '1px'; f.style.position = 'absolute'; f.style.visibility = 'hidden';
    f.appendChild(document.createElement('div')); f.appendChild(document.createElement('div'));
    document.body.appendChild(f);
    var ok = f.scrollHeight === 1;
    f.parentNode.removeChild(f);
    return ok;
  } catch (e) { return true; }
}
function waitBooted(ms) {
  return new Promise(function (resolve) {
    var t0 = Date.now();
    (function poll() { if (self.__teeveeBooted || Date.now() - t0 > ms) resolve(!!self.__teeveeBooted); else setTimeout(poll, 50); })();
  });
}

/**
 * Charge styles et client. options.legacy : forcer le paquet de repli.
 * Rend 'modules' ou 'legacy'.
 */
export async function loadClient(transport, options) {
  options = options || {};
  var css = await getText(transport, '/styles.css');
  var st = document.createElement('style'); st.id = 'teevee-styles'; st.textContent = css;
  document.head.appendChild(st);
  if (!flexGapSupported()) {
    document.documentElement.className += ' no-fg';
    try { var ng = document.createElement('style'); ng.textContent = await getText(transport, '/styles.nogap.css'); document.head.appendChild(ng); } catch (e) { /* facultatif */ }
  }
  var modern = !options.legacy && 'noModule' in HTMLScriptElement.prototype && self.__joinModernSyntax === true;
  if (modern) {
    try {
      var entry = await loadModules(transport, '/app.js');
      await addScript(entry, true);
      if (await waitBooted(8000)) return 'modules';
    } catch (e) { /* repli ci-dessous */ }
    if (self.__teeveeBooted) return 'modules';
  }
  var legacy = await getText(transport, '/legacy/app.legacy.js');
  await addScript(blobUrl(legacy + '\n//# sourceURL=teevee-tunnel:///legacy/app.legacy.js', 'text/javascript'), false);
  return 'legacy';
}
