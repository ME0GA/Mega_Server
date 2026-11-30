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
