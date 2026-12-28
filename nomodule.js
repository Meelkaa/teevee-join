// Navigateur sans modules JavaScript (iOS 10 et avant) : message clair, rien d'autre.
var lang = String(navigator.language || 'fr').slice(0, 2).toLowerCase();
var tx = {
  fr: ['Navigateur trop ancien', 'Mets à jour iPadOS (12.2 ou plus récent) pour ouvrir cette invitation.'],
  en: ['Browser too old', 'Update iPadOS (12.2 or later) to open this invitation.'],
  nl: ['Browser te oud', 'Werk iPadOS bij (12.2 of nieuwer) om deze uitnodiging te openen.'],
  de: ['Browser zu alt', 'Aktualisiere iPadOS (12.2 oder neuer), um diese Einladung zu öffnen.'],
  es: ['Navegador demasiado antiguo', 'Actualiza iPadOS (12.2 o posterior) para abrir esta invitación.'],
  it: ['Browser troppo vecchio', 'Aggiorna iPadOS (12.2 o successivo) per aprire questo invito.'],
  ru: ['Слишком старый браузер', 'Обнови iPadOS (12.2 или новее), чтобы открыть приглашение.']
};
var m = tx[lang] || tx.fr;
document.getElementById('join-title').textContent = m[0];
document.getElementById('join-text').textContent = m[1];
document.getElementById('join-spinner').hidden = true;
