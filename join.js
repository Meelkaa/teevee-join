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

// ---------- textes (les sept langues : cette page s'affiche avant le client). {who} : nom de l'hôte ; {who|…} : mots à employer sans nom, quand la langue décline ; « ({who}) » disparaît sans nom ----------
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
    cannotPlayOld: 'Cet appareil est trop ancien pour lire cette vidéo à distance. Si possible, mets-le à jour : iOS 17.1 ou plus récent sur iPhone, iPadOS 13 ou plus récent sur iPad.'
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
    cannotPlayOld: 'This device is too old to play this video remotely. Update it if you can: iOS 17.1 or later on iPhone, iPadOS 13 or later on iPad.'
  },
  nl: {
    host: 'je host',
    bad_link: ['Onvolledige link', 'Deze uitnodigingslink is onvolledig of beschadigd. Vraag {who} om hem opnieuw te sturen.'],
    no_link: ['Je link ontbreekt', 'Tik op de link in het bericht dat je kreeg om hier terug te komen. Werkt die niet meer, vraag {who} dan om hem opnieuw te sturen.'],
    no_webrtc: ['Browser niet geschikt', 'Teevee kan vanuit deze browser geen verbinding maken. Open deze pagina in een bijgewerkte Safari of Chrome.'],
    fingerprint: ['Verbinding geweigerd', 'Het apparaat dat antwoordde is niet de Mac van de uitnodiging (andere beveiligingsvingerafdruk). Voor de zekerheid is de verbinding verbroken.'],
    suspended: ['Toegang gepauzeerd', 'De toegang is tijdelijk uitgezet. Probeer het later opnieuw of laat het weten aan {who}.'],
    rate_limited: ['Te veel pogingen', 'Wacht een minuut voordat je het opnieuw probeert.'],
    replaced: ['Elders geopend', 'Deze uitnodiging is net op een ander apparaat geopend.'],
    ice_failed: ['Verbinden mislukt', 'Jouw netwerk en dat van de Mac laten geen directe verbinding toe. Dat komt vaak voor bij mobiel internet of hotelwifi: stap over op een ander netwerk (wifi als je mobiel internet gebruikt, mobiel internet als je op wifi zit) en probeer het opnieuw.'],
    used: ['Nieuwe link nodig', 'Deze link is al ergens anders gebruikt of is niet meer geldig. Vraag {who} om een nieuwe.'],
    removed: ['Toegang geweigerd of ingetrokken', 'Je verzoek is niet geaccepteerd of je toegang is ingetrokken. Klopt dat niet? Vraag {who} om een nieuwe link.'],
    client: ['Laden mislukt', 'Je bent verbonden, maar Teevee kon niet worden geladen. Probeer het opnieuw.'],
    generic: ['Verbinden mislukt', 'De verbinding is niet gelukt. Probeer het zo opnieuw.'],
    direct: 'Directe verbinding', relay: 'Via relay', viaRelay: 'Verbonden via relay', failed: 'Verbinden mislukt', reconnecting: 'Opnieuw verbinden…', lost: 'Verbinding met de Mac verbroken. Opnieuw verbinden…',
    lostLong: 'Nog steeds geen verbinding. Controleer je internet; de Mac van {who} moet aanstaan, met Teevee open.',
    noBox: 'De dienst die beide apparaten verbindt reageert niet. Controleer je internet; we proberen het vanzelf opnieuw.',
    clock: 'De klok van dit apparaat lijkt niet te kloppen. Kijk bij Instellingen > Algemeen > Datum en tijd (automatisch instellen).',
    macOn: 'De Mac van {who} moet aanstaan, met Teevee open. Duurt het lang, vraag dan een nieuwe link.',
    waiting: 'Wachten op {who}…', secure: 'Verbinding met end-to-endversleuteling.', connecting: 'Verbinden…', path: 'De meest directe route wordt gezocht.',
    preparing: 'Verbinding voorbereiden…', connected: 'Verbonden', loading: 'Teevee laden…', retry: 'Opnieuw proberen', copyDiag: 'Diagnose kopiëren', copied: 'Gekopieerd',
    noMse: 'Dit apparaat kan deze video niet op afstand afspelen.',
    disk: 'De schijf van de Mac is bijna vol. Vraag {who} om ruimte vrij te maken en probeer het opnieuw.',
    error: 'De Mac kon de video niet versturen. Probeer het opnieuw; blijft het misgaan, laat het dan weten aan {who}.',
    cannotPlay: 'De video start niet via deze verbinding. Probeer het opnieuw; blijft het misgaan, laat het dan weten aan {who}.',
    cannotPlayOld: 'Dit apparaat is te oud om deze video op afstand af te spelen. Werk het bij als dat kan: iOS 17.1 of nieuwer op iPhone, iPadOS 13 of nieuwer op iPad.'
  },
  de: {
    host: 'dein Host',
    bad_link: ['Unvollständiger Link', 'Dieser Einladungslink ist unvollständig oder beschädigt. Bitte {who|deinen Host}, ihn noch einmal zu schicken.'],
    no_link: ['Dein Link fehlt', 'Tippe auf den Link in der Nachricht, die du bekommen hast, um hierher zurückzukommen. Wenn er nicht mehr funktioniert, bitte {who|deinen Host}, ihn noch einmal zu schicken.'],
    no_webrtc: ['Browser nicht geeignet', 'Teevee kann sich aus diesem Browser nicht verbinden. Öffne diese Seite in einem aktuellen Safari oder Chrome.'],
    fingerprint: ['Verbindung abgelehnt', 'Das Gerät, das geantwortet hat, ist nicht der Mac aus der Einladung (anderer Sicherheits-Fingerabdruck). Zur Sicherheit wurde die Verbindung getrennt.'],
    suspended: ['Zugang pausiert', 'Der Zugang ist gerade gesperrt. Versuch es etwas später noch einmal oder sag {who|deinem Host} Bescheid.'],
    rate_limited: ['Zu viele Versuche', 'Warte eine Minute, bevor du es noch einmal versuchst.'],
    replaced: ['Woanders geöffnet', 'Diese Einladung wurde gerade auf einem anderen Gerät geöffnet.'],
    ice_failed: ['Verbindung fehlgeschlagen', 'Dein Netzwerk und das des Mac lassen keine direkte Verbindung zu. Das kommt bei mobilen Daten oder Hotel-WLAN häufig vor: Wechsle in ein anderes Netzwerk (WLAN statt mobiler Daten oder umgekehrt) und versuch es noch einmal.'],
    used: ['Neuer Link nötig', 'Dieser Link wurde schon woanders benutzt oder ist nicht mehr gültig. Bitte {who|deinen Host} um einen neuen.'],
    removed: ['Zugang abgelehnt oder entzogen', 'Deine Anfrage wurde nicht angenommen oder dein Zugang wurde entzogen. Falls das ein Irrtum ist, bitte {who|deinen Host} um einen neuen Link.'],
    client: ['Laden fehlgeschlagen', 'Die Verbindung steht, aber Teevee konnte nicht geladen werden. Versuch es noch einmal.'],
    generic: ['Verbindung fehlgeschlagen', 'Die Verbindung kam nicht zustande. Versuch es gleich noch einmal.'],
    direct: 'Direkte Verbindung', relay: 'Über Relay', viaRelay: 'Über Relay verbunden', failed: 'Verbindung fehlgeschlagen', reconnecting: 'Verbinde erneut…', lost: 'Verbindung zum Mac verloren. Verbinde erneut…',
    lostLong: 'Immer noch keine Verbindung. Prüfe dein Internet; der Mac von {who|deinem Host} muss eingeschaltet und Teevee geöffnet sein.',
    noBox: 'Der Dienst, der die beiden Geräte verbindet, antwortet nicht. Prüfe dein Internet; wir versuchen es automatisch weiter.',
    clock: 'Die Uhrzeit dieses Geräts scheint nicht zu stimmen. Prüfe Einstellungen > Allgemein > Datum & Uhrzeit (automatisch einstellen).',
    macOn: 'Der Mac von {who|deinem Host} muss eingeschaltet und Teevee geöffnet sein. Wenn es lange dauert, bitte um einen neuen Link.',
    waiting: 'Warten auf {who|deinen Host}…', secure: 'Ende-zu-Ende-verschlüsselte Verbindung.', connecting: 'Verbinde…', path: 'Der direkteste Weg wird gesucht.',
    preparing: 'Verbindung wird vorbereitet…', connected: 'Verbunden', loading: 'Teevee wird geladen…', retry: 'Erneut versuchen', copyDiag: 'Diagnose kopieren', copied: 'Kopiert',
    noMse: 'Dieses Gerät kann dieses Video nicht aus der Ferne abspielen.',
    disk: 'Der Speicher des Mac ist fast voll. Bitte {who|deinen Host}, Platz zu schaffen, und versuch es dann noch einmal.',
    error: 'Der Mac konnte das Video nicht senden. Versuch es noch einmal; wenn es wieder passiert, sag {who|deinem Host} Bescheid.',
    cannotPlay: 'Das Video startet über diese Verbindung nicht. Versuch es noch einmal; wenn es wieder passiert, sag {who|deinem Host} Bescheid.',
    cannotPlayOld: 'Dieses Gerät ist zu alt, um das Video aus der Ferne abzuspielen. Aktualisiere es, wenn möglich: iOS 17.1 oder neuer auf dem iPhone, iPadOS 13 oder neuer auf dem iPad.'
  },
  es: {
    host: 'tu anfitrión',
    bad_link: ['Enlace incompleto', 'Este enlace de invitación está incompleto o dañado. Pide a {who} que te lo vuelva a enviar.'],
    no_link: ['Falta tu enlace', 'Toca el enlace del mensaje que recibiste para volver aquí. Si ya no funciona, pide a {who} que te lo vuelva a enviar.'],
    no_webrtc: ['Navegador no compatible', 'Teevee no puede conectarse desde este navegador. Abre esta página en Safari o Chrome actualizados.'],
    fingerprint: ['Conexión rechazada', 'El dispositivo que ha respondido no es el Mac de la invitación (huella de seguridad distinta). Por precaución, se ha cortado la conexión.'],
    suspended: ['Acceso suspendido', 'El acceso está suspendido por ahora. Vuelve a intentarlo más tarde o avisa a {who}.'],
    rate_limited: ['Demasiados intentos', 'Espera un minuto antes de volver a intentarlo.'],
    replaced: ['Abierto en otro sitio', 'Esta invitación se acaba de abrir en otro dispositivo.'],
    ice_failed: ['Error de conexión', 'Tu red y la del Mac no permiten la conexión directa. Es habitual con datos móviles o en el wifi de un hotel: cambia de red (wifi si usas datos móviles, datos móviles si usas wifi) y vuelve a intentarlo.'],
    used: ['Hace falta un enlace nuevo', 'Este enlace ya se ha usado en otro sitio o ya no es válido. Pide a {who} que te envíe otro.'],
    removed: ['Acceso rechazado o retirado', 'No se ha aceptado tu solicitud o se ha retirado tu acceso. Si es un error, pide un enlace nuevo a {who}.'],
    client: ['No se ha podido cargar', 'La conexión funciona, pero Teevee no se ha podido cargar. Vuelve a intentarlo.'],
    generic: ['Error de conexión', 'No se ha podido conectar. Vuelve a intentarlo en un momento.'],
    direct: 'Conexión directa', relay: 'Por repetidor', viaRelay: 'Conectado por repetidor', failed: 'Error de conexión', reconnecting: 'Reconectando…', lost: 'Se ha perdido la conexión con el Mac. Reconectando…',
    lostLong: 'Sigue sin haber conexión. Comprueba la tuya; el Mac de {who} debe estar encendido y con Teevee abierto.',
    noBox: 'El servicio que une los dos dispositivos no responde. Comprueba tu conexión a Internet; seguimos intentándolo.',
    clock: 'La hora de este dispositivo parece incorrecta. Revisa Ajustes > General > Fecha y hora (ajuste automático).',
    macOn: 'El Mac de {who} debe estar encendido y con Teevee abierto. Si tarda mucho, pide un enlace nuevo.',
    waiting: 'Esperando a {who}…', secure: 'Conexión cifrada de extremo a extremo.', connecting: 'Conectando…', path: 'Buscando el camino más directo.',
    preparing: 'Preparando la conexión…', connected: 'Conectado', loading: 'Cargando Teevee…', retry: 'Reintentar', copyDiag: 'Copiar el diagnóstico', copied: 'Copiado',
    noMse: 'Este dispositivo no puede reproducir este vídeo a distancia.',
    disk: 'El disco del Mac está casi lleno. Pide a {who} que libere espacio y vuelve a intentarlo.',
    error: 'El Mac no ha podido enviar el vídeo. Vuelve a intentarlo; si sigue pasando, avisa a {who}.',
    cannotPlay: 'El vídeo no arranca con esta conexión. Vuelve a intentarlo; si sigue pasando, avisa a {who}.',
    cannotPlayOld: 'Este dispositivo es demasiado antiguo para reproducir este vídeo a distancia. Actualízalo si puedes: iOS 17.1 o posterior en el iPhone, iPadOS 13 o posterior en el iPad.'
  },
  it: {
    host: 'il tuo host',
    bad_link: ['Link incompleto', 'Questo link di invito è incompleto o danneggiato. Chiedi a {who|chi ti ha invitato} di rimandarlo.'],
    no_link: ['Manca il tuo link', 'Tocca il link nel messaggio che hai ricevuto per tornare qui. Se non funziona più, chiedi a {who|chi ti ha invitato} di rimandarlo.'],
    no_webrtc: ['Browser non compatibile', 'Teevee non può connettersi da questo browser. Apri questa pagina in Safari o Chrome aggiornati.'],
    fingerprint: ['Connessione rifiutata', 'Il dispositivo che ha risposto non è il Mac dell’invito (impronta di sicurezza diversa). Per prudenza la connessione è stata interrotta.'],
    suspended: ['Accesso sospeso', 'L’accesso è sospeso per ora. Riprova un po’ più tardi o avvisa {who}.'],
    rate_limited: ['Troppi tentativi', 'Aspetta un minuto prima di riprovare.'],
    replaced: ['Aperto altrove', 'Questo invito è appena stato aperto su un altro dispositivo.'],
    ice_failed: ['Connessione non riuscita', 'La tua rete e quella del Mac non permettono il collegamento diretto. Succede spesso con i dati mobili o con il Wi-Fi di un hotel: passa a un’altra rete (Wi-Fi se usi i dati mobili, dati mobili se usi il Wi-Fi) e riprova.'],
    used: ['Serve un nuovo link', 'Questo link è già stato usato altrove o non è più valido. Chiedi a {who|chi ti ha invitato} di mandartene uno nuovo.'],
    removed: ['Accesso rifiutato o revocato', 'La tua richiesta non è stata accettata, o il tuo accesso è stato revocato. Se è un errore, chiedi un nuovo link a {who|chi ti ha invitato}.'],
    client: ['Caricamento non riuscito', 'La connessione c’è, ma Teevee non si è caricato. Riprova.'],
    generic: ['Connessione non riuscita', 'Non è stato possibile connettersi. Riprova tra un attimo.'],
    direct: 'Connessione diretta', relay: 'Tramite relay', viaRelay: 'Connesso tramite relay', failed: 'Connessione non riuscita', reconnecting: 'Riconnessione…', lost: 'Connessione al Mac persa. Riconnessione…',
    lostLong: 'Ancora nessun collegamento. Controlla la connessione; il Mac di {who|chi ti ha invitato} deve essere acceso, con Teevee aperto.',
    noBox: 'Il servizio che collega i due dispositivi non risponde. Controlla la connessione a Internet; riproviamo in automatico.',
    clock: 'L’ora di questo dispositivo sembra sbagliata. Controlla Impostazioni > Generali > Data e ora (automatiche).',
    macOn: 'Il Mac di {who|chi ti ha invitato} deve essere acceso, con Teevee aperto. Se l’attesa è lunga, chiedi un nuovo link.',
    waiting: 'In attesa di {who|chi ti ha invitato}…', secure: 'Connessione crittografata end-to-end.', connecting: 'Connessione…', path: 'Ricerca del percorso più diretto.',
    preparing: 'Preparazione della connessione…', connected: 'Connesso', loading: 'Caricamento di Teevee…', retry: 'Riprova', copyDiag: 'Copia la diagnosi', copied: 'Copiato',
    noMse: 'Questo dispositivo non può riprodurre questo video a distanza.',
    disk: 'Il disco del Mac è quasi pieno. Chiedi a {who|chi ti ha invitato} di liberare spazio, poi riprova.',
    error: 'Il Mac non è riuscito a inviare il video. Riprova; se continua, avvisa {who}.',
    cannotPlay: 'Il video non parte con questa connessione. Riprova; se continua, avvisa {who}.',
    cannotPlayOld: 'Questo dispositivo è troppo vecchio per riprodurre il video a distanza. Aggiornalo se puoi: iOS 17.1 o successivo su iPhone, iPadOS 13 o successivo su iPad.'
  },
  ru: {
    host: 'хозяин',
    bad_link: ['Неполная ссылка', 'Ссылка-приглашение неполная или повреждена. Попроси хозяина ({who}) отправить её ещё раз.'],
    no_link: ['Нет ссылки', 'Нажми на полученную ссылку в сообщении, чтобы вернуться сюда. Если она больше не работает, попроси хозяина ({who}) отправить её ещё раз.'],
    no_webrtc: ['Браузер не поддерживается', 'Teevee не может подключиться из этого браузера. Открой эту страницу в обновлённом Safari или Chrome.'],
    fingerprint: ['Соединение отклонено', 'Ответившее устройство — не тот Mac из приглашения (другой отпечаток безопасности). Из предосторожности соединение разорвано.'],
    suspended: ['Доступ приостановлен', 'Доступ временно приостановлен. Повтори попытку позже или сообщи хозяину ({who}).'],
    rate_limited: ['Слишком много попыток', 'Подожди минуту перед новой попыткой.'],
    replaced: ['Открыто на другом устройстве', 'Это приглашение только что открыли на другом устройстве.'],
    ice_failed: ['Не удалось подключиться', 'Твоя сеть и сеть Mac не могут соединиться напрямую. Так часто бывает в мобильной сети или в Wi-Fi гостиницы: перейди в другую сеть (на Wi-Fi вместо мобильной или наоборот) и повтори попытку.'],
    used: ['Нужна новая ссылка', 'Эта ссылка уже использована или больше не действует. Попроси у хозяина ({who}) новую.'],
    removed: ['Доступ отклонён или закрыт', 'Запрос не принят, или доступ закрыт. Если это ошибка, попроси у хозяина ({who}) новую ссылку.'],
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
    cannotPlayOld: 'Это устройство слишком старое, чтобы воспроизвести видео на расстоянии. По возможности обнови его: iOS 17.1 или новее на iPhone, iPadOS 13 или новее на iPad.'
  }
};
var LANG = [navigator.language].concat(navigator.languages || []).map(function (l) { return String(l || '').slice(0, 2).toLowerCase(); }).filter(function (l) { return TEXTS[l]; })[0] || 'fr';
var T = TEXTS[LANG];
function fill(s) { if (!HOST) s = s.replace(/ \(\{who\}\)/g, ''); var out = s.replace(/\{who(?:\|([^}]*))?\}/g, function (_, alt) { return HOST || alt || T.host; }); return out.charAt(0).toUpperCase() + out.slice(1); }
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
  $('join-spinner').setAttribute('aria-label', T.connecting);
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
  var t, again = false;
  for (var n = 0; !t; n++) {
    try { t = await open(link, false); } catch (e) {
      // Liaison directe manquée : tout est repris une fois (nouveaux ports, nouvelles adresses) avant de le dire. Un passage raté par la 4G
      // ou la box réussit souvent au second essai ; la reconnexion en cours de film, elle, réessaie déjà sans fin.
      if (e && e.code === 'ice_failed' && !again) { again = true; step('avis', 'TUN-107', 'Liaison directe manquée, second essai', {}); continue; }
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
