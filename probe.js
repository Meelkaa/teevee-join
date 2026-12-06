// Sonde de syntaxe (script classique) : un moteur qui ne lit pas ?. et ?? lève ici une SyntaxError,
// et la page charge alors le paquet de repli du client (/legacy/app.legacy.js) au lieu des modules.
window.__joinModernSyntax = (function () { var o = null; var a = o?.x ?? 1; return a === 1; })();
