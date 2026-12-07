// Run: node test/pool_turn.test.js  (needs socket.io-client: npm i --no-save socket.io-client)
// Pins the queue-path turn rule: the shooter keeps the table after a
// legal pot of their own ball (`continues` on the shot), and the server
// drops a shot from the player whose turn it is not. Before this, the
// server flipped turnUid after EVERY shot, so an online venue match
// alternated turns even when you potted.
const http = require('http');
const assert = require('assert');
const { Server } = require('socket.io');
const ioClient = require('socket.io-client').io;
const createPoolOnline = require('../poolOnline');

const httpServer = http.createServer();
const io = new Server(httpServer);
const pool = createPoolOnline(io, {
  uidOf: (socket) => String((socket.handshake.auth && socket.handshake.auth.uid) || ''),
  isGuest: (socket) => !(socket.handshake.auth && socket.handshake.auth.uid),
});
io.on('connection', (socket) => pool.attach(socket));

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const once = (c, ev) => new Promise((r) => c.once(ev, r));

function client(port, uid) {
  const c = ioClient(`http://localhost:${port}`, {
    transports: ['websocket'],
    forceNew: true,
    auth: { uid },
  });
  c.got = {};
  c.onAny((ev, data) => {
    (c.got[ev] = c.got[ev] || []).push(data);
  });
  return c;
}

// A packet the server's shape check accepts: finite angle/power/spin,
// <=16 balls with integer ids and numeric positions, events as strings.
function shot(matchId, over = {}) {
  const base = {
    matchId,
    angle: 0.5,
    power: 0.6,
    spin: 0,
    // Ball 1 is down in this packet: the server requires an actual pot
    // before it will honour `continues`.
    ballPositions: [
      { id: 0, x: 20, y: 25 },
      { id: 1, x: 75, y: 25, potted: true },
      { id: 2, x: 78, y: 22 },
    ],
    events: ['first-contact:1', 'potted:1', 'rail'],
  };
  return Object.assign(base, over);
}

// A shot that potted nothing — used to prove `continues` cannot be
// claimed on a miss.
function miss(matchId) {
  return shot(matchId, {
    ballPositions: [
      { id: 0, x: 20, y: 25 },
      { id: 1, x: 75, y: 25 },
    ],
    events: ['first-contact:1', 'rail'],
    continues: true,
  });
}

(async () => {
  await new Promise((r) => httpServer.listen(0, r));
  const port = httpServer.address().port;
  const A = client(port, 'uid-A');
  const B = client(port, 'uid-B');
  await Promise.all([once(A, 'connect'), once(B, 'connect')]);

  // Same venue + fee => matched. A queued first, so A breaks (seat 0).
  A.emit('pool:joinQueue', { name: 'A', entryFee: 100, venueId: 'london' });
  await wait(50);
  B.emit('pool:joinQueue', { name: 'B', entryFee: 100, venueId: 'london' });
  const [mA, mB] = await Promise.all([once(A, 'pool:matched'), once(B, 'pool:matched')]);
  const matchId = mA.matchId;
  assert.strictEqual(mA.matchId, mB.matchId, 'same match');
  // Seat 0 (players[0]) breaks; the server seats the second joiner
  // first, so resolve who that is instead of assuming.
  const first = mA.yourSeat === 0 ? A : B;
  const second = first === A ? B : A;
  assert.notStrictEqual(first, second, 'two distinct seats');

  // The capability flag the client gates on.
  assert.strictEqual(mA.continuesOnPot, true, 'server advertises continuesOnPot');
  assert.strictEqual(mB.continuesOnPot, true, 'both sides get the flag');

  // 1. A pots their own ball: the turn must STAY with A.
  first.emit('pool:shot', shot(matchId, { continues: true }));
  await wait(80);
  assert.strictEqual((second.got['pool:shot'] || []).length, 1, 'opponent got the shot');
  assert.strictEqual(second.got['pool:shot'][0].continues, true, 'relay carries the ruling');

  // 2. B tries to shoot out of turn: dropped, A sees nothing.
  second.emit('pool:shot', shot(matchId, { continues: false }));
  await wait(80);
  assert.strictEqual((first.got['pool:shot'] || []).length, 0, 'out-of-turn shot dropped');

  // 3. A shoots again (a miss): the turn passes to B.
  first.emit('pool:shot', shot(matchId, { continues: false }));
  await wait(80);
  assert.strictEqual((second.got['pool:shot'] || []).length, 2, 'shooter kept the table for shot 2');
  assert.strictEqual(second.got['pool:shot'][1].continues, false, 'no pot, turn passes');

  // 4. Now B may shoot, A receives it.
  second.emit('pool:shot', shot(matchId, { continues: false }));
  await wait(80);
  assert.strictEqual((first.got['pool:shot'] || []).length, 1, 'other player now has the turn');

  // 5. A foul can never keep the turn, whatever the client claims.
  //    (The turn is with `first` again after step 4.)
  first.emit('pool:shot', shot(matchId, { continues: true, foul: 'scratch' }));
  await wait(80);
  assert.strictEqual(second.got['pool:shot'].length, 3, 'foul shot relayed');
  assert.strictEqual(second.got['pool:shot'][2].continues, false, 'foul clears continues');

  // 5b. A claim of `continues` on a shot that potted nothing is
  //     ignored: the turn still passes.
  //     (The turn is with `second` after step 5.)
  second.emit('pool:shot', miss(matchId));
  await wait(80);
  assert.strictEqual(first.got['pool:shot'].length, 2, 'miss relayed');
  assert.strictEqual(first.got['pool:shot'][1].continues, false, 'no pot = no extra shot');

  // 6. An old client that sends no `continues` keeps the old behaviour
  //    (turn passes), so a mixed-version pair cannot stall.
  //    (The turn is with `first` again after step 5b.)
  first.emit('pool:shot', shot(matchId));
  await wait(80);
  assert.strictEqual(second.got['pool:shot'].length, 4, 'no-flag shot relayed');
  assert.strictEqual(second.got['pool:shot'][3].continues, false, 'absent flag = pass the turn');

  console.log('  ok  pot keeps the turn, miss and foul hand it over, out-of-turn dropped');
  console.log('7 turn tests passed');

  A.close();
  B.close();
  httpServer.close();
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
