// Run: node test/push_edge_cases.test.js
//
// Edge cases for push.js, using only its real exports:
//   authorizePush, pushText, rateAllowed
// No network, no Firebase, no socket.io, no Express app.
// attachPush is NOT called here, and clean() is NOT exported,
// so sanitising is tested only through pushText / authorizePush.
// Style follows test/security_hardening.test.js: plain node assert,
// prints "ok - <name>" per check, exits non-zero on failure.

const assert = require('assert');
const { authorizePush, pushText, rateAllowed } = require('../push');

let checks = 0;
function ok(condition, label) {
  assert(condition, label);
  checks += 1;
  console.log(`ok - ${label}`);
}

const store = (overrides = {}) =>
  Object.assign(
    {
      chatMembers: async () => [],
      userName: async () => 'Sara',
      hasPendingFriendRequest: async () => false,
      findPendingInvite: async () => null,
    },
    overrides
  );

let uidSeq = 0;
function freshUid(tag) {
  uidSeq += 1;
  return `uid-${tag}-${Date.now()}-${uidSeq}`;
}

async function sanitisingChecks() {
  // Control characters: clean() replaces CONTROL_CHARS with a space,
  // collapses whitespace, trims, then slices.
  ok(
    pushText('message', 'en', { name: 'Youssef\x00\x01\x07Free' }).title === 'Youssef Free',
    'control chars stripped from name'
  );
  ok(
    !/[\u0000-\u001f\u007f-\u009f]/.test(pushText('message', 'en', { name: 'A\x7fB\x85C\x9fD' }).title),
    'DEL and C1 controls stripped from title'
  );

  // Newlines / tabs
  ok(
    pushText('message', 'en', { name: 'A\nB\r\nC\tD' }).title === 'A B C D',
    'newlines and tabs collapsed to single spaces'
  );
  ok(
    pushText('room_invite', 'en', { name: 'Omar', roomName: 'Room\nFake system alert' }).body ===
      'Omar invited you to Room Fake system alert',
    'newline stripped from room name'
  );
  ok(
    !/[\n\r]/.test(pushText('room_invite', 'en', { name: 'Omar', roomName: 'Room\r\nFake' }).body),
    'no newline in room invite body'
  );

}

async function rateChecks() {
  // Counter is per sender-to-recipient pair.
  const victimShared = freshUid('victim-shared');
  const senderA = freshUid('sender-a');
  const senderB = freshUid('sender-b');
  let aCount = 0;
  for (let i = 0; i < 12; i++) if (rateAllowed(senderA, 'message', victimShared)) aCount += 1;
  ok(aCount === 10, 'per-pair: first sender capped at 10 to one recipient');
  let bCount = 0;
  for (let i = 0; i < 12; i++) if (rateAllowed(senderB, 'message', victimShared)) bCount += 1;
  ok(bCount === 10, 'per-pair: a different sender to the same recipient is independent');
  const senderC = freshUid('sender-c');
  const victimC = freshUid('victim-c2');
  let mCount = 0;
  for (let i = 0; i < 10; i++) if (rateAllowed(senderC, 'message', victimC)) mCount += 1;
  ok(mCount === 10, 'per-pair: 10 messages to one recipient allowed');
  ok(rateAllowed(senderC, 'friend_request', victimC) === false, 'per-pair: cap applies across kinds, not per kind');

  // Limit applies per kind: friend_request has its own 5 cap, other kinds do not.
  const senderD = freshUid('kind');
  const victimD = freshUid('victim-d');
  let fCount = 0;
  for (let i = 0; i < 7; i++) if (rateAllowed(senderD, 'friend_request', victimD)) fCount += 1;
  ok(fCount === 5, 'per-kind: friend_request capped at 5 per hour');
  ok(rateAllowed(senderD, 'message', victimD) === true, 'per-kind: message still allowed after friend_request cap');
  const senderE = freshUid('kind-msg');
  const victimE = freshUid('victim-e');
  let msgCount = 0;
  for (let i = 0; i < 7; i++) if (rateAllowed(senderE, 'message', victimE)) msgCount += 1;
  ok(msgCount === 7, 'per-kind: message is not capped at 5');
  const senderF = freshUid('kind-invite');
  const victimF = freshUid('victim-f');
  let invCount = 0;
  for (let i = 0; i < 7; i++) if (rateAllowed(senderF, 'room_invite', victimF)) invCount += 1;
  ok(invCount === 7, 'per-kind: room_invite is not capped at 5');

  // Total cap is shared across kinds: 30 per hour per sender.
  const senderG = freshUid('total');
  const tA = freshUid('total-a');
  const tB = freshUid('total-b');
  const tC = freshUid('total-c');
  const tD = freshUid('total-d');
  let total = 0;
  for (let i = 0; i < 10; i++) if (rateAllowed(senderG, 'message', tA)) total += 1;
  for (let i = 0; i < 10; i++) if (rateAllowed(senderG, 'message', tB)) total += 1;
  for (let i = 0; i < 10; i++) if (rateAllowed(senderG, 'room_invite', tC)) total += 1;
  ok(total === 30, 'total cap is 30 across kinds');
  ok(rateAllowed(senderG, 'message', tD) === false, 'total cap blocks a new recipient after 30');

  // No target: per-target check is skipped.
  const senderH = freshUid('no-target');
  let noTarget = 0;
  for (let i = 0; i < 12; i++) if (rateAllowed(senderH, 'message')) noTarget += 1;
  ok(noTarget === 12, 'no target: per-target check skipped when target is missing');
  ok(rateAllowed(senderH, 'message', '') === true, 'empty target is treated as no target');

  // Self-target is enforced by authorizePush, not by rateAllowed.
  const me = freshUid('me');
  let r = await authorizePush({
    callerUid: me,
    body: { kind: 'message', toUid: me, chatId: 'c1' },
    store: store({ chatMembers: async () => [me] }),
  });
  ok(r.ok === false && r.status === 400, 'self target rejected by authorizePush');
  r = await authorizePush({
    callerUid: me,
    body: { kind: 'message', toUid: ' ' + me + '\n', chatId: 'c1' },
    store: store({ chatMembers: async () => [me] }),
  });
  ok(r.ok === false && r.status === 400, 'self target rejected after cleaning');
}

