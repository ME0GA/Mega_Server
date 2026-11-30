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
  const query = handshake.query || {};
  const raw = auth.token || query.token || '';
  return String(raw).trim().slice(0, 4096);
}

async function defaultVerify(token) {
  const adminApp = getAdmin();
  if (!adminApp) return '';
  const decoded = await adminApp.auth().verifyIdToken(token);
  return decoded && decoded.uid ? String(decoded.uid) : '';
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

module.exports = { getAdmin, attachIdentity, uidOf, isGuest, guestIdFor, tokenFrom };
