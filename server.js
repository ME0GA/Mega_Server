const express = require('express');
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto'); // KIVOO_SECFIX S9: secure room codes.
const { Server } = require('socket.io');
const multer = require('multer');
const createTileMatchOnline = require('./tileMatchOnline');
const createUnoOnline = require('./unoOnline');
const createChessOnline = require('./chessOnline');
const createPoolOnline = require('./poolOnline');
const createGhamzaOnline = require('./ghamzaOnline');
const createPartyGames = require('./partyGames');
const { attachPush } = require('./push');
// KIVOO_SECFIX S6: isGuest + reverifySocket + refreshIdentity gate
// privileged actions on the verified Firebase UID, not on socket.id.
const { attachIdentity, uidOf, isGuest, reverifySocket, refreshIdentity, getAdmin } = require('./identity');
const { startAccountPurge } = require('./accountPurge');
const { startUnoRoomSweep, sweepStatus } = require('./unoRoomSweep');

// A refused game start must reach the player as a reason they can read: a
// stable code the client can localize, plus text in the room's own language.
const GAME_NAME_AR = {
  Ludo: 'لودو',
  Racing: 'سباق',
  Chess: 'شطرنج',
  UNO: 'أونو',
  'Tile Match': 'مباراة البلاطات',
  Ghamza: 'غمزة',
  Jackaroo: 'جاكارو',
};

function startRefused(room, code, min, max) {
  const isArabic = room && (room.language === 'ar' || room.language === 'العربية');
  const game = (room && room.gameType) || '';
  const name = isArabic ? GAME_NAME_AR[game] || game : game;
  const messages = {
    needPlayers: isArabic
      ? `${name} محتاج من ${min} لـ ${max} لاعبين`
      : `${name} needs ${min} to ${max} players`,
    needTwo: isArabic
      ? `${name} محتاج لاعبين اتنين بالظبط`
      : `${name} needs exactly two players`,
    needFour: isArabic
      ? `${name} محتاج 4 لاعبين بالظبط`
      : `${name} needs exactly 4 players`,
  };
  return { code, game, min, max, message: messages[code] || code };
}

const app = express();
const server = http.createServer(app);
app.set('trust proxy', 1);

// BUG 2 FIX (2026-12-05): room codes are 6 digits again (100000-999999),
// as the app and its players expect — the 8-letter codes from S9 broke
// join-by-code UX (hard to type or speak aloud) and the clients'
// notification validation. 6 digits = 1M combinations, so brute-forcing
// is possible in theory; the mitigation is the join-fail rate limiting on
// the join handlers, plus codes that only live while the room is open.
// Old 8-letter codes still join: lookups match the code string exactly,
// so rooms created before this change keep working until they close.
// (S9's crypto.randomBytes requirement stays — randomInt is the same
// secure source, just numeric.)

// Socket.IO listeners run unguarded: one malformed message used to throw an
// uncaught error and take the whole server (and every live room) down with it.
// These two handlers keep the process alive and leave a line in the log.
process.on('uncaughtException', (error) => {
  console.error('uncaughtException:', error && error.message ? error.message : error);
});
process.on('unhandledRejection', (error) => {
  console.error('unhandledRejection:', error && error.message ? error.message : error);
});

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 }
});
// One music library for the whole app, not one per room: a track uploaded in
// any room is in every room, and it stays there after the room closes. Files
// live on disk (MUSIC_DIR, point it at a mounted volume to survive a redeploy)
// with an index beside them, so a restart does not empty the library.
const MUSIC_DIR = process.env.MUSIC_DIR || path.join(__dirname, 'music-store');
const MUSIC_INDEX = path.join(MUSIC_DIR, 'index.json');
const musicFiles = new Map(); // id -> { id, file, name, title, contentType, size, addedBy, addedByName, addedAt }
// A song picked from a phone is stored here first: it can play in its room,
// but it only joins the shared library when the host or the co-host says so.
const pendingMusic = new Map();
const MAX_PENDING_MUSIC_FILES = 120;
let pendingMusicBytes = 0;
// Disk needs a ceiling too: without one, anyone can fill the container.
const MAX_STORED_MUSIC_BYTES = 1500 * 1024 * 1024;
const MAX_MUSIC_FILES = 300;
const MUSIC_MIME = /^audio\/[a-z0-9.+-]+$/i;
const UPLOAD_WINDOW_MS = 10 * 60 * 1000;
const UPLOAD_MAX_PER_WINDOW = 10;
const uploadHits = new Map();
let storedMusicBytes = 0;

// ---- cover art -----------------------------------------------------------
// Most song files carry their cover inside the file itself (an APIC frame in
// an mp3, a picture block in a flac, a covr atom in an m4a). In all of them
// the image is stored as raw bytes, so one scan for a JPEG or PNG signature
// finds it without pulling in a metadata library.
function findEmbeddedImage(buf) {
  if (!buf || buf.length < 4096) return null;
  const limit = Math.min(buf.length, 8 * 1024 * 1024);
  // KIVOO_SECFIX sweep (speed): the old loop walked the first 8 MB byte
  // by byte on every upload (~8M iterations on the event loop).
  // indexOf jumps straight to the next signature, so a file with no
  // cover costs one scan instead. Same matches, same order (earliest
  // signature first), same size checks as before; candidates past the
  // old loop's last index (limit - 5) are still ignored.
  const jpegSig = Buffer.from([0xff, 0xd8, 0xff]);
  const jpegEnd = Buffer.from([0xff, 0xd9]);
  const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  const head = buf.subarray(0, limit);
  let pos = 0;
  for (;;) {
    const nextJpeg = head.indexOf(jpegSig, pos);
    const nextPng = head.indexOf(pngSig, pos);
    if (nextJpeg === -1 && nextPng === -1) return null;
    const i = nextPng === -1 || (nextJpeg !== -1 && nextJpeg < nextPng) ? nextJpeg : nextPng;
    if (i > limit - 5) return null;
    if (i === nextJpeg) {
      const end = buf.indexOf(jpegEnd, i + 3);
      if (end > i + 1000 && end - i < 6 * 1024 * 1024) {
        return { type: 'image/jpeg', data: buf.subarray(i, end + 2) };
      }
    } else {
      const end = buf.indexOf(Buffer.from('IEND'), i);
      if (end > i + 1000 && end - i < 6 * 1024 * 1024) {
        return { type: 'image/png', data: buf.subarray(i, end + 8) };
      }
    }
    pos = i + 1;
  }
}

// No cover inside the file: ask a free artwork service for one by title. Best
// effort, in the background: the song plays with the letter tile until an
// answer arrives, and nothing waits on it.
function lookupRemoteArtwork(item) {
  try {
    const term = encodeURIComponent(String(item.title || '').trim().slice(0, 80));
    if (!term) return;
    const req = https.get(
      'https://itunes.apple.com/search?term=' + term + '&entity=song&limit=1',
      { timeout: 7000 },
      (res) => {
        let body = '';
        res.on('data', (chunk) => {
          body += chunk;
          if (body.length > 200000) req.destroy();
        });
        res.on('end', () => {
          try {
            const found = JSON.parse(body);
            const first = found && Array.isArray(found.results) ? found.results[0] : null;
            const art = first ? String(first.artworkUrl100 || '') : '';
            if (!art) return;
            item.artRemote = art.replace('100x100bb', '600x600bb');
            saveMusicIndex();
            // Keep a copy here: the app draws the cover from this server, so
            // the artwork survives the outside service changing or blocking us.
            downloadArtwork(item);
          } catch (_) {
            // Keep the letter tile.
          }
        });
      }
    );
    req.on('timeout', () => req.destroy());
    req.on('error', () => {});
  } catch (_) {
    // Keep the letter tile.
  }
}

// Pulls a looked-up cover down once and stores it beside the song, so every
// screen can draw it from this server instead of a foreign URL.
function downloadArtwork(item) {
  if (!item || item.artFile || item.artTried) return;
  const url = String(item.artRemote || '');
  if (!url) return;
  item.artTried = true;
  try {
    const req = https.get(url, { timeout: 8000 }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        return;
      }
      const chunks = [];
      let total = 0;
      res.on('data', (chunk) => {
        total += chunk.length;
        if (total > 4 * 1024 * 1024) {
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        if (!chunks.length) return;
        try {
          const buf = Buffer.concat(chunks);
          const image = findEmbeddedImage(buf) || { type: 'image/jpeg', data: buf };
          item.artFile = path.join(MUSIC_DIR, String(item.id) + '.art');
          item.artType = image.type;
          fs.writeFileSync(item.artFile, image.data);
          saveMusicIndex();
        } catch (_) {
          // The letter tile stays.
        }
      });
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => {});
  } catch (_) {
    // The letter tile stays.
  }
}

function loadMusicIndex() {
  try {
    fs.mkdirSync(MUSIC_DIR, { recursive: true });
    const list = JSON.parse(fs.readFileSync(MUSIC_INDEX, 'utf8'));
    (Array.isArray(list) ? list : []).forEach((item) => {
      if (!item || !item.id) return;
      const file = path.join(MUSIC_DIR, String(item.id));
      if (!fs.existsSync(file)) return;
      const size = Number(item.size) || 0;
      musicFiles.set(String(item.id), {
        id: String(item.id),
        file,
        name: String(item.name || 'music'),
        title: String(item.title || item.name || 'music'),
        contentType: String(item.contentType || 'audio/mpeg'),
        size,
        addedBy: String(item.addedBy || ''),
        addedByName: String(item.addedByName || ''),
        addedAt: Number(item.addedAt) || 0,
        artFile: fs.existsSync(path.join(MUSIC_DIR, String(item.id) + '.art'))
          ? path.join(MUSIC_DIR, String(item.id) + '.art')
          : '',
        artType: String(item.artType || ''),
        artRemote: String(item.artRemote || '')
      });
      storedMusicBytes += size;
    });
  } catch (_) {
    // First boot, or an unreadable index: start with an empty library.
  }
}