async function authChecks() {
  const me = freshUid('auth-me');
  const other = freshUid('auth-other');
  const chatStore = store({ chatMembers: async () => [me, other] });

  // Guest (empty uid) is refused, before kind is checked.
  let r = await authorizePush({ callerUid: '', body: { kind: 'message', toUid: other, chatId: 'c1' }, store: store() });
  ok(r.ok === false && r.status === 401, 'guest empty uid refused');
  r = await authorizePush({ callerUid: '   \n', body: { kind: 'message', toUid: other, chatId: 'c1' }, store: store() });
  ok(r.ok === false && r.status === 401, 'guest whitespace-only uid refused');
  r = await authorizePush({ callerUid: null, body: { kind: 'message', toUid: other, chatId: 'c1' }, store: store() });
  ok(r.ok === false && r.status === 401, 'guest null uid refused');
  r = await authorizePush({ callerUid: undefined, body: { kind: 'message', toUid: other, chatId: 'c1' }, store: store() });
  ok(r.ok === false && r.status === 401, 'guest undefined uid refused');
  r = await authorizePush({ callerUid: '', body: { kind: 'promo', toUid: other }, store: store() });
  ok(r.ok === false && r.status === 401, 'guest refused before kind check');

  // Unknown kind is refused.
  r = await authorizePush({ callerUid: me, body: { kind: 'promo', toUid: other }, store: store() });
  ok(r.ok === false && r.status === 403, 'unknown kind promo refused');
  r = await authorizePush({ callerUid: me, body: { kind: 'system', toUid: other }, store: store() });
  ok(r.ok === false && r.status === 403, 'unknown kind system refused');
  r = await authorizePush({ callerUid: me, body: { kind: 'MESSAGE!', toUid: other, chatId: 'c1' }, store: chatStore });
  ok(r.ok === false && r.status === 403, 'unknown kind with punctuation refused');
  r = await authorizePush({ callerUid: me, body: { kind: ' promo\n', toUid: other }, store: store() });
  ok(r.ok === false && r.status === 403, 'unknown kind with whitespace and newline refused');

  // Kind is lowercased, and empty / missing kind defaults to message.
  r = await authorizePush({ callerUid: me, body: { kind: 'MESSAGE', toUid: other, chatId: 'c1' }, store: chatStore });
  ok(r.ok === true, 'kind is lowercased, MESSAGE is allowed as message');
  r = await authorizePush({ callerUid: me, body: { kind: '', toUid: other, chatId: 'c1' }, store: chatStore });
  ok(r.ok === true && r.kind === 'message', 'empty kind defaults to message, not unknown');
  r = await authorizePush({ callerUid: me, body: { toUid: other, chatId: 'c1' }, store: chatStore });
  ok(r.ok === true && r.kind === 'message', 'missing kind defaults to message');
}

(async () => {
  await sanitisingChecks();
  await rateChecks();
  await authChecks();
  console.log(`✅ push edge cases: ${checks} checks passed`);
  process.exit(0);
})().catch((error) => {
  console.error('❌ push edge cases failed:', error.message);
  process.exit(1);
});

