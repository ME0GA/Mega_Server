const admin = require('firebase-admin');

// Firebase Admin مشترك بين الإشعارات والتحقق من هوية السوكت.
// مفتاح الخدمة بيتقرأ من FIREBASE_SERVICE_ACCOUNT (JSON كامل)؛ لو مش موجود
// بيرجع null وباقي السيرفر بيكمل عادي (الإشعارات بتتقفل والاتصالات تبقى ضيوف).
let tried = false;
let app = null;

function getAdmin() {
  if (tried) return app;
  tried = true;
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (!raw || !raw.trim()) return null;
  try {
    const credentials = JSON.parse(raw);
    if (credentials.private_key) {
      credentials.private_key = String(credentials.private_key).replace(/\\n/g, '\n');
    }
    if (!admin.apps.length) {
      admin.initializeApp({ credential: admin.credential.cert(credentials) });
    }
    app = admin;
  } catch (error) {
    console.warn('⚠️ Firebase admin disabled (bad FIREBASE_SERVICE_ACCOUNT):', error.message);
    app = null;
  }
  return app;
}

// هوية الاتصال بتتحسم مرة واحدة وقت الاتصال، مش من بيانات كل رسالة.
// قبل كده السيرفر كان بياخد uid من data اللي بيبعتها العميل، فأي حد يقدر
// يبعت uid بتاع مستخدم تاني وياخد مكانه (امتلاك غرفة، شات، إشعار).
// دلوقتي: توكن Firebase صحيح → user، وأي حاجة تانية → ضيف بمعرّف من السيرفر.
// المعالجات كلها بتقرا socket.identity / uidOf(socket) بس.

function guestIdFor(socket) {
  return 'guest:' + String((socket && socket.id) || '');
}

function uidOf(socket) {
  const identity = socket && socket.identity;
  return identity && identity.kind === 'user' ? String(identity.uid || '') : '';
}

function isGuest(socket) {
  return uidOf(socket) === '';
}

function tokenFrom(socket) {
  const handshake = (socket && socket.handshake) || {};
  const auth = handshake.auth || {};
  // KIVOO_SECFIX S6: tokens come from handshake.auth only. A token in the
  // query string (?token=...) lands in URLs, logs and referrers — never
  // accept it here.
  const raw = auth.token || '';
  return String(raw).trim().slice(0, 4096);
}

async function defaultVerify(token) {
  const adminApp = getAdmin();
  if (!adminApp) return '';
  // KIVOO_SECFIX S6: checkRevoked rejects tokens revoked (or whose user was
  // disabled/deleted) after the token was issued — plain verifyIdToken
  // accepts them until they expire.
  const decoded = await adminApp.auth().verifyIdToken(token, true);
  return decoded && decoded.uid ? String(decoded.uid) : '';
}

// KIVOO_SECFIX S6: identity was decided once at handshake and never
// re-checked, so a token revoked or expired mid-connection kept its powers.
// reverifySocket re-runs verification (with the revocation check) against
// the stored handshake token. Cheap on repeat calls: a verification younger
// than REVERIFY_MAX_AGE_MS is reused, so host-gated handlers can call this
// on every privileged action without a Firebase round trip each time.
// Returns true only while the token is still valid for the same uid. On
// failure the socket is demoted to guest immediately.
const REVERIFY_MAX_AGE_MS = 5 * 60 * 1000;

async function reverifySocket(socket) {
  if (!socket || !socket.identity || socket.identity.kind !== 'user') {
    return false;
  }
  const now = Date.now();
  if (socket._verifiedAt && now - socket._verifiedAt < REVERIFY_MAX_AGE_MS) {
    return true;
  }
  const token = tokenFrom(socket);
  if (!token) {
    socket.identity = { kind: 'guest', id: guestIdFor(socket), uid: '' };
    return false;
  }
  try {
    const uid = await defaultVerify(token);
    if (uid && uid === socket.identity.uid) {
      socket._verifiedAt = now;
      return true;
    }
  } catch (error) {
    // Revoked, expired or malformed: fall through to demotion below.
  }
  socket.identity = { kind: 'guest', id: guestIdFor(socket), uid: '' };
  socket._verifiedAt = 0;
  return false;
}

// KIVOO_SECFIX S6: accept a refreshed Firebase ID token mid-connection, so
// the stored handshake token never goes stale while the socket stays open.
// The client sends its fresh token with a 'refreshToken' event whenever
// Firebase rotates it. A bad token is ignored: the previous identity stays
// until the periodic re-check demotes it.
async function refreshIdentity(socket, token) {
  if (!socket) return false;
  const raw = String(token || '').trim().slice(0, 4096);
  if (!raw) return false;
  try {
    const uid = await defaultVerify(raw);
    if (uid) {
      socket.identity = { kind: 'user', id: 'user:' + uid, uid };
      socket._verifiedAt = Date.now();
      return true;
    }
  } catch (error) {}
  return false;
}

function attachIdentity(io, options = {}) {
  const verify = typeof options.verify === 'function' ? options.verify : defaultVerify;
  io.use(async (socket, next) => {
    socket.identity = { kind: 'guest', id: guestIdFor(socket), uid: '' };
    const token = tokenFrom(socket);
    if (!token) return next();
    try {
      const uid = await verify(token);
      if (uid) {
        socket.identity = { kind: 'user', id: 'user:' + uid, uid: String(uid) };
      }
    } catch (error) {
      // توكن بايظ أو منتهي: بيفضل ضيف، مش بنقطع الاتصال.
    }
    return next();
  });
}

module.exports = { getAdmin, attachIdentity, uidOf, isGuest, guestIdFor, tokenFrom, reverifySocket, refreshIdentity };