function saveMusicIndex() {
  try {
    fs.mkdirSync(MUSIC_DIR, { recursive: true });
    const list = Array.from(musicFiles.values()).map((item) => ({
      id: item.id,
      name: item.name,
      title: item.title,
      contentType: item.contentType,
      size: item.size,
      addedBy: item.addedBy,
      addedByName: item.addedByName,
      addedAt: item.addedAt,
      artType: item.artType || '',
      artRemote: item.artRemote || ''
    }));
    fs.writeFileSync(MUSIC_INDEX, JSON.stringify(list), 'utf8');
  } catch (_) {
    // A failed index write must never take a live room down.
  }
}

function musicItemView(item) {
  const baseUrl = process.env.PUBLIC_SERVER_URL || '';
  // An older entry that only has a foreign cover URL gets its copy now.
  if (!item.artFile && item.artRemote) downloadArtwork(item);
  return {
    id: item.id,
    title: item.title || item.name,
    name: item.name,
    addedBy: item.addedBy || '',
    addedByName: item.addedByName || '',
    addedAt: item.addedAt || 0,
    url: `${baseUrl}/room-music/${item.id}`,
    // The song's own cover, so every screen that lists a track can draw it.
    art: item.artFile ? `${baseUrl}/room-music/${item.id}/art` : '',
    artRemote: item.artRemote || ''
  };
}

function musicLibraryList() {
  return Array.from(musicFiles.values())
    .sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0))
    .map(musicItemView);
}

function removeMusicItem(id) {
  const item = musicFiles.get(String(id));
  if (!item) return false;
  musicFiles.delete(String(id));
  storedMusicBytes -= item.size || 0;
  try { fs.unlinkSync(item.file); } catch (_) { /* already gone */ }
  saveMusicIndex();
  return true;
}

/** Titles are compared without extension, punctuation or case, so "Amr Diab -
 *  Tamally Maak.mp3" and "tamally maak" count as the same song. */
function normalizeTitle(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/\.(mp3|m4a|wav|aac|ogg|opus|flac|wma|webm|mp4)$/i, '')
    .replace(/[^a-z0-9\u0600-\u06FF]+/g, ' ')
    .trim();
}

function findLibraryMatch(title) {
  const wanted = normalizeTitle(title);
  if (!wanted) return null;
  let found = null;
  musicFiles.forEach((item) => {
    if (found) return;
    if (normalizeTitle(item.title) === wanted || normalizeTitle(item.name) === wanted) found = item;
  });
  return found;
}

function musicById(id) {
  return musicFiles.get(String(id)) || pendingMusic.get(String(id)) || null;
}

/** Moves a phone-picked song into the shared library for every room. */
function promoteToLibrary(id, addedBy, addedByName) {
  const key = String(id || '');
  if (!key) return null;
  if (musicFiles.has(key)) return musicFiles.get(key);
  const item = pendingMusic.get(key);
  if (!item) return null;
  pendingMusic.delete(key);
  pendingMusicBytes -= item.size || 0;
  if (addedBy) item.addedBy = addedBy;
  if (addedByName) item.addedByName = addedByName;
  if (!item.addedAt) item.addedAt = Date.now();
  musicFiles.set(key, item);
  storedMusicBytes += item.size || 0;
  trimStoredMusic();
  saveMusicIndex();
  return item;
}

function trimPendingMusic() {
  while (pendingMusic.size > MAX_PENDING_MUSIC_FILES) {
    const first = pendingMusic.keys().next();
    if (first.done) break;
    const item = pendingMusic.get(first.value);
    pendingMusic.delete(first.value);
    if (item) {
      pendingMusicBytes -= item.size || 0;
      try { fs.unlinkSync(item.file); } catch (_) { /* already gone */ }
    }
  }
}

function trimStoredMusic() {
  while (musicFiles.size > MAX_MUSIC_FILES || storedMusicBytes > MAX_STORED_MUSIC_BYTES) {
    let oldestId = null;
    let oldestAt = Infinity;
    musicFiles.forEach((item, id) => {
      const at = item.addedAt || 0;
      if (at < oldestAt) { oldestAt = at; oldestId = id; }
    });
    if (!oldestId) break;
    removeMusicItem(oldestId);
  }
}

loadMusicIndex();

// Wrong room-code guesses: a per-IP cap so six digits stay worth having.
const JOIN_FAIL_WINDOW_MS = 5 * 60 * 1000;
const JOIN_FAIL_MAX = 8;
const joinFails = new Map();
function joinIpOf(socket) {
  const fwd = socket.handshake.headers['x-forwarded-for'];
  if (fwd) return String(fwd).split(',')[0].trim();
  return socket.handshake.address || 'unknown';
}
function joinFailList(ip) {
  const now = Date.now();
  const list = (joinFails.get(ip) || []).filter((t) => now - t < JOIN_FAIL_WINDOW_MS);
  joinFails.set(ip, list);
  return list;
}
function joinFailBlocked(ip) {
  return joinFailList(ip).length >= JOIN_FAIL_MAX;
}
function recordJoinFail(ip) {
  joinFailList(ip).push(Date.now());
}
function uploadAllowed(ip) {
  const key = String(ip || 'unknown');
  const now = Date.now();
  const hits = (uploadHits.get(key) || []).filter((at) => now - at < UPLOAD_WINDOW_MS);
  if (hits.length >= UPLOAD_MAX_PER_WINDOW) return false;
  hits.push(now);
  uploadHits.set(key, hits);
  return true;
}

// KIVOO_SECFIX sweep (speed): voiceRoomAction had no throttle — one
// socket could fire actions at line rate and every action broadcasts
// the full room state (members + the whole music queue). 30 actions
// in a rolling 1s window is far above any human cadence (mic, seat,
// music, chat). Same per-socket window style as joinVoiceRoom.
const VOICE_ACTION_WINDOW_MS = 1000;
const VOICE_ACTION_MAX = 30;
function voiceActionAllowed(socket) {
  const now = Date.now();
  if (!socket.voiceActionWindowStart || now - socket.voiceActionWindowStart > VOICE_ACTION_WINDOW_MS) {
    socket.voiceActionWindowStart = now;
    socket.voiceActionAttempts = 0;
  }
  socket.voiceActionAttempts = (socket.voiceActionAttempts || 0) + 1;
  return socket.voiceActionAttempts <= VOICE_ACTION_MAX;
}

// KIVOO_SECFIX sweep (speed): room creation had no cap — one socket
// could mint unlimited rooms. 10 rooms a minute per socket is far
// above legitimate use (a player opens one room at a time).
const CREATE_ROOM_WINDOW_MS = 60 * 1000;
const CREATE_ROOM_MAX = 10;
function createRoomAllowed(socket) {
  const now = Date.now();
  if (!socket.createWindowStart || now - socket.createWindowStart > CREATE_ROOM_WINDOW_MS) {
    socket.createWindowStart = now;
    socket.createAttempts = 0;
  }
  socket.createAttempts = (socket.createAttempts || 0) + 1;
  return socket.createAttempts <= CREATE_ROOM_MAX;
}

// نفس قائمة الكلمات الممنوعة اللي في التطبيق، والفلتر هنا كمان عشان أي رسالة
// توصل للسيرفر تتفحص قبل ما تتبعت لغرفة كاملة.
const BANNED_WORDS = [
  'fuck', 'fuk', 'shit', 'bitch', 'bastard', 'asshole', 'dickhead', 'pussy',
  'cunt', 'whore', 'slut', 'nigga', 'nigger', 'faggot', 'rape', 'porn',
  'nazi', 'hitler', 'kys'
];

function containsBannedWord(text) {
  const normalized = String(text || '')
    .toLowerCase()
    .replace(/[^a-z0-9\u0600-\u06FF]/g, '');
  if (!normalized) return false;
  return BANNED_WORDS.some((word) => normalized.includes(word));
}

// قراءة JSON في جسم الطلب (يستخدمها مسار الإشعارات /api/push)
app.use(express.json({ limit: '1mb' }));

