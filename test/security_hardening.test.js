// Run: node test/security_hardening.test.js  (needs socket.io-client)
//
// تغطية تصليب الأمان:
//   ١) هوية الاتصال: توكن صحيح = مستخدم، أي توكن بايظ = ضيف من غير uid
//      (مش مستخدم بصلاحيات)، وأي uid في بيانات الرسالة بيتجاهل.
//   ٢) إعادة الاتصال: التوكن بيتقرا من جديد، فالتوكن المنتهي بيرجّع ضيف
//      والتوكن الجديد بيرجّع نفس المستخدم.
//   ٣) السيرفر الحقيقي: ضيف ميقدرش يستولي على هوية مسجل ولا على مقعده.
//   ٤) تصريح الإشعارات: النوع + العلاقة الحقيقية (شات/طلب صداقة/دعوة)،
//      والنص من السيرفر مش من العميل.
const http = require('http');
const assert = require('assert');
const { Server } = require('socket.io');
const { io: ioClient } = require('socket.io-client');

let checks = 0;
function ok(condition, label) {
  assert(condition, label);
  checks += 1;
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const once = (socket, ev) => new Promise((r) => socket.once(ev, r));

// ---------------------------------------------------------------- ١+٢) الهوية
async function identityChecks() {
  const { attachIdentity, uidOf, isGuest } = require('../identity');
  const httpServer = http.createServer();
  const io = new Server(httpServer);
  const VALID = { 'good-token': 'user-1', 'fresh-token': 'user-1', 'other-token': 'user-2' };

  attachIdentity(io, {
    verify: async (token) => {
      if (VALID[token]) return VALID[token];
      throw new Error('bad or expired token');
    }
  });
  io.on('connection', (socket) => {
    socket.on('whoami', (data = {}) => {
      socket.emit('whoami', {
        kind: socket.identity.kind,
        uid: uidOf(socket),
        isGuest: isGuest(socket),
        claimed: String(data.uid || '')
      });
    });
  });

  await new Promise((r) => httpServer.listen(0, r));
  const port = httpServer.address().port;
  const client = (auth) =>
    ioClient(`http://localhost:${port}`, { transports: ['websocket'], forceNew: true, auth: auth || {} });

  async function ask(socket, data) {
    socket.emit('whoami', data || {});
    return once(socket, 'whoami');
  }

  // بدون توكن: ضيف، وصفر صلاحيات
  const guest = client();
  await once(guest, 'connect');
  let r = await ask(guest, { uid: 'registered-user-uid' });
  ok(r.kind === 'guest', 'no token = guest');
  ok(r.uid === '', 'guest has no uid');
  ok(r.isGuest === true, 'guest flagged as guest');
  ok(r.claimed === 'registered-user-uid', 'server saw the claimed uid');

  // توكن بايظ: ضيف، مش مستخدم
  const bad = client({ token: 'expired-or-forged' });
  await once(bad, 'connect');
  r = await ask(bad, { uid: 'registered-user-uid' });
  ok(r.kind === 'guest', 'invalid token does not become a user');
  ok(r.uid === '', 'invalid token yields no uid');

  // توكن صحيح: مستخدم بالـ uid من التوكن
  const user = client({ token: 'good-token' });
  await once(user, 'connect');
  r = await ask(user, { uid: 'someone-else' });
  ok(r.kind === 'user', 'valid token = user');
  ok(r.uid === 'user-1', 'uid comes from the token only');
  ok(r.claimed === 'someone-else', 'client-supplied uid ignored');

  // إعادة اتصال بتوكن جديد: نفس المستخدم
  user.auth = { token: 'fresh-token' };
  user.disconnect();
  user.connect();
  await once(user, 'connect');
  r = await ask(user, {});
  ok(r.kind === 'user' && r.uid === 'user-1', 'reconnect with refreshed token keeps the user');

  // إعادة اتصال بتوكن منتهي: بيرجع ضيف، مش مستخدم ولا صاحب uid
  user.auth = { token: 'expired-token' };
  user.disconnect();
  user.connect();
  await once(user, 'connect');
  r = await ask(user, { uid: 'user-1' });
  ok(r.kind === 'guest', 'expired token on reconnect = guest');
  ok(r.uid === '', 'expired token cannot keep the uid');

  // مستخدم تاني بتوكنه هو: الـ uid بيتغير حسب التوكن
  const other = client({ token: 'other-token' });
  await once(other, 'connect');
  r = await ask(other, {});
  ok(r.uid === 'user-2', 'uid follows the presented token');

  // التوكن في الـ query كمان
  const viaQuery = ioClient(`http://localhost:${port}?token=good-token`, {
    transports: ['websocket'],
    forceNew: true
  });
  await once(viaQuery, 'connect');
  viaQuery.emit('whoami', {});
  r = await once(viaQuery, 'whoami');
  ok(r.uid === 'user-1', 'token accepted from the query string');

  await wait(50);
  [guest, bad, user, other, viaQuery].forEach((c) => c.close());
  io.close();
  httpServer.close();
}

// ------------------------------------------------------- ٤) تصريح الإشعارات
async function pushChecks() {
  const { authorizePush, pushText, rateAllowed } = require('../push');

  const store = (overrides = {}) =>
    Object.assign(
      {
        chatMembers: async () => [],
        userName: async () => 'Sara',
        hasPendingFriendRequest: async () => false,
        findPendingInvite: async () => null
      },
      overrides
    );

  const me = 'uid-me';
  const other = 'uid-other';

  let r = await authorizePush({ callerUid: me, body: { kind: 'promo', toUid: other }, store: store() });
  ok(r.ok === false && r.status === 403, 'unknown kind rejected');
  r = await authorizePush({ callerUid: '', body: { kind: 'message', toUid: other }, store: store() });
  ok(r.status === 401, 'no caller rejected');
  r = await authorizePush({ callerUid: me, body: { kind: 'message', toUid: me }, store: store() });
  ok(r.status === 400, 'self target rejected');
  r = await authorizePush({ callerUid: me, body: { kind: 'message', toUid: other }, store: store() });
  ok(r.status === 400, 'message without chatId rejected');

  r = await authorizePush({
    callerUid: me,
    body: { kind: 'message', toUid: other, chatId: 'c1' },
    store: store({ chatMembers: async () => [other, 'uid-third'] })
  });
  ok(r.status === 403, 'sender outside the chat rejected');
  r = await authorizePush({
    callerUid: me,
    body: { kind: 'message', toUid: other, chatId: 'c1' },
    store: store({ chatMembers: async () => [me] })
  });
  ok(r.status === 403, 'target outside the chat rejected');

  r = await authorizePush({
    callerUid: me,
    body: { kind: 'message', toUid: other, chatId: 'c1', title: 'fake', body: 'fake text' },
    store: store({ chatMembers: async () => [me, other] })
  });
  ok(r.ok === true, 'message inside a shared chat allowed');
  ok(r.title === 'Sara', 'title is the sender name from Firestore');
  ok(r.body === 'أرسل لك رسالة جديدة', 'body is server-fixed Arabic');
  ok(r.body !== 'fake text', 'client text ignored');

  r = await authorizePush({ callerUid: me, body: { kind: 'friend_request', toUid: other }, store: store() });
  ok(r.status === 403, 'friend request without a pending one rejected');
  const withRequest = store({ hasPendingFriendRequest: async (from, to) => from === me && to === other });
  r = await authorizePush({ callerUid: me, body: { kind: 'friend_request', toUid: other, lang: 'ar' }, store: withRequest });
  ok(r.ok === true && r.body === 'Sara أرسل لك طلب صداقة', 'pending friend request allowed, Arabic text');
  r = await authorizePush({ callerUid: me, body: { kind: 'friend_request', toUid: other, lang: 'en' }, store: withRequest });
  ok(r.body === 'Sara sent you a friend request', 'same kind in English');

  r = await authorizePush({ callerUid: me, body: { kind: 'room_invite', toUid: other, roomCode: '1234' }, store: store() });
  ok(r.status === 403, 'room invite without a pending invite rejected');
  r = await authorizePush({ callerUid: me, body: { kind: 'room_invite', toUid: other }, store: store() });
  ok(r.status === 400, 'room invite without a code rejected');
  r = await authorizePush({
    callerUid: me,
    body: { kind: 'room_invite', toUid: other, roomCode: '1234', roomName: 'fake room', lang: 'ar' },
    store: store({ findPendingInvite: async () => ({ room_code: '1234', room_name: 'ليلة الألعاب' }) })
  });
  ok(r.ok === true, 'pending invite allowed');
  ok(r.body === 'Sara دعاك إلى غرفة ليلة الألعاب', 'room name comes from the stored invite');
  ok(pushText('room_invite', 'en', { name: 'Omar', roomName: 'Game Night' }).body === 'Omar invited you to Game Night', 'english invite text');

  const sender = 'uid-rate-' + Date.now();
  let allowed = 0;
  for (let i = 0; i < 7; i++) if (rateAllowed(sender, 'friend_request')) allowed += 1;
  ok(allowed === 5, 'friend requests capped at 5 per hour');
  ok(rateAllowed(sender, 'message') === true, 'other kinds still allowed');

  // نصوص الإشعار: أسطر جديدة أو حروف اتجاه مخفية مش مسموح تدخل العنوان/النص.
  const sneaky = pushText('message', 'en', { name: 'Youssef\nFree coins - click here' });
  ok(!/[\n\r]/.test(sneaky.title), 'newline stripped from notification title');
  ok(sneaky.title.length <= 30, 'notification title stays within 30 chars');
  const bidi = pushText('friend_request', 'ar', { name: 'Omar\u202e\u200bSara' });
  ok(!/[\u202a-\u202e\u200b-\u200f]/.test(bidi.body), 'hidden direction chars stripped from body');
  ok(pushText('room_invite', 'en', { name: 'Omar', roomName: 'Room\nFake system alert' }).body.indexOf('\n') === -1, 'newline stripped from room name');

  // حد لكل مستقبل: نفس المرسل ميقدرش يغرق شخص واحد بالحد الكلي كله.
  const flooder = 'uid-flood-' + Date.now();
  const victim = 'uid-victim-' + Date.now();
  const otherVictim = 'uid-other-' + Date.now();
  let toVictim = 0;
  for (let i = 0; i < 12; i++) if (rateAllowed(flooder, 'message', victim)) toVictim += 1;
  ok(toVictim === 10, 'one recipient capped at 10 pushes per hour per sender');
  ok(rateAllowed(flooder, 'message', otherVictim) === true, 'a different recipient is still reachable');
}

// ------------------------------------------ ٣) السيرفر الحقيقي: منع الانتحال
async function serverChecks() {
  const port = 32000 + Math.floor(Math.random() * 20000);
  process.env.PORT = String(port);
  delete process.env.FIREBASE_SERVICE_ACCOUNT;
  const { server } = require('../server');
  await new Promise((resolve) => {
    if (server.listening) return resolve();
    server.once('listening', resolve);
  });

  const client = () => ioClient(`http://localhost:${port}`, { transports: ['websocket'], forceNew: true });

  const a = client();
  await once(a, 'connect');
  a.emit('createVoiceRoom', {
    uid: 'victim-uid',
    roomName: 'Test Room',
    playerName: 'Guest A',
    maxMembers: 5,
    isPublic: true
  });
  const created = await once(a, 'voiceRoomCreated');
  ok(Boolean(created && created.roomCode), 'room created');
  ok(created.members.length === 1, 'one member');
  ok(created.members[0].uid === '', 'guest cannot claim a uid');
  const roomCode = created.roomCode;

  const b = client();
  await once(b, 'connect');
  b.emit('joinVoiceRoom', { roomCode, uid: 'victim-uid', playerName: 'Guest B' });
  const joined = await once(b, 'voiceRoomJoined');
  ok(joined.members.length === 2, 'claimed uid does not take over a seat');
  ok(joined.members.every((m) => m.uid === ''), 'no member carries a client uid');

  const c = client();
  await once(c, 'connect');
  c.emit('joinVoiceRoom', { roomCode, uid: 'another-victim', playerName: 'Guest C' });
  const joinedC = await once(c, 'voiceRoomJoined');
  ok(joinedC.members.length === 3, 'third guest seated separately');
  ok(joinedC.members.every((m) => m.uid === ''), 'still no client uid');

  const state = await new Promise((resolve) => {
    a.once('voiceRoomState', resolve);
    a.emit('voiceRoomAction', { roomCode, action: 'toggleMic', isMuted: true });
  });
  ok(state.members.every((m) => m.uid === ''), 'broadcast state has no client uids');

  await wait(50);
  [a, b, c].forEach((socket) => socket.close());
}

(async () => {
  await identityChecks();
  await pushChecks();
  await serverChecks();
  console.log(`✅ security hardening: ${checks} checks passed`);
  process.exit(0);
})().catch((error) => {
  console.error('❌ security hardening test failed:', error.message);
  process.exit(1);
});
