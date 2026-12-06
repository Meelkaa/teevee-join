// Navigateur sans modules JavaScript (iOS 10 et avant) : message clair, rien d'autre.
document.getElementById('join-title').textContent = 'Navigateur trop ancien';
document.getElementById('join-text').textContent = 'Mets à jour iPadOS (12.2 ou plus récent) pour ouvrir cette invitation.';
document.getElementById('join-spinner').hidden = true;