// CORS for the plain HTTP API (music upload, library, username check):
// socket.io has its own CORS config but it never touches these routes, so a
// browser client on kivoo-kivoo.web.app was blocked - every music upload died
// on the preflight before it reached multer.
app.use((req, res, next) => {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.set('Access-Control-Allow-Headers', 'Content-Type, x-socket-id');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

// إعدادات CORS للسماح بالاتصال من Flutter Web
const allowedOrigins = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(',').map((o) => o.trim()).filter(Boolean)
  : '*';
const io = new Server(server, {
  cors: {
    origin: allowedOrigins,
    methods: ["GET", "POST"]
  }
});

// هوية كل اتصال بتتحسم قبل أي معالج: توكن Firebase صحيح = مستخدم، غير كده ضيف.
attachIdentity(io);

// KIVOO_SECFIX S6: host authority comes from the verified Firebase UID.
// Rooms keep `host` (socket.id) for seat/transfer mechanics, but every
// authorization decision uses `hostUid` + this helper instead. A guest has
// no uid, so guests can never be host. On reconnect the uid is the same
// while socket.id changes, so host authority survives a dropped connection
// (the old socket.id check lost it). Rooms are in-memory and `hostUid` is
// always set at creation by the patched code; the socket.id fallback below
// only covers rooms created before this patch lands and can be removed
// after the next deploy.
function isHostSocket(socket, room) {
  if (!room || !socket) return false;
  if (room.hostUid) {
    const uid = uidOf(socket);
    return uid !== '' && uid === room.hostUid;
  }
  return room.host === socket.id;
}

// إشعارات الخلفية: بتشتغل لما FIREBASE_SERVICE_ACCOUNT يكون موجود على Railway
attachPush(app, io);

// مسار رئيسي للتأكد أن السيرفر شغال لما تفتحه في المتصفح
app.get('/', (req, res) => {
  res.send('🚀 Mega Server is running perfectly!');
});

// توفر اسم المستخدم لشاشة التسجيل: القواعد بتمنع قراءة usernames قبل الدخول،
// فالفحص بيحصل هنا. الرد بيقول متاح/مش متاح بس، ومفيش أي بيانات عن الحاجز.
const usernameHits = new Map();
function usernameLookupAllowed(ip) {
  const key = String(ip || 'unknown').slice(0, 64);
  const now = Date.now();
  const entry = usernameHits.get(key);
  if (!entry || now - entry.start > 60 * 1000) {
    usernameHits.set(key, { start: now, count: 1 });
    return true;
  }
  entry.count += 1;
  return entry.count <= 20;
}

app.get('/uno-sweep-status', (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(sweepStatus());
});

app.get('/username-available', async (req, res) => {
  // The app is served from kivoo-kivoo.web.app, so the browser needs CORS on
  // this one public endpoint or the sign-up check silently fails.
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Cache-Control', 'no-store');
  if (!usernameLookupAllowed(req.ip)) {
    return res.status(429).json({ error: 'rate_limited' });
  }
  const normalized = String(req.query.name || '')
    .trim()
    .replace(/[^A-Za-z0-9_]/g, '')
    .toLowerCase();
  if (!normalized) return res.json({ available: false, reason: 'invalid' });
  const adminApp = getAdmin();
  if (!adminApp) return res.status(503).json({ error: 'unavailable' });
  try {
    const doc = await adminApp
      .firestore()
      .collection('usernames')
      .doc(normalized)
      .get();
    return res.json({ available: !doc.exists });
  } catch (error) {
    return res.status(500).json({ error: 'lookup_failed' });
  }
});



// Uploads are for people actually using the app: the client sends its live
// socket id, and anything without a connected socket is refused before the
// file is even read. (The header was sent before but never checked.)
function requireLiveSocket(req, res, next) {
  const sid = String(req.get('x-socket-id') || '');
  if (!sid || !io.sockets.sockets.has(sid)) {
    res.set('Access-Control-Allow-Origin', '*');
    return res.status(403).json({ error: 'connect to the app first' });
  }
  next();
}

// KIVOO_SECFIX sweep (speed): the upload limit used to be checked
// inside the handler, after multer had already buffered the whole
// file in memory — a repeat uploader could push 25 MB files at line
// rate and only get a 429 afterwards. Check before multer reads
// the body. (The in-handler check is removed, so one upload costs
// one hit, not two.)
function requireUploadAllowed(req, res, next) {
  if (!uploadAllowed(req.ip)) {
    res.set('Access-Control-Allow-Origin', '*');
    return res.status(429).json({ error: 'too many uploads, try later' });
  }
  next();
}

app.post('/api/room-music', requireLiveSocket, requireUploadAllowed, upload.single('file'), (req, res) => {
  // The app runs on its own origin, so the browser needs CORS on the library.
  res.set('Access-Control-Allow-Origin', '*');
  if (!req.file) return res.status(400).json({ error: 'Audio file is required' });
  // Only real audio: the file is served back from this origin, so an HTML or
  // SVG payload would run as a page here.
  if (!MUSIC_MIME.test(String(req.file.mimetype || ''))) {
    return res.status(415).json({ error: 'audio files only' });
  }

  const id = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const file = path.join(MUSIC_DIR, id);
  try {
    fs.mkdirSync(MUSIC_DIR, { recursive: true });
    fs.writeFileSync(file, req.file.buffer);
  } catch (error) {
    return res.status(500).json({ error: 'could not store the file' });
  }
  const item = {
    id,
    file,
    size: req.file.buffer.length,
    contentType: String(req.file.mimetype),
    name: String(req.file.originalname || 'music').slice(0, 120),
    title: String((req.body && req.body.title) || req.file.originalname || 'music').slice(0, 120),
    addedBy: String((req.body && req.body.addedBy) || '').slice(0, 80),
    addedByName: String((req.body && req.body.addedByName) || '').slice(0, 60),
    addedAt: Date.now()
  };
  // The cover: from the file itself when it carries one, otherwise looked up
  // by title in the background.
  const embedded = findEmbeddedImage(req.file.buffer);
  if (embedded) {
    try {
      item.artFile = path.join(MUSIC_DIR, `${id}.art`);
      item.artType = embedded.type;
      fs.writeFileSync(item.artFile, embedded.data);
    } catch (_) {
      // The song still plays without a cover.
    }
  } else {
    lookupRemoteArtwork(item);
  }
  // Picking a song from a phone does not put it in the shared library: it is
  // held here until the host or the co-host adopts it.
  pendingMusic.set(id, item);
  pendingMusicBytes += item.size;
  trimPendingMusic();

  const baseUrl = process.env.PUBLIC_SERVER_URL || `${req.protocol}://${req.get('host')}`;
  const view = musicItemView(item);
  view.url = `${baseUrl}/room-music/${id}`;
  view.pending = true;
  res.json(view);
});

// The whole shared library, newest first: every room reads the same list.
app.get('/api/music-library', (req, res) => {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Cache-Control', 'no-store');
  res.json({ tracks: musicLibraryList() });
});

// The cover of one track, stored beside the song.
app.get('/room-music/:id/art', (req, res) => {
  const music = musicById(req.params.id);
  if (!music || !music.artFile || !fs.existsSync(music.artFile)) {
    return res.status(404).end();
  }
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Cache-Control', 'public, max-age=86400');
  res.type(music.artType || 'image/jpeg');
  fs.createReadStream(music.artFile).pipe(res);
});

app.get('/room-music/:id', (req, res) => {
  const music = musicById(req.params.id);
  if (!music || !music.file || !fs.existsSync(music.file)) {
    return res.status(404).send('Music file not found');
  }
  const safeType = MUSIC_MIME.test(music.contentType) ? music.contentType : 'application/octet-stream';
  // The web player fetches the file from another origin, so it needs CORS and
  // the range headers exposed, otherwise seeking and playback fail silently.
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Expose-Headers', 'Content-Range, Content-Length, Accept-Ranges');
  const total = fs.statSync(music.file).size;
  res.set('Content-Type', safeType);
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Content-Disposition', `inline; filename="${music.name.replace(/[^a-zA-Z0-9._-]/g, '_')}"`);
  res.set('Accept-Ranges', 'bytes');
  // Ranges are what let a phone seek and stay with the rest of the room.
  const range = req.headers.range;
  if (range) {
    const match = /bytes=(\d*)-(\d*)/.exec(String(range));
    let start = match && match[1] ? parseInt(match[1], 10) : 0;
    let end = match && match[2] ? parseInt(match[2], 10) : total - 1;
    if (!Number.isFinite(start) || start < 0) start = 0;
    if (!Number.isFinite(end) || end >= total) end = total - 1;
    if (end < start) {
      res.status(416).set('Content-Range', `bytes */${total}`).end();
      return;
    }
    res.status(206);
    res.set('Content-Range', `bytes ${start}-${end}/${total}`);
    res.set('Content-Length', String(end - start + 1));
    fs.createReadStream(music.file, { start, end }).pipe(res);
    return;
  }
  res.set('Content-Length', String(total));
  fs.createReadStream(music.file).pipe(res);
});

const rooms = {};
const voiceRooms = {};

function generateUniqueRoomCode() {
  let roomCode = generateRoomCode();
  while (rooms[roomCode] || voiceRooms[roomCode]) {
    roomCode = generateRoomCode();
  }
  return roomCode;
}

function voiceRoomSnapshot(room) {
  return {
    roomCode: room.roomCode,
    roomName: room.roomName,
    roomType: room.roomType,
    gameType: room.gameType,
    maxMembers: room.maxMembers,
    isPublic: room.isPublic,
    coHost: room.coHost || null,
    musicEnabled: room.musicEnabled === true,
    music: room.music || null,
    musicQueue: room.musicQueue || [],
    musicVolume: typeof room.musicVolume === 'number' ? room.musicVolume : 0.8,
    members: room.members,
    seats: room.seats || [],
    lockedSeats: room.lockedSeats || []
  };
}

function emitVoiceRoomState(roomCode) {
  const room = voiceRooms[roomCode];
  if (room) {
    io.to(roomCode).emit('voiceRoomState', voiceRoomSnapshot(room));
  }
}

// Player ids are handed to clients and used to address players, so two live
// sockets must never share one.
const usedPlayerIds = new Set();

function generatePlayerId() {
  let playerId = '';
  do {
    playerId = Math.floor(10000000 + Math.random() * 90000000).toString();
  } while (usedPlayerIds.has(playerId));
  usedPlayerIds.add(playerId);
  return playerId;
}

// بنك أسئلة تجريبي لـ Quiz Game
const sampleQuestions = [
  {
    question: 'ما هي عاصمة مصر؟',
    options: ['الأسكندرية', 'القاهرة', 'الجيزة', 'أسوان'],
    correctIndex: 1
  },
  {
    question: 'ما هو الكوكب الملقب بالكوكب الأحمر؟',
    options: ['الزهرة', 'المشتري', 'المريخ', 'زحل'],
    correctIndex: 2
  },
  {
    question: 'كم عدد أضلاع المثلث؟',
    options: ['3', '4', '5', '6'],
    correctIndex: 0
  }
];

function generateRoomCode() {
  // BUG 2 FIX (2026-12-05): 6 digits again. crypto.randomInt, not
  // Math.random — the code must not be predictable from a previous code.
  return String(crypto.randomInt(100000, 1000000));
}

// دالة إظهار النتيجة والانتقال للسؤال التالي
function revealAnswerAndNext(roomCode) {
  const room = rooms[roomCode];
  if (!room || room.status !== 'playing') return;

  if (room.timer) clearTimeout(room.timer);

  const currentQ = room.questions[room.currentQuestionIndex];

  // 1. إرسال الإجابة الصحيحة للجميع
  io.to(roomCode).emit('answerResult', {
    correctIndex: currentQ.correctIndex
  });

  // 2. الانتظار 3 ثوانٍ ثم الانتقال للسؤال التالي
  setTimeout(() => {
    if (rooms[roomCode]) {
      rooms[roomCode].currentQuestionIndex++;
      startQuestionTimer(roomCode);
    }
  }, 3000);
}

// دالة مساعدة لإرسال الأسئلة بالتتابع وإدارة العداد
function startQuestionTimer(roomCode) {
  const room = rooms[roomCode];
  if (!room) return;

  const currentQ = room.questions[room.currentQuestionIndex];

  if (!currentQ) {
    // انتهت الأسئلة -> إرسال النتائج النهائية
    endGame(roomCode);
    return;
  }

  // إعادة تصفير استجابات الأسئلة لهذه الدورة
  room.answersCount = 0;
  room.players.forEach(p => p.hasAnswered = false);

  // إرسال السؤال لجميع اللاعبين
  io.to(roomCode).emit('nextQuestion', {
    question: currentQ.question,
    options: currentQ.options,
    questionIndex: room.currentQuestionIndex + 1,
    totalQuestions: room.questions.length
  });

  // ⏱️ العداد التنازلي في السيرفر (30 ثانية لتطابق الفلاتر)
  room.timer = setTimeout(() => {
    revealAnswerAndNext(roomCode);
  }, 30000);
}

function endGame(roomCode) {
  const room = rooms[roomCode];
  if (!room) return;

  if (room.timer) clearTimeout(room.timer);

  // ترتيب اللاعبين حسب النقاط
  const sortedScores = room.players
    .map(p => ({ name: p.name, score: p.score || 0 }))
    .sort((a, b) => b.score - a.score);

  io.to(roomCode).emit('gameOver', { scores: sortedScores });

  // إرجاع حالة الغرفة لمرحلة اللوبي
  room.status = 'lobby';
  room.currentQuestionIndex = 0;
}

const chessOnline = createChessOnline(io);
const poolOnline = createPoolOnline(io, { uidOf, isGuest, getAdmin });
const partyGames = createPartyGames(io);
// UNO room state on the server. Step 2: the engine is authoritative —
// server.js starts it from startGame / launchGame, leaves and disconnects
// feed it, and attach() serves the client intents (unoSync / unoPlay /
// unoDraw / unoLeave / unoReaction / unoRematch). A rematch sends the
// game-room lobby back to 'lobby' through onRematch.
const unoOnline = createUnoOnline(io, {
  onRematch: (code) => {
    const room = rooms[code];
    if (room) room.status = 'lobby';
  },
});
// Ghamza room state on the server. Same wiring as UNO: the engine is
// authoritative — server.js starts it from launchGame / startGame, leaves
// and disconnects feed it, and attach() serves the client intents
// (ghamzaSync / ghamzaWink / ghamzaUndo / ghamzaAccuseStart /
// ghamzaAccusePick / ghamzaAccuseCancel / ghamzaLeave / ghamzaRematch).
// A rematch sends the game-room lobby back to 'lobby' through onRematch.
const ghamzaOnline = createGhamzaOnline(io, {
  onRematch: (code) => {
    const room = rooms[code];
    if (room) room.status = 'lobby';
  },
});
const tileMatchOnline = createTileMatchOnline(io, {
  // Tile Match can be launched from a voice room or from a plain game room
  // (createRoom/startGame): both can ask for a rematch lobby.
  getVoiceRoom: (code) => {
    if (voiceRooms[code]) return voiceRooms[code];
    const room = rooms[code];
    if (!room) return null;
    return {
      gameType: room.gameType,
      host: room.host,
      members: room.players,
      gamePlayers: room.maxPlayers
    };
  }
});

io.on('connection', (socket) => {
  console.log('⚡ Player connected:', socket.id);
  // KIVOO_SECFIX S6: re-check the handshake token every 15 minutes while
  // the socket stays connected. A revoked token demotes the socket to guest
  // (identity.js); the client then reconnects with a fresh token (its
  // socket service refreshes the token before every reconnect) and
  // re-joins as the same uid, so hostUid authority survives the reconnect.
  // 'identityRevoked' tells a listening client to reconnect right away;
  // clients that do not listen yet just fail the next privileged action
  // with the session-expired message instead.
  socket.reverifyTimer = setInterval(() => {
    reverifySocket(socket).then((ok) => {
      if (!ok) socket.emit('identityRevoked');
    }).catch(() => {});
  }, 15 * 60 * 1000);
  // KIVOO_SECFIX S6: the client sends its refreshed Firebase ID token here
  // whenever Firebase rotates it, so the stored handshake token never goes
  // stale mid-connection. (Client follow-up: emit this from the socket
  // service on token refresh.)
  socket.on('refreshToken', (data = {}) => {
    refreshIdentity(socket, data && data.token).catch(() => {});
  });
  tileMatchOnline.attach(socket);
  unoOnline.attach(socket);
  chessOnline.attach(socket);
  poolOnline.attach(socket);
  ghamzaOnline.attach(socket);
  partyGames.attach(socket);

  // --- 0. إنشاء وإرسال Player ID فريد للعميل عند الاتصال ---
  const playerId = generatePlayerId();
  socket.playerId = playerId;
  socket.emit('your_player_id', { playerId: socket.playerId });

  socket.on('createVoiceRoom', async (data = {}) => {
    // KIVOO_SECFIX sweep (speed): cap room creation per socket.
    if (!createRoomAllowed(socket)) {
      return socket.emit('voiceRoomError', 'too many rooms, try again shortly');
    }
    // KIVOO_SECFIX S6: a guest (no verified token) cannot create a room or
    // act as host. The token is re-checked here, not only at handshake.
    if (isGuest(socket) || !(await reverifySocket(socket))) {
      return socket.emit('voiceRoomError', 'سجل دخول أولاً لإنشاء غرفة');
    }
    const roomCode = generateUniqueRoomCode();
    const room = {
      roomCode,
      roomName: String(data.roomName || 'Voice Room').trim().slice(0, 40),
      roomType: String(data.roomType || 'عادي'),
      gameType: String(data.gameType || 'Quiz Game'),
      password: String(data.password || ''),
      maxMembers: Math.min(Math.max(Number(data.maxMembers) || 2, 2), 10),
      isPublic: data.isPublic !== false,
      music: null,
      musicQueue: [],
      musicVolume: 0.8,
      coHost: null,
      musicEnabled: false,
      seats: new Array(8).fill(null),
      lockedSeats: new Array(8).fill(false),
      host: socket.id,
      hostUid: uidOf(socket),
      members: [{
        id: socket.id,
        uid: uidOf(socket),
        playerId: socket.playerId,
        name: String(data.playerName || 'Guest').trim().slice(0, 30),
        isHost: true,
        isCoHost: false,
        isMuted: false,
        isSpeaking: false
      }]
    };

    voiceRooms[roomCode] = room;
    socket.join(roomCode);
    socket.voiceRoomCode = roomCode;
    socket.emit('voiceRoomCreated', voiceRoomSnapshot(room));
    emitVoiceRoomState(roomCode);
    console.log(`🎙️ Voice room ${roomCode} created by ${room.members[0].name}`);
  });

  socket.on('joinVoiceRoom', (data = {}) => {
    // Four-digit codes are guessable: cap the attempts one socket can make.
    const now = Date.now();
    if (!socket.joinWindowStart || now - socket.joinWindowStart > 60000) {
      socket.joinWindowStart = now;
      socket.joinAttempts = 0;
    }
    socket.joinAttempts = (socket.joinAttempts || 0) + 1;
    if (socket.joinAttempts > 30) {
      return socket.emit('voiceRoomError', 'too many attempts, try again shortly');
    }
    const joinIp = joinIpOf(socket);
    if (joinFailBlocked(joinIp)) {
      return socket.emit('voiceRoomError', 'too many wrong codes, try again later');
    }
    const roomCode = String(data.roomCode || '').trim();
    const room = voiceRooms[roomCode];
    if (!room) {
    recordJoinFail(joinIp);
    return socket.emit('voiceRoomError', 'الغرفة الصوتية غير موجودة');
  }
    if (room.password !== String(data.password || '')) {
    recordJoinFail(joinIp);
    return socket.emit('voiceRoomError', 'كلمة مرور الغرفة غير صحيحة');
    }
    const uid = uidOf(socket);
    // A reload or a dropped connection comes back with the same uid: take the
    // old seat over (host included) instead of seating the player twice.
    const existing = uid
      ? room.members.find((item) => item.uid === uid)
      : null;
    if (existing) {
      const wasHost = existing.isHost || room.hostUid === existing.uid;
      const oldSocketId = existing.id;
      existing.id = socket.id;
      existing.playerId = socket.playerId;
      existing.name = String(data.playerName || existing.name || 'Guest')
        .trim()
        .slice(0, 30);
      existing.isSpeaking = false;
      if (wasHost) {
        room.host = socket.id;
        // KIVOO_SECFIX S6 sweep: the rejoined host's uid becomes
        // hostUid, so the host gates keep working after reconnect.
        room.hostUid = existing.uid || '';
      }
      if (existing.isCoHost) room.coHost = socket.id;
      if (room.seats) {
        room.seats = room.seats.map((s) => (s === oldSocketId ? socket.id : s));
      }
      if (room.rejoinTimer) {
        clearTimeout(room.rejoinTimer);
        room.rejoinTimer = null;
      }
      socket.join(roomCode);
      socket.voiceRoomCode = roomCode;
      socket.emit('voiceRoomJoined', voiceRoomSnapshot(room));
      socket.to(roomCode).emit('voiceRoomMemberJoined', existing);
      emitVoiceRoomState(roomCode);
      return;
    }
    if (room.members.length >= room.maxMembers) {
      return socket.emit('voiceRoomError', 'الغرفة الصوتية مكتملة');
    }

    const member = {
      id: socket.id,
      uid,
      playerId: socket.playerId,
      name: String(data.playerName || 'Guest').trim().slice(0, 30),
      isHost: false,
      isCoHost: false,
      isMuted: false,
      isSpeaking: false
    };
    room.members.push(member);
    // A room whose host died before anyone else joined (or while it sat
    // empty) keeps a dead socket as room.host: nothing promotes and every
    // host-gated action is dead. The first new joiner takes the host role;
    // the host sits on the stage, not on a seat.
    if (!room.members.some((item) => item.isHost)) {
      member.isHost = true;
      room.host = socket.id;
      // KIVOO_SECFIX S6 sweep: the new host's uid becomes hostUid —
      // without this every host gate below fails closed for them,
      // because hostUid still pointed at the dead host.
      room.hostUid = uid;
    }
    if (room.seats && !member.isHost) {
      const free = room.seats.findIndex(
        (s, i) => s === null && !(room.lockedSeats && room.lockedSeats[i])
      );
      if (free !== -1) room.seats[free] = socket.id;
    }
    socket.join(roomCode);
    socket.voiceRoomCode = roomCode;
    socket.emit('voiceRoomJoined', voiceRoomSnapshot(room));
    socket.to(roomCode).emit('voiceRoomMemberJoined', member);
    emitVoiceRoomState(roomCode);
  });

  // A reload puts the player back in their last room. Ask first, so a room
  // that was closed in the meantime is forgotten instead of retried on every
  // load and left sitting on a dead seat.
  socket.on('checkVoiceRoom', (data = {}) => {
    const roomCode = String(data.roomCode || '').trim();
    socket.emit('voiceRoomStatus', {
      roomCode,
      exists: !!voiceRooms[roomCode]
    });
  });

  // The open-room list on the Voice Rooms tab: every public room with its
  // name, who is in it and how many seats are taken. Passwords never leave the
  // server, only whether the room has one.
  let lastRoomListAt = 0;
  socket.on('listVoiceRooms', () => {
    const now = Date.now();
    if (now - lastRoomListAt < 1000) return;
    lastRoomListAt = now;
    const list = Object.values(voiceRooms)
      .filter((room) => room && room.isPublic !== false && room.members.length > 0)
      .map((room) => {
        const host = room.members.find((m) => m.isHost) || room.members[0];
        return {
          roomCode: room.roomCode,
          roomName: room.roomName,
          gameType: room.gameType,
          memberCount: room.members.length,
          maxMembers: room.maxMembers,
          hasPassword: !!room.password,
          hostName: host ? host.name : '',
          memberNames: room.members.slice(0, 4).map((m) => m.name)
        };
      })
      .sort((a, b) => b.memberCount - a.memberCount)
      .slice(0, 50);
    socket.emit('voiceRoomList', list);
  });

  socket.on('voiceRoomAction', async (data = {}) => {
    const roomCode = String(data.roomCode || '').trim();
    const room = voiceRooms[roomCode];
    const member = room?.members.find(item => item.id === socket.id);
    if (!room || !member) return socket.emit('voiceRoomError', 'لست داخل هذه الغرفة');

    // KIVOO_SECFIX sweep (speed): drop action floods before the token
    // re-check and the full-room state broadcast below.
    if (!voiceActionAllowed(socket)) return;

    // KIVOO_SECFIX S6: one re-check per action (cached for 5 minutes inside
    // reverifySocket, so chatty actions do not each cost a Firebase call).
    // A revoked/expired token demotes the socket to guest here; the host
    // gates below then fail closed. Non-privileged actions (mic, seats)
    // intentionally keep working without a fresh token.
    await reverifySocket(socket);

    const action = data.action;
    if (action === 'toggleMic') {
      member.isMuted = data.isMuted === true;
      emitVoiceRoomState(roomCode);
      return;
    }

    if (action === 'transferHost') {
      if (!isHostSocket(socket, room) && member.isCoHost !== true) {
        return socket.emit('voiceRoomError', 'المالك أو المساعد فقط يستطيع نقل الملكية');
      }
      const nextHost = room.members.find(item => item.id === String(data.memberId || ''));
      if (!nextHost) return;
      if (nextHost.id === socket.id && !isHostSocket(socket, room)) {
        return socket.emit('voiceRoomError', 'المساعد لا يستطيع نقل الملكية لنفسه');
      }
      const prevHostId = room.host;
      room.members.forEach(item => { item.isHost = item.id === nextHost.id; });
      room.host = nextHost.id;
      room.hostUid = nextHost.uid || '';
      if (room.coHost === nextHost.id) {
        room.coHost = null;
        nextHost.isCoHost = false;
      }
      if (room.seats) {
        room.seats = room.seats.map((s) => (s === nextHost.id ? null : s));
        const freeSeat = room.seats.findIndex(
          (s, i) => s === null && !(room.lockedSeats && room.lockedSeats[i])
        );
        if (freeSeat !== -1) room.seats[freeSeat] = prevHostId;
      }
      emitVoiceRoomState(roomCode);
      return;
    }

    if (action === 'setMemberMuted') {
      if (!isHostSocket(socket, room) && member.isCoHost !== true) return;
      const mutedTarget = room.members.find(item => item.id === String(data.memberId || ''));
      if (!mutedTarget || mutedTarget.id === socket.id || mutedTarget.isHost) return;
      mutedTarget.isMuted = data.isMuted === true;
      const mutedSocket = io.sockets.sockets.get(mutedTarget.id);
      if (mutedSocket) {
        mutedSocket.emit('voiceRoomForceMuted', {
          roomCode,
          isMuted: mutedTarget.isMuted
        });
      }
      emitVoiceRoomState(roomCode);
      return;
    }

    if (action === 'kickMember') {
      if (!isHostSocket(socket, room) && member.isCoHost !== true) return;
      const kicked = room.members.find(item => item.id === String(data.memberId || ''));
      if (!kicked || kicked.id === socket.id || kicked.isHost) return;
      room.members = room.members.filter(item => item.id !== kicked.id);
      if (room.coHost === kicked.id) room.coHost = null;
      if (room.seats) {
        room.seats = room.seats.map((s) => (s === kicked.id ? null : s));
      }
      const kickedSocket = io.sockets.sockets.get(kicked.id);
      if (kickedSocket) {
        kickedSocket.leave(roomCode);
        kickedSocket.voiceRoomCode = null;
        kickedSocket.emit('voiceRoomKicked', { roomCode });
      }
      io.to(roomCode).emit('voiceRoomMemberLeft', kicked.id);
      emitVoiceRoomState(roomCode);
      return;
    }

    if (action === 'takeSeat') {
      if (member.isHost || isHostSocket(socket, room)) return;
      const seatIndex = Number(data.seatIndex);
      if (!room.seats || !Number.isInteger(seatIndex) || seatIndex < 0 || seatIndex >= room.seats.length) return;
      if (room.lockedSeats && room.lockedSeats[seatIndex]) {
        return socket.emit('voiceRoomError', 'الكرسي ده مقفول');
      }
      if (room.seats[seatIndex] && room.seats[seatIndex] !== socket.id) {
        return socket.emit('voiceRoomError', 'الكرسي ده محجوز');
      }
      room.seats = room.seats.map((s) => (s === socket.id ? null : s));
      room.seats[seatIndex] = socket.id;
      emitVoiceRoomState(roomCode);
      return;
    }

    if (action === 'lockSeat') {
      if (!isHostSocket(socket, room) && member.isCoHost !== true) return;
      const lockIndex = Number(data.seatIndex);
      if (!room.seats || !Number.isInteger(lockIndex) || lockIndex < 0 || lockIndex >= room.seats.length) return;
      room.lockedSeats[lockIndex] = data.locked === true;
      if (room.lockedSeats[lockIndex] && room.seats[lockIndex]) {
        room.seats[lockIndex] = null;
      }
      emitVoiceRoomState(roomCode);
      return;
    }

    // The host names one member as co-host. The co-host holds the host's
    // member-management powers but can never kick or remove the host, and
    // only the host names or drops the co-host.
    if (action === 'setCoHost') {
      // KIVOO_SECFIX S6: only the host names the co-host (see the comment
      // above): a co-host cannot name another co-host.
      if (!isHostSocket(socket, room)) {
        return socket.emit('voiceRoomError', 'المالك فقط يستطيع اختيار المساعد');
      }
      const picked = room.members.find(item => item.id === String(data.memberId || ''));
      if (!picked || picked.id === socket.id) return;
      room.coHost = picked.id;
      room.members.forEach(item => { item.isCoHost = item.id === picked.id; });
      emitVoiceRoomState(roomCode);
      return;
    }

    if (action === 'removeCoHost') {
      // KIVOO_SECFIX S6: only the host drops the co-host, same as setCoHost.
      if (!isHostSocket(socket, room)) return;
      room.coHost = null;
      room.members.forEach(item => { item.isCoHost = false; });
      emitVoiceRoomState(roomCode);
      return;
    }

    // Music stays off until the host switches it on from the room menu; only
    // then can the host or the co-host control playback.
    if (action === 'setMusicEnabled') {
      if (!isHostSocket(socket, room)) return;
      room.musicEnabled = data.enabled === true;
      if (!room.musicEnabled) {
        room.music = null;
        io.to(roomCode).emit('voiceRoomMusicChanged', null);
      }
      emitVoiceRoomState(roomCode);
      return;
    }

    // The host widens or narrows the room while it is open, 2 to 8 seats.
    // Never below the number already inside, so shrinking the limit throws
    // nobody out; joins and the open-rooms list read the new cap at once.
    if (action === 'setMaxMembers') {
      if (!isHostSocket(socket, room) && member.isCoHost !== true) {
        return socket.emit('voiceRoomError', 'المالك أو المساعد فقط يستطيع تغيير عدد الأعضاء');
      }
      const cap = Math.floor(Number(data.maxMembers));
      if (!Number.isFinite(cap) || cap < 2 || cap > 8) return;
      if (cap < room.members.length) {
        return socket.emit('voiceRoomError', 'العدد الجديد أقل من الموجودين في الغرفة');
      }
      room.maxMembers = cap;
      emitVoiceRoomState(roomCode);
      return;
    }

    if (action === 'changeRoomType') {
      if (!isHostSocket(socket, room) && member.isCoHost !== true) {
        return socket.emit('voiceRoomError', 'المالك أو المساعد فقط يستطيع تغيير نوع الغرفة');
      }
      room.roomType = String(data.roomType || room.roomType);
      io.to(roomCode).emit('voiceRoomRoomTypeChanged', {
        roomType: room.roomType,
        gameType: room.gameType
      });
      emitVoiceRoomState(roomCode);
      return;
    }

    if (action === 'sendMessage') {
      const message = String(data.message || '').trim().slice(0, 300);
      if (message && containsBannedWord(message)) {
        return socket.emit('voiceRoomError', 'الرسالة فيها كلمة ممنوعة');
      }
      if (message) {
        io.to(roomCode).emit('voiceRoomMessage', {
          senderId: socket.id,
          senderUid: member.uid || '',
          senderName: member.name,
          message,
          timestamp: Date.now()
        });
      }
      return;
    }

    if (action === 'musicChanged') {
      const canPlayMusic = room.musicEnabled === true &&
        (isHostSocket(socket, room) || member.isCoHost === true);
      if (!canPlayMusic) {
        return socket.emit('voiceRoomError', 'الموسيقى مقفلة، المضيف لم يفعّلها بعد');
      }
      const wantedTrack = data.track && typeof data.track === 'object' ? data.track : null;
      const wantedId = wantedTrack ? String(wantedTrack.id || '') : '';
      const waiting = wantedId
        ? (room.musicQueue || []).find((item) => item.id === wantedId)
        : null;
      if (waiting && waiting.pending === true) {
        return socket.emit('voiceRoomError', 'الأغنية لسه مستنية موافقة المالك أو المساعد');
      }
      room.music = {
        senderId: socket.id,
        track: data.track || null,
        isPlaying: data.isPlaying === true,
        positionMs: Number(data.positionMs) || 0,
        sentAt: Date.now()
      };
      io.to(roomCode).emit('voiceRoomMusicChanged', room.music);
      emitVoiceRoomState(roomCode);
      return;
    }

    // ---- music: the library is shared, the queue belongs to the room.
    // Anyone inside may add a track once the host has opened music; the order
    // of the queue, the volume and taking a track away are the host's and the
    // co-host's alone.
    if (action === 'musicQueueAdd') {
      if (room.musicEnabled !== true) {
        return socket.emit('voiceRoomError', 'الموسيقى مقفلة، المضيف لم يفعّلها بعد');
      }
      const track = data.track && typeof data.track === 'object' ? data.track : null;
      const trackId = String((track && track.id) || '').trim();
      if (!track || !trackId) return;
      if (!room.musicQueue) room.musicQueue = [];
      if (room.musicQueue.length >= 100) {
        return socket.emit('voiceRoomError', 'قائمة الأغاني مليانة');
      }
      const isController = isHostSocket(socket, room) || member.isCoHost === true;
      const entry = {
        id: trackId,
        title: String(track.title || track.name || 'Music').slice(0, 120),
        name: String(track.name || track.title || 'Music').slice(0, 120),
        url: String(track.url || '').slice(0, 500),
        art: String(track.art || track.artRemote || '').slice(0, 500),
        addedBy: member.uid || socket.id,
        addedByName: member.name,
        addedBySocket: socket.id,
        fromDevice: track.fromDevice === true,
        // The host's and the co-host's own songs play straight away; everybody
        // else's wait for a check or a cross beside them in the live playlist.
        pending: !isController,
        queuedAt: Date.now()
      };
      room.musicQueue.push(entry);
      if (isController && entry.fromDevice) {
        const item = promoteToLibrary(entry.id, entry.addedBy, entry.addedByName);
        entry.inLibrary = !!item;
      }
      io.to(roomCode).emit('voiceRoomMusicQueue', {
        queue: room.musicQueue,
        by: { id: socket.id, name: member.name },
        added: entry
      });
      if (entry.pending) {
        io.to(roomCode).emit('voiceRoomMusicPending', {
          entry,
          by: { id: socket.id, name: member.name }
        });
      }
      emitVoiceRoomState(roomCode);
      return;
    }

    // The check beside a waiting song: it plays in its turn from now on.
    if (action === 'musicQueueApprove') {
      if (!isHostSocket(socket, room) && member.isCoHost !== true) {
        return socket.emit('voiceRoomError', 'الموافقة على الأغاني للمالك أو المساعد فقط');
      }
      const entryId = String(data.id || '');
      const entry = (room.musicQueue || []).find((item) => item.id === entryId);
      if (!entry) return;
      entry.pending = false;
      entry.approvedBy = member.name;
      entry.approvedAt = Date.now();
      io.to(roomCode).emit('voiceRoomMusicQueue', {
        queue: room.musicQueue,
        by: { id: socket.id, name: member.name },
        approved: entry
      });
      emitVoiceRoomState(roomCode);
      // The library check runs behind the scene, after the song is already
      // playing: nobody, neither the host nor the uploader, waits for it.
      const wanted = entry.title;
      setTimeout(() => {
        try {
          if (findLibraryMatch(wanted)) return;
          const offer = {
            entryId: entry.id,
            id: entry.id,
            title: entry.title,
            name: entry.name,
            url: entry.url,
            addedBy: entry.addedBy,
            addedByName: entry.addedByName
          };
          [room.host, room.coHost].filter(Boolean).forEach((target) => {
            io.to(target).emit('voiceRoomMusicLibraryOffer', offer);
          });
        } catch (_) { /* a failed search must never break the room */ }
      }, 0);
      return;
    }

    // The cross beside a waiting song: it goes, and its owner is told.
    if (action === 'musicQueueReject') {
      if (!isHostSocket(socket, room) && member.isCoHost !== true) {
        return socket.emit('voiceRoomError', 'رفض الأغاني للمالك أو المساعد فقط');
      }
      const entryId = String(data.id || '');
      const index = (room.musicQueue || []).findIndex((item) => item.id === entryId);
      if (index < 0) return;
      const [removed] = room.musicQueue.splice(index, 1);
      io.to(roomCode).emit('voiceRoomMusicQueue', {
        queue: room.musicQueue,
        by: { id: socket.id, name: member.name },
        removed
      });
      if (removed && removed.addedBySocket) {
        io.to(removed.addedBySocket).emit('voiceRoomMusicRejected', {
          id: removed.id,
          title: removed.title,
          by: member.name,
          message: 'الأغنية اترفضت من المالك أو المساعد'
        });
      }
      emitVoiceRoomState(roomCode);
      return;
    }

    // The answer to the background search: add the song to the shared library
    // for every room, or keep it in this room only.
    if (action === 'musicLibraryAdopt') {
      if (!isHostSocket(socket, room) && member.isCoHost !== true) {
        return socket.emit('voiceRoomError', 'إضافة المكتبة للمالك أو المساعد فقط');
      }
      const entryId = String(data.id || '');
      const entry = (room.musicQueue || []).find((item) => item.id === entryId) || null;
      if (data.adopt !== true) {
        if (entry) entry.inLibrary = false;
        return;
      }
      const item = promoteToLibrary(entryId,
        entry ? entry.addedBy : '',
        entry ? entry.addedByName : '');
      if (entry) entry.inLibrary = !!item;
      if (item) {
        io.emit('voiceRoomLibraryChanged', { added: musicItemView(item) });
        io.to(roomCode).emit('voiceRoomMusicQueue', { queue: room.musicQueue });
      }
      return;
    }

    if (action === 'musicQueueRemove') {
      if (!isHostSocket(socket, room) && member.isCoHost !== true) {
        return socket.emit('voiceRoomError', 'ترتيب الأغاني والشيل للمالك أو المساعد فقط');
      }
      const index = Math.floor(Number(data.index));
      if (!room.musicQueue || !Number.isFinite(index)) return;
      if (index < 0 || index >= room.musicQueue.length) return;
      const [removed] = room.musicQueue.splice(index, 1);
      io.to(roomCode).emit('voiceRoomMusicQueue', {
        queue: room.musicQueue,
        by: { id: socket.id, name: member.name },
        removed
      });
      emitVoiceRoomState(roomCode);
      return;
    }

    if (action === 'musicQueueMove') {
      if (!isHostSocket(socket, room) && member.isCoHost !== true) {
        return socket.emit('voiceRoomError', 'ترتيب الأغاني والشيل للمالك أو المساعد فقط');
      }
      const from = Math.floor(Number(data.from));
      const to = Math.floor(Number(data.to));
      if (!room.musicQueue || !Number.isFinite(from) || !Number.isFinite(to)) return;
      if (from < 0 || from >= room.musicQueue.length) return;
      const target = Math.min(Math.max(to, 0), room.musicQueue.length - 1);
      const [moved] = room.musicQueue.splice(from, 1);
      room.musicQueue.splice(target, 0, moved);
      io.to(roomCode).emit('voiceRoomMusicQueue', {
        queue: room.musicQueue,
        by: { id: socket.id, name: member.name }
      });
      emitVoiceRoomState(roomCode);
      return;
    }

    if (action === 'musicVolume') {
      if (!isHostSocket(socket, room) && member.isCoHost !== true) {
        return socket.emit('voiceRoomError', 'الصوت للمالك أو المساعد فقط');
      }
      const volume = Number(data.volume);
      if (!Number.isFinite(volume)) return;
      room.musicVolume = Math.min(1, Math.max(0, volume));
      io.to(roomCode).emit('voiceRoomMusicVolume', {
        volume: room.musicVolume,
        by: { id: socket.id, name: member.name }
      });
      emitVoiceRoomState(roomCode);
      return;
    }

    // Taking a track out of the shared library, for every room at once.
    if (action === 'musicLibraryRemove') {
      if (!isHostSocket(socket, room) && member.isCoHost !== true) {
        return socket.emit('voiceRoomError', 'شيل الأغاني من المكتبة للمالك أو المساعد فقط');
      }
      const trackId = String(data.id || '').trim();
      if (!trackId) return;
      if (!removeMusicItem(trackId)) return;
      Object.keys(voiceRooms).forEach((code) => {
        const other = voiceRooms[code];
        if (!other || !Array.isArray(other.musicQueue)) return;
        const kept = other.musicQueue.filter((entry) => entry.id !== trackId);
        if (kept.length !== other.musicQueue.length) {
          other.musicQueue = kept;
          io.to(code).emit('voiceRoomMusicQueue', { queue: kept, removedId: trackId });
          emitVoiceRoomState(code);
        }
        if (other.music && other.music.track && other.music.track.id === trackId) {
          other.music = null;
          io.to(code).emit('voiceRoomMusicChanged', null);
        }
      });
      io.emit('voiceRoomLibraryChanged', { removedId: trackId });
      return;
    }

    if (action === 'prepareGame') {
      if (!isHostSocket(socket, room) && member.isCoHost !== true) return;
      const preparedGame = String(data.gameType || room.gameType || 'Quiz Game');
      room.gameType = preparedGame;
      // Ghamza host options (killerCount, roundMinutes) travel with the
      // prepare step, so launchGame finds them on the room even when the
      // launch itself carries no options.
      if (data.gameOptions && typeof data.gameOptions === 'object') {
        room.gameOptions = data.gameOptions;
      }
      room.preparedGame = {
        gameType: preparedGame,
        maxPlayers: Number(data.maxPlayers) || room.maxMembers
      };
      io.to(roomCode).emit('voiceRoomGamePreparing', {
        roomCode,
        gameType: preparedGame,
        maxPlayers: room.preparedGame.maxPlayers
      });
      return;
    }

    if (action === 'launchGame') {
      if (!isHostSocket(socket, room) && member.isCoHost !== true) {
        return socket.emit('voiceRoomError', 'المالك أو المساعد فقط يستطيع بدء اللعبة');
      }
      room.gameType = String(data.gameType || room.gameType || 'Quiz Game');
      // A launch may carry the host's options itself (the lobby sends them
      // with Start); they win over whatever prepareGame stored.
      if (data.gameOptions && typeof data.gameOptions === 'object') {
        room.gameOptions = data.gameOptions;
      }
      if (room.gameType === 'Quiz Game') {
        rooms[roomCode] = {
          host: room.host,
          // KIVOO_SECFIX S6: the game room inherits the voice room's host.
          hostUid: room.hostUid || '',
          gameType: room.gameType,
          maxPlayers: room.maxMembers,
          allowChat: true,
          allowMic: true,
          isPublic: room.isPublic,
          status: 'playing',
          currentQuestionIndex: 0,
          answersCount: 0,
          questions: [...sampleQuestions],
          players: room.members.map(member => ({
            id: member.id,
            uid: member.uid,
            playerId: member.playerId,
            name: member.name,
            isHost: member.isHost,
            isReady: true,
            score: 0,
            hasAnswered: false
          }))
        };
      }
      if (room.gameType === 'Chess' && !chessOnline.start(roomCode, room.members)) {
        return socket.emit('error', startRefused(room, 'needTwo', 2, 2));
      }
      if ((room.gameType === 'Jackaroo' || room.gameType === 'Tarneeb') && !partyGames.start(room.gameType, roomCode, room.members)) {
        return socket.emit('error', startRefused(room, 'needFour', 4, 4));
      }
      if (room.gameType === 'Backgammon' && !partyGames.start(room.gameType, roomCode, room.members)) {
        return socket.emit('error', startRefused(room, 'needTwo', 2, 2));
      }
      if (room.gameType === '8 Ball Pool' && !partyGames.start(room.gameType, roomCode, room.members, { venueId: room.venueId || '', callPocketAllShots: !!(room.gameOptions && room.gameOptions.callPocketAllShots) })) {
        return socket.emit('error', startRefused(room, 'needTwo', 2, 2));
      }
      if ((room.gameType === 'Ludo' || room.gameType === 'Racing' || room.gameType === 'Domino') && !partyGames.start(room.gameType, roomCode, room.members)) {
        return socket.emit('error', startRefused(room, 'needPlayers', 2, 4));
      }
      // KIVOO_UNO_SERVER (S3): the server deals the UNO hands here, before
      // voiceRoomGameStarted tells the clients to open the game. A refused
      // start leaves no engine room behind.
      if (room.gameType === 'UNO') {
        const started = unoOnline.start(roomCode, room.members);
        if (!started.ok) return socket.emit('error', startRefused(room, 'needPlayers', 2, 8));
      }
      // KIVOO_GHAMZA_SERVER: the server deals the Ghamza roles here, before
      // voiceRoomGameStarted tells the clients to open the game. The host's
      // options (killerCount, roundMinutes) come from room.gameOptions,
      // stored by prepareGame / launchGame. A refused start leaves no
      // engine room behind.
      if (room.gameType === 'Ghamza') {
        const started = ghamzaOnline.start(roomCode, room.members, room.gameOptions || {});
        if (!started.ok) return socket.emit('error', startRefused(room, 'needPlayers', 4, 16));
      }
      if (room.gameType === 'Tile Match') {
        tileMatchOnline.start(roomCode, room.members);
      }
      io.to(roomCode).emit('voiceRoomGameStarted', {
        roomCode,
        gameType: room.gameType
      });
      if (room.gameType === 'Quiz Game') {
        setTimeout(() => startQuestionTimer(roomCode), 1000);
      }
      return;
    }

    if (action === 'requestMusicUpload') {
      if (isHostSocket(socket, room)) return;
      io.to(room.host).emit('voiceRoomMusicRequest', {
        requesterId: socket.id,
        requesterName: member.name
      });
      return;
    }

    if (action === 'musicRequestDecision') {
      if (!isHostSocket(socket, room) && member.isCoHost !== true) return;
      const requesterId = String(data.requesterId || '');
      if (requesterId) {
        io.to(requesterId).emit('voiceRoomMusicDecision', {
          approved: data.approved === true,
          requesterId,
          message: data.approved === true
            ? 'تمت الموافقة على إضافة الموسيقى'
            : 'رفض المضيف إضافة الموسيقى'
        });
      }
      return;
    }

    if (['voiceOffer', 'voiceAnswer', 'voiceIceCandidate'].includes(action)) {
      const targetId = String(data.targetId || '');
      // Relay only to a member of this room: otherwise any socket could push
      // signalling at players it shares no room with.
      const target = room.members.find(item => item.id === targetId);
      if (target) {
        io.to(target.id).emit(action, {
          senderId: socket.id,
          payload: data.payload
        });
      }
      return;
    }
  });

  socket.on('leaveVoiceRoom', (data = {}) => {
    removeVoiceMember(socket, String(data.roomCode || '').trim());
  });

  // 1. إنشاء غرفة
  socket.on('createRoom', async (data = {}) => {
    // KIVOO_SECFIX sweep (speed): cap room creation per socket.
    if (!createRoomAllowed(socket)) {
      return socket.emit('error', 'too many rooms, try again shortly');
    }
    // KIVOO_SECFIX S6: a guest (no verified token) cannot create a room or
    // act as host. The token is re-checked here, not only at handshake.
    if (isGuest(socket) || !(await reverifySocket(socket))) {
      return socket.emit('error', 'سجل دخول أولاً لإنشاء غرفة');
    }
    const roomCode = generateUniqueRoomCode();
    const playerName = data.playerName || 'Player 1';

    rooms[roomCode] = {
      host: socket.id,
      hostUid: uidOf(socket),
      gameType: data.gameType || 'Default Game',
      // Pool venue + variant options (forward-compatible: the client
      // does not send them yet; partyGames.start reads them for the
      // 8 Ball Pool game record — see pool-call-pocket patch).
      venueId: data.venueId || '',
      gameOptions: data.gameOptions || {},
      // KIVOO_SECFIX S6: clamp maxPlayers to the allowed values — the
      // client used to choose it freely. Ghamza tables hold up to 16
      // (its own min is 4); every other game keeps the 2..8 clamp.
      maxPlayers: (data.gameType === 'Ghamza'
        ? Math.min(Math.max(Number(data.maxPlayers) || 4, 4), 16)
        : Math.min(Math.max(Number(data.maxPlayers) || 4, 2), 8)),
      allowChat: data.allowChat ?? true,
      allowMic: data.allowMic ?? false,
      isPublic: data.isPublic ?? true,
      // KIVOO_SECFIX S9: optional game-room password, sent by the client
      // (empty = open room); enforced in joinRoom below.
      password: String(data.password || '').slice(0, 64),
      status: 'lobby',
      currentQuestionIndex: 0,
      answersCount: 0,
      questions: [],
      players: [
        { 
          id: socket.id, 
          playerId: socket.playerId,
          uid: uidOf(socket),
          name: playerName, 
          isHost: true, 
          isReady: true, 
          score: 0, 
          hasAnswered: false 
        }
      ]
    };

    socket.join(roomCode);

    socket.emit('roomCreated', {
      roomCode: roomCode,
      roomConfig: rooms[roomCode],
      players: rooms[roomCode].players
    });

    console.log(`🎉 Room ${roomCode} Created (${data.gameType}) by ${playerName} (ID: ${socket.playerId})`);
  });

  // 2. الانضمام لغرفة
  socket.on('joinRoom', (data = {}) => {
    const { roomCode, playerName } = data;
    const room = rooms[roomCode];

    // KIVOO_SECFIX sweep (speed): same wrong-code cap as voice rooms
    // — the game-room password was guessable at line rate.
    const joinIp = joinIpOf(socket);
    if (joinFailBlocked(joinIp)) {
      return socket.emit('error', 'too many wrong codes, try again later');
    }
    if (!room) {
      recordJoinFail(joinIp);
      return socket.emit('error', 'الغرفة غير موجودة!');
    }

    // KIVOO_SECFIX S9: locked game rooms need the password — same message
    // as voice rooms, so the client can prompt for it.
    if (room.password && room.password !== String(data.password || '')) {
      recordJoinFail(joinIp);
      return socket.emit('error', 'كلمة مرور الغرفة غير صحيحة');
    }

    if (room.players.length >= room.maxPlayers) {
      return socket.emit('error', 'الغرفة مكتملة العدد!');
    }

    const newPlayer = {
      id: socket.id,
      playerId: socket.playerId,
      uid: uidOf(socket),
      name: playerName || 'Guest',
      isHost: false,
      isReady: false,
      score: 0,
      hasAnswered: false
    };

    room.players.push(newPlayer);
    socket.join(roomCode);

    io.to(roomCode).emit('updatePlayers', room.players);
    socket.emit('roomJoined', {
      roomCode,
      roomConfig: room,
      players: room.players
    });
  });

  // 3. تغيير حالة Ready
  socket.on('toggleReady', (data = {}) => {
    const { roomCode } = data;
    const room = rooms[roomCode];
    if (room) {
      const player = room.players.find(p => p.id === socket.id);
      if (player && !player.isHost) {
        player.isReady = !player.isReady;
        io.to(roomCode).emit('updatePlayers', room.players);
      }
    }
  });

  // 4. خروج اللاعب
  socket.on('leaveRoom', (data = {}) => {
    const { roomCode } = data;
    chessOnline.leave(roomCode, socket);
    partyGames.leave(roomCode, socket);
    unoOnline.leaveRoom(socket, roomCode);
    ghamzaOnline.leaveRoom(socket, roomCode);
    const room = rooms[roomCode];
    if (room) {
      socket.leave(roomCode);
      room.players = room.players.filter(p => p.id !== socket.id);

      if (room.players.length === 0) {
        if (room.timer) clearTimeout(room.timer);
        delete rooms[roomCode];
      } else {
        if (room.host === socket.id) {
          room.host = room.players[0].id;
          // KIVOO_SECFIX S6: host authority follows the UID, not the
          // socket: the new host's uid becomes hostUid.
          room.hostUid = room.players[0].uid || '';
          room.players[0].isHost = true;
          room.players[0].isReady = true;
        }
        io.to(roomCode).emit('updatePlayers', room.players);
      }
    }
  });

  // 5. بدء اللعبة
  socket.on('startGame', async (data = {}) => {
    const { roomCode } = data;
    const room = rooms[roomCode];

    if (!room) return;

    // KIVOO_SECFIX S6: only the verified host (by UID) may start the game.
    // The token is re-checked first: a revoked/expired token fails here
    // even before the host check.
    if (!(await reverifySocket(socket))) {
      return socket.emit('error', 'انتهت صلاحية الجلسة، أعد الاتصال');
    }
    if (!isHostSocket(socket, room)) {
      return socket.emit('error', 'الهوست فقط هو من يستطيع بدء اللعبة!');
    }

    const allReady = room.players.every(p => p.isHost || p.isReady);
    if (!allReady) {
      return socket.emit('error', 'يجب أن يكون جميع اللاعبين جاهزين (Ready) لبدء اللعبة!');
    }

    if (room.gameType === 'Chess') {
      if (!chessOnline.start(roomCode, room.players)) return socket.emit('error', startRefused(room, 'needTwo', 2, 2));
      room.status = 'playing';
      return io.to(roomCode).emit('gameStarted', { roomCode, gameType: room.gameType });
    }

    if (room.gameType === 'Jackaroo' || room.gameType === 'Tarneeb') {
      if (!partyGames.start(room.gameType, roomCode, room.players)) return socket.emit('error', startRefused(room, 'needFour', 4, 4));
      room.status = 'playing';
      return io.to(roomCode).emit('gameStarted', { roomCode, gameType: room.gameType });
    }

    if (room.gameType === 'Backgammon') {
      if (!partyGames.start(room.gameType, roomCode, room.players)) return socket.emit('error', startRefused(room, 'needTwo', 2, 2));
      room.status = 'playing';
      return io.to(roomCode).emit('gameStarted', { roomCode, gameType: room.gameType });
    }

    if (room.gameType === '8 Ball Pool') {
      if (!partyGames.start(room.gameType, roomCode, room.players, { venueId: room.venueId || '', callPocketAllShots: !!(room.gameOptions && room.gameOptions.callPocketAllShots) })) return socket.emit('error', startRefused(room, 'needTwo', 2, 2));
      room.status = 'playing';
      return io.to(roomCode).emit('gameStarted', { roomCode, gameType: room.gameType });
    }

    if (room.gameType === 'Ludo' || room.gameType === 'Racing' || room.gameType === 'Domino') {
      if (!partyGames.start(room.gameType, roomCode, room.players)) return socket.emit('error', startRefused(room, 'needPlayers', 2, 4));
      room.status = 'playing';
      return io.to(roomCode).emit('gameStarted', { roomCode, gameType: room.gameType });
    }

    if (room.gameType === 'Tile Match') {
      room.status = 'playing';
      tileMatchOnline.start(roomCode, room.players);
      return io.to(roomCode).emit('gameStarted', { roomCode, gameType: room.gameType });
    }

    // KIVOO_UNO_SERVER (S3): the server deals the UNO hands here, before
    // gameStarted tells the clients to open the game. Without this branch
    // UNO used to fall through to the quiz path below.
    if (room.gameType === 'UNO') {
      const started = unoOnline.start(roomCode, room.players);
      if (!started.ok) return socket.emit('error', startRefused(room, 'needPlayers', 2, 8));
      room.status = 'playing';
      return io.to(roomCode).emit('gameStarted', { roomCode, gameType: room.gameType });
    }

    // KIVOO_GHAMZA_SERVER: same shape as the UNO branch above. The host's
    // options arrive with the startGame data (the lobby sends them with
    // Start) or were stored on the room at creation; the start data wins.
    if (room.gameType === 'Ghamza') {
      const started = ghamzaOnline.start(
        roomCode,
        room.players,
        (data.gameOptions && typeof data.gameOptions === 'object')
          ? data.gameOptions
          : (room.gameOptions || {}),
      );
      if (!started.ok) return socket.emit('error', startRefused(room, 'needPlayers', 4, 16));
      room.status = 'playing';
      return io.to(roomCode).emit('gameStarted', { roomCode, gameType: room.gameType });
    }

    room.status = 'playing';
    room.currentQuestionIndex = 0;
    room.questions = [...sampleQuestions];
    room.players.forEach(p => {
      p.score = 0;
      p.hasAnswered = false;
    });

    io.to(roomCode).emit('gameStarted', {
      roomCode: roomCode,
      gameType: room.gameType
    });

    console.log(`🚀 Game Started in Room: ${roomCode}`);

    // 4.5s: the client shows a 3s countdown before the quiz screen mounts, so a
    // 2s delay dropped the first question (players saw "Waiting for the first
    // question" until the 30s timer pushed question 2).
    setTimeout(() => {
      startQuestionTimer(roomCode);
    }, 4500);
  });

  // 6. استقبال إجابات اللاعبين وحساب النتائج فوراً
  socket.on('submitAnswer', (data = {}) => {
    const { roomCode, answerIndex } = data;
    const room = rooms[roomCode];

    if (!room || room.status !== 'playing') return;

    const player = room.players.find(p => p.id === socket.id);
    const currentQ = room.questions[room.currentQuestionIndex];

    if (player && !player.hasAnswered && currentQ) {
      player.hasAnswered = true;
      room.answersCount++;

      if (answerIndex === currentQ.correctIndex) {
        player.score = (player.score || 0) + 10;
      }

      if (room.answersCount >= room.players.length) {
        revealAnswerAndNext(roomCode);
      }
    }
  });

  socket.on('disconnect', () => {
    clearInterval(socket.reverifyTimer);
    chessOnline.disconnect(socket);
    partyGames.disconnect(socket);
    unoOnline.disconnect(socket);
    ghamzaOnline.disconnect(socket);
    if (socket.playerId) usedPlayerIds.delete(socket.playerId);
    removeVoiceMember(socket, socket.voiceRoomCode);
    for (const code in rooms) {
      const room = rooms[code];
      const playerIndex = room.players.findIndex(p => p.id === socket.id);

      if (playerIndex !== -1) {
        room.players.splice(playerIndex, 1);

        if (room.players.length === 0) {
          if (room.timer) clearTimeout(room.timer);
          delete rooms[code];
        } else {
          if (room.host === socket.id) {
            room.host = room.players[0].id;
            // KIVOO_SECFIX S6: host authority follows the UID (see the
            // leave-room transfer above).
            room.hostUid = room.players[0].uid || '';
            room.players[0].isHost = true;
            room.players[0].isReady = true;
          }
          io.to(code).emit('updatePlayers', room.players);
        }
      }
    }
  });
});

function removeVoiceMember(socket, roomCode) {
  const room = voiceRooms[roomCode];
  if (!room) return;

  room.members = room.members.filter(member => member.id !== socket.id);
  if (room.coHost === socket.id) room.coHost = null;
  if (room.seats) {
    room.seats = room.seats.map((s) => (s === socket.id ? null : s));
  }
  socket.leave(roomCode);
  socket.voiceRoomCode = null;

  if (room.members.length === 0) {
    // A reload drops the socket before the new one joins: keep the room for a
    // minute so the player can come back to it.
    if (room.rejoinTimer) clearTimeout(room.rejoinTimer);
    room.rejoinTimer = setTimeout(() => {
      const still = voiceRooms[roomCode];
      if (still && still.members.length === 0) {
        delete voiceRooms[roomCode];
        // The quiz room is keyed by the same code and would keep a timer and
        // its players alive after the voice room is gone.
        const quiz = rooms[roomCode];
        if (quiz) {
          if (quiz.timer) clearTimeout(quiz.timer);
          delete rooms[roomCode];
        }
      }
    }, 60000);
    return;
  }

  if (room.host === socket.id) {
    // The co-host takes over; with no co-host the earliest joiner is next.
    // Fixed order, so every client agrees on the new host.
    const coHostMember = room.coHost
      ? room.members.find((item) => item.id === room.coHost)
      : null;
    const nextHost = coHostMember || room.members[0];
    room.host = nextHost.id;
    // KIVOO_SECFIX S6: host authority follows the UID (see createVoiceRoom).
    room.hostUid = nextHost.uid || '';
    room.coHost = null;
    room.members.forEach(member => {
      member.isHost = member.id === nextHost.id;
      member.isCoHost = false;
    });
    if (room.seats) {
      room.seats = room.seats.map((s) => (s === nextHost.id ? null : s));
    }
  }
  io.to(roomCode).emit('voiceRoomMemberLeft', socket.id);
  emitVoiceRoomState(roomCode);
}

// ✅ التعديل المهم جداً لبيئة Railway: إضافة '0.0.0.0'
const PORT = process.env.PORT || 3000;
server.listen(PORT, '0.0.0.0', () => {
  console.log(`🚀 Server running on port ${PORT}`);
  startUnoRoomSweep();
});

// حذف الحسابات اللي عدّت الـ14 يوم — بيشتغل بس لو FIREBASE_SERVICE_ACCOUNT موجود.
if (process.env.DISABLE_ACCOUNT_PURGE === undefined) startAccountPurge(getAdmin);

// للاختبارات: بتفتح السيرفر على بورت عشوائي وتقرا العنوان من هنا.
module.exports = { app, server, io };
