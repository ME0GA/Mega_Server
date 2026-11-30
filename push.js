const { getAdmin } = require('./identity');

// إشعارات الخلفية (FCM) - كلها على الخطة المجانية:
//   * مفتاح الخدمة بيتقرأ من متغير البيئة FIREBASE_SERVICE_ACCOUNT (JSON كامل).
//     لو المتغير مش موجود، الإشعارات بتتقفل والباقي بيكمل عادي.
//   * التطبيق بيسجل توكن الجهاز في users/{uid}.fcm_tokens، والسيرفر بيقرأه
//     ويبعت على كل الأجهزة المسجلة للاعب.
//   * السيرفر بيتأكد من هوية اللي بيطلب الإرسال بتوكن Firebase بتاعه، وبعدين
//     يتأكد إن العلاقة بين الاتنين موجودة فعلاً (شات مشترك / طلب صداقة / دعوة)
//     ويكتب هو نص الإشعار. العميل مش بيبعت عنوان ولا نص.

// تصريح الإشعارات: العميل بيقول نوع الإشعار بس، والسيرفر هو اللي بيتأكد إن
// العلاقة موجودة فعلاً (عضوية شات، طلب صداقة معلّق، دعوة غرفة معلّقة) وهو اللي
// بيكتب العنوان والنص. قبل كده أي مستخدم مسجل كان يبعت أي عنوان ونص لأي uid،
// يعني انتحال سهل: "فلان بعتلك..." بأي كلام.

const ALLOWED_KINDS = ['message', 'friend_request', 'room_invite'];
const ALLOWED_LANGS = ['ar', 'en'];

function clean(value, max) {
  return String(value === undefined || value === null ? '' : value).trim().slice(0, max);
}

// النصوص ثابتة على السيرفر؛ العميل بيختار اللغة بس.
function pushText(kind, lang, params = {}) {
  const name = clean(params.name, 30) || 'Kivoo';
  const room = clean(params.roomName, 40);
  const arabic = lang === 'ar';
  if (kind === 'message') {
    return { title: name, body: arabic ? 'أرسل لك رسالة جديدة' : 'sent you a message' };
  }
  if (kind === 'friend_request') {
    return {
      title: 'Kivoo',
      body: arabic ? `${name} أرسل لك طلب صداقة` : `${name} sent you a friend request`
    };
  }
  if (arabic) {
    return { title: 'Kivoo', body: room ? `${name} دعاك إلى غرفة ${room}` : `${name} دعاك إلى غرفة` };
  }
  return { title: 'Kivoo', body: room ? `${name} invited you to ${room}` : `${name} invited you to a room` };
}

// store: { chatMembers(chatId), userName(uid), hasPendingFriendRequest(from,to),
//          findPendingInvite(from,to,roomCode) }
async function authorizePush({ callerUid, body, store }) {
  const caller = clean(callerUid, 128);
  const payload = body || {};
  const kind = clean(payload.kind || 'message', 24).toLowerCase();
  const lang = ALLOWED_LANGS.includes(clean(payload.lang, 2).toLowerCase())
    ? clean(payload.lang, 2).toLowerCase()
    : 'ar';
  const toUid = clean(payload.toUid, 128);

  if (!caller) return { ok: false, status: 401, error: 'missing caller' };
  if (!toUid || toUid === caller) return { ok: false, status: 400, error: 'bad target' };
  if (!ALLOWED_KINDS.includes(kind)) return { ok: false, status: 403, error: 'kind not allowed' };

  if (kind === 'message') {
    const chatId = clean(payload.chatId, 120);
    if (!chatId) return { ok: false, status: 400, error: 'chatId required' };
    const members = await store.chatMembers(chatId);
    if (!Array.isArray(members) || !members.includes(caller) || !members.includes(toUid)) {
      return { ok: false, status: 403, error: 'not a chat member' };
    }
    const name = await store.userName(caller);
    return {
      ok: true,
      kind,
      toUid,
      chatId,
      roomCode: '',
      ...pushText(kind, lang, { name })
    };
  }

  if (kind === 'friend_request') {
    const pending = await store.hasPendingFriendRequest(caller, toUid);
    if (!pending) return { ok: false, status: 403, error: 'no pending friend request' };
    const name = await store.userName(caller);
    return {
      ok: true,
      kind,
      toUid,
      chatId: '',
      roomCode: '',
      ...pushText(kind, lang, { name })
    };
  }

  const roomCode = clean(payload.roomCode, 12);
  if (!roomCode) return { ok: false, status: 400, error: 'roomCode required' };
  const invite = await store.findPendingInvite(caller, toUid, roomCode);
  if (!invite) return { ok: false, status: 403, error: 'no pending invite' };
  const name = await store.userName(caller);
  return {
    ok: true,
    kind,
    toUid,
    chatId: '',
    roomCode,
    ...pushText(kind, lang, { name, roomName: invite.room_name })
  };
}

