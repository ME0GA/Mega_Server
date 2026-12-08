// Run: node test/pool_club_members.test.js
// Pins the club member roster: the paged clubMembers action returns only the
// fields the member row draws (name, level, trophies, role, online), the role
// map always has exactly one leader, and the level is whatever the client
// reported.
const assert = require('assert');
const createPoolOnline = require('../poolOnline');

const io = { on() {}, to() { return { emit() {} }; } };
const pool = createPoolOnline(io, {
  uidOf: (socket) => String((socket.identity && socket.identity.uid) || ''),
  isGuest: (socket) => !(socket.identity && socket.identity.uid),
});

function socket(uid, name) {
  const handlers = {};
  const sent = [];
  return {
    id: 'sock-' + uid,
    identity: { kind: 'user', uid, name },
    on: (ev, fn) => { handlers[ev] = fn; },
    emit: (ev, data) => { sent.push({ ev, data }); },
    handlers,
    sent,
  };
}

function request(sock, data) {
  sock.sent.length = 0;
  sock.handlers['pool:request']({ requestId: 'r1', ...data });
  const res = sock.sent.filter((m) => m.ev === 'pool:response').pop();
  assert.ok(res, 'the server replied');
  return res.data;
}

let n = 0;
function ok(name, fn) {
  fn();
  n++;
  console.log('  ok  ' + name);
}

console.log('pool club members');

const leader = socket('u-leader', 'MEGA');
const second = socket('u-second', 'Salma');
const third = socket('u-third', 'Ammar');
pool.attach(leader);
pool.attach(second);
pool.attach(third);

const created = request(leader, { kind: 'clubCreate', name: 'Cairo Sharks' });
const clubId = (created.data ? created.data.club : created.club).id;
// clubCreate takes its club name from the same `name` field the server also
// reads as the player's name, so the creator's name is put back afterwards.
request(leader, { kind: 'profile', name: 'MEGA', level: 12 });

ok('the creator is the only leader', () => {
  const data = request(leader, { kind: 'clubMembers', clubId }).data;
  assert.strictEqual(data.members.length, 1);
  assert.strictEqual(data.members[0].role, 'leader');
  assert.strictEqual(data.members[0].name, 'MEGA');
});

ok('a joiner is a member, never a second leader', () => {
  request(second, { kind: 'clubJoin', clubId });
  const data = request(leader, { kind: 'clubMembers', clubId }).data;
  const roles = data.members.map((m) => m.role).sort();
  assert.deepStrictEqual(roles, ['leader', 'member']);
});

ok('the row fields are exactly name, level, trophies, role, online', () => {
  const data = request(leader, { kind: 'clubMembers', clubId }).data;
  assert.deepStrictEqual(
    Object.keys(data.members[0]).sort(),
    ['level', 'name', 'online', 'role', 'trophies', 'uid'],
  );
});

ok('the level is the one the client reported', () => {
  request(second, { kind: 'profile', level: 28 });
  const data = request(leader, { kind: 'clubMembers', clubId }).data;
  const salma = data.members.find((m) => m.uid === 'u-second');
  assert.strictEqual(salma.level, 28);
});

ok('paging walks the roster and reports what is left', () => {
  request(third, { kind: 'clubJoin', clubId });
  const first = request(leader, { kind: 'clubMembers', clubId, page: 0, pageSize: 2 }).data;
  assert.strictEqual(first.members.length, 2);
  assert.strictEqual(first.total, 3);
  assert.strictEqual(first.hasMore, true);
  const secondPage = request(leader, { kind: 'clubMembers', clubId, page: 1, pageSize: 2 }).data;
  assert.strictEqual(secondPage.members.length, 1);
  assert.strictEqual(secondPage.hasMore, false);
});

ok('when the leader leaves, the longest-standing member takes the badge', () => {
  request(leader, { kind: 'clubLeave' });
  const data = request(second, { kind: 'clubMembers', clubId }).data;
  const leaders = data.members.filter((m) => m.role === 'leader');
  assert.strictEqual(leaders.length, 1, 'exactly one leader');
  assert.strictEqual(leaders[0].uid, 'u-second', 'the member who joined first');
});

ok('an unknown club is refused, not invented', () => {
  const res = request(second, { kind: 'clubMembers', clubId: 'club_nope' });
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.error, 'club-not-found');
});

console.log(`\n${n} club member tests passed`);