// حد بسيط لكل مُرسل: طبقة تانية فوق التصريح، مش هي التصريح نفسه.
const RATE_WINDOW_MS = 60 * 60 * 1000;
const RATE_MAX_TOTAL = 30;
const RATE_MAX_FRIEND_REQUEST = 5;
const rateHits = new Map();

function rateAllowed(uid, kind) {
  const now = Date.now();
  const key = String(uid);
  const hits = (rateHits.get(key) || []).filter((hit) => now - hit.at < RATE_WINDOW_MS);
  const friendHits = hits.filter((hit) => hit.kind === 'friend_request');
  if (hits.length >= RATE_MAX_TOTAL) return false;
  if (kind === 'friend_request' && friendHits.length >= RATE_MAX_FRIEND_REQUEST) return false;
  hits.push({ at: now, kind });
  rateHits.set(key, hits);
  return true;
}

function firestoreStore(adminApp) {
  const db = adminApp.firestore();
  return {
    async chatMembers(chatId) {
      const snap = await db.collection('chats').doc(chatId).get();
      const data = snap.exists ? snap.data() : null;
      const members = data && data.members;
      return Array.isArray(members) ? members.map((item) => String(item)) : [];
    },
    async userName(uid) {
      try {
        const snap = await db.collection('users').doc(uid).get();
        const data = snap.exists ? snap.data() : null;
        return String((data && (data.username || data.name)) || '').slice(0, 30);
      } catch (error) {
        return '';
      }
    },
    async hasPendingFriendRequest(fromUid, toUid) {
      const snap = await db
        .collection('users')
        .doc(toUid)
        .collection('friend_requests')
        .doc(fromUid)
        .get();
      return snap.exists;
    },
    async findPendingInvite(fromUid, toUid, roomCode) {
      const snap = await db
        .collection('game_invites')
        .where('from_uid', '==', fromUid)
        .where('to_uid', '==', toUid)
        .where('status', '==', 'pending')
        .limit(10)
        .get();
      const found = snap.docs
        .map((doc) => doc.data())
        .find((item) => String((item && item.room_code) || '') === roomCode);
      return found || null;
    }
  };
}

function attachPush(app) {
  const adminApp = getAdmin();
  if (!adminApp) {
    console.log('ℹ️ Push notifications are off: set FIREBASE_SERVICE_ACCOUNT to turn them on.');
  } else {
    console.log('🔔 Push notifications are on.');
  }
  const store = adminApp ? firestoreStore(adminApp) : null;

  app.post('/api/push', async (req, res) => {
    if (!adminApp) return res.status(503).json({ error: 'push not configured' });
    const header = String(req.headers.authorization || '');
    const idToken = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (!idToken) return res.status(401).json({ error: 'missing token' });

    let caller;
    try {
      caller = await adminApp.auth().verifyIdToken(idToken);
    } catch (error) {
      return res.status(401).json({ error: 'bad token' });
    }

    let decision;
    try {
      decision = await authorizePush({ callerUid: caller.uid, body: req.body || {}, store });
    } catch (error) {
      return res.status(500).json({ error: 'lookup failed' });
    }
    if (!decision.ok) {
      return res.status(decision.status || 403).json({ error: decision.error || 'not allowed' });
    }
    if (!rateAllowed(caller.uid, decision.kind)) {
      return res.status(429).json({ error: 'too many notifications, try later' });
    }

    const toUid = decision.toUid;
    let tokens = [];
    try {
      const snapshot = await adminApp.firestore().collection('users').doc(toUid).get();
      const data = snapshot.exists ? snapshot.data() : null;
      const stored = data && Array.isArray(data.fcm_tokens) ? data.fcm_tokens : [];
      tokens = stored.map((item) => String(item)).filter((item) => item.length > 20).slice(0, 20);
    } catch (error) {
      return res.status(500).json({ error: 'lookup failed' });
    }
    if (!tokens.length) return res.json({ sent: 0, reason: 'no devices' });

    try {
      const response = await adminApp.messaging().sendEachForMulticast({
        tokens,
        notification: { title: decision.title, body: decision.body },
        data: {
          kind: decision.kind,
          chatId: decision.chatId || '',
          roomCode: decision.roomCode || '',
          fromUid: String(caller.uid)
        },
        android: { priority: 'high', notification: { channelId: 'kivoo_default' } },
        webpush: { fcmOptions: { link: 'https://kivoo-kivoo.web.app' } }
      });

      // توكنات ميتة تتشال من البروفايل، عشان مكتبش على أجهزة قديمة.
      const dead = [];
      response.responses.forEach((item, index) => {
        if (item.success) return;
        const code = item.error && item.error.code;
        if (
          code === 'messaging/registration-token-not-registered' ||
          code === 'messaging/invalid-argument'
        ) {
          dead.push(tokens[index]);
        }
      });
      if (dead.length) {
        await adminApp
          .firestore()
          .collection('users')
          .doc(toUid)
          .set({ fcm_tokens: adminApp.firestore.FieldValue.arrayRemove(...dead) }, { merge: true })
          .catch(() => {});
      }
      return res.json({ sent: response.successCount, failed: response.failureCount });
    } catch (error) {
      return res.status(500).json({ error: 'send failed' });
    }
  });
}

module.exports = { attachPush, rateAllowed, authorizePush, pushText };
const admin = require('firebase-admin');

// إشعارات الخلفية (FCM) - كلها على الخطة المجانية:
//   * مفتاح الخدمة بيتقرأ من متغير البيئة FIREBASE_SERVICE_ACCOUNT (JSON كامل).
//     لو المتغير مش موجود، الإشعارات بتتقفل والباقي بيكمل عادي.
//   * التطبيق بيسجل توكن الجهاز في users/{uid}.fcm_tokens، والسيرفر بيقرأه
//     ويبعت على كل الأجهزة المسجلة للاعب.
//   * السيرفر بيتأكد من هوية اللي بيطلب الإرسال بتوكن Firebase بتاعه، فمحدش
//     يقدر يبعت إشعارات لغيره من غير تسجيل دخول.
function initAdmin() {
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
    return admin;
  } catch (error) {
    console.warn('⚠️ Push disabled (bad FIREBASE_SERVICE_ACCOUNT):', error.message);
    return null;
  }
}

function attachPush(app, io) {
  const adminApp = initAdmin();
  if (!adminApp) {
    console.log('ℹ️ Push notifications are off: set FIREBASE_SERVICE_ACCOUNT to turn them on.');
  } else {
    console.log('🔔 Push notifications are on.');
  }

  app.post('/api/push', async (req, res) => {
    if (!adminApp) return res.status(503).json({ error: 'push not configured' });
    const header = String(req.headers.authorization || '');
    const idToken = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (!idToken) return res.status(401).json({ error: 'missing token' });

    let caller;
    try {
      caller = await adminApp.auth().verifyIdToken(idToken);
    } catch (error) {
      return res.status(401).json({ error: 'bad token' });
    }

    const body = req.body || {};
    const toUid = String(body.toUid || '').trim();
    if (!toUid || toUid === caller.uid) return res.status(400).json({ error: 'bad target' });

    const title = String(body.title || 'Kivoo').slice(0, 80);
    const text = String(body.body || '').slice(0, 200);
    const kind = String(body.kind || 'message').slice(0, 24);
    const chatId = String(body.chatId || '').slice(0, 120);
    const roomCode = String(body.roomCode || '').slice(0, 12);

    let tokens = [];
    try {
      const snapshot = await adminApp.firestore().collection('users').doc(toUid).get();
      const data = snapshot.exists ? snapshot.data() : null;
      const stored = data && Array.isArray(data.fcm_tokens) ? data.fcm_tokens : [];
      tokens = stored.map((item) => String(item)).filter((item) => item.length > 20).slice(0, 20);
    } catch (error) {
      return res.status(500).json({ error: 'lookup failed' });
    }
    if (!tokens.length) return res.json({ sent: 0, reason: 'no devices' });

    try {
      const response = await adminApp.messaging().sendEachForMulticast({
        tokens,
        notification: { title, body: text },
        data: { kind, chatId, roomCode, fromUid: caller.uid },
        android: { priority: 'high', notification: { channelId: 'kivoo_default' } },
        webpush: { fcmOptions: { link: 'https://kivoo-kivoo.web.app' } }
      });

      // توكنات ميتة تتشال من البروفايل، عشان مكتبش على أجهزة قديمة.
      const dead = [];
      response.responses.forEach((item, index) => {
        if (item.success) return;
        const code = item.error && item.error.code;
        if (
          code === 'messaging/registration-token-not-registered' ||
          code === 'messaging/invalid-argument'
        ) {
          dead.push(tokens[index]);
        }
      });
      if (dead.length) {
        await adminApp
          .firestore()
          .collection('users')
          .doc(toUid)
          .set({ fcm_tokens: adminApp.firestore.FieldValue.arrayRemove(...dead) }, { merge: true })
          .catch(() => {});
      }
      return res.json({ sent: response.successCount, failed: response.failureCount });
    } catch (error) {
      return res.status(500).json({ error: 'send failed' });
    }
  });
}

module.exports = { attachPush };
