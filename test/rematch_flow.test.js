// Rematch regression for Tile Match. Boots the real server.js on a random
// local port (never touches production) and checks both room paths:
//   voice room  -> createVoiceRoom / joinVoiceRoom / launchGame
//   game room   -> createRoom / joinRoom / toggleReady / startGame
// After a finished race, a non-host asks for a rematch. Expected:
//   * both players get tileMatchLobby with status 'lobby', host unchanged
//   * nobody auto-starts (no tileMatchStart / tileMatchGo during a quiet window)
//   * the host can start again, and both players get tileMatchStart
//   * an outsider cannot reset the room ('not in lobby')
//   * when a player disconnects the others get a 'left' notice
// Before the fix the reset answered tileMatchError 'no lobby'.
// Run: node test/rematch_flow.test.js   (needs socket.io-client: npm i --no-save socket.io-client)
process.env.PORT = '0';
const assert = require('assert');
const { io: connect } = require('socket.io-client');
const { server } = require('../server');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const QUIET_MS = 3500;

function client(port, name) {
  const s = connect(`http://localhost:${port}`, { transports: ['websocket'], forceNew: true });
  s.name = name;
  s.log = [];
  s.onAny((event, data) => s.log.push({ event, data, at: Date.now() }));
  s.since = (t, event) => s.log.filter((e) => e.at >= t && e.event === event);
  return s;
}

async function connected(...clients) {
  await Promise.all(clients.map((c) => new Promise((res) => (c.connected ? res() : c.on('connect', res)))));
}

async function rematchScenario(label, port, setup) {
  const A = client(port, 'A');
  const B = client(port, 'B');
  await connected(A, B);
  const code = await setup(A, B);
  assert.ok(code, `${label}: room code`);

  A.emit('tileMatchJoin', { roomCode: code });
  B.emit('tileMatchJoin', { roomCode: code });
  await sleep(300);
  A.emit('tileMatchReady', { roomCode: code });
  B.emit('tileMatchReady', { roomCode: code });
  await sleep(3500); // countdown, race is on
  assert.ok(A.log.some((e) => e.event === 'tileMatchGo'), `${label}: race started`);

  A.emit('tileMatchFinished', { roomCode: code, won: true, cleared: 10, total: 10 });
  B.emit('tileMatchFinished', { roomCode: code, won: false, cleared: 3, total: 10 });
  await sleep(800);
  assert.ok(A.log.some((e) => e.event === 'tileMatchResult'), `${label}: result delivered`);

  const t0 = Date.now();
  B.emit('tileMatchLobbyReset', { roomCode: code });
  await sleep(QUIET_MS);

  for (const c of [A, B]) {
    const errors = c.since(t0, 'tileMatchError');
    assert.strictEqual(errors.length, 0, `${label}: ${c.name} got error ${JSON.stringify(errors[0] && errors[0].data)}`);
    const lobbies = c.since(t0, 'tileMatchLobby');
    assert.ok(lobbies.length > 0, `${label}: ${c.name} got the waiting lobby`);
    const last = lobbies[lobbies.length - 1].data;
    assert.strictEqual(last.status, 'lobby', `${label}: ${c.name} sees status lobby`);
    assert.strictEqual(last.hostId, A.id, `${label}: host is still A`);
    assert.strictEqual(last.players.length, 2, `${label}: both members kept`);
    assert.strictEqual(c.since(t0, 'tileMatchStart').length, 0, `${label}: ${c.name} no auto start`);
    assert.strictEqual(c.since(t0, 'tileMatchGo').length, 0, `${label}: ${c.name} no auto go`);
  }

  const t1 = Date.now();
  A.emit('tileMatchLobbyStart', { roomCode: code });
  await sleep(1000);
  for (const c of [A, B]) {
    assert.strictEqual(c.since(t1, 'tileMatchError').length, 0, `${label}: ${c.name} start error`);
    assert.ok(c.since(t1, 'tileMatchStart').length > 0, `${label}: ${c.name} got the second start`);
  }

  const C = client(port, 'C');
  await connected(C);
  const t2 = Date.now();
  C.emit('tileMatchLobbyReset', { roomCode: code });
  await sleep(600);
  const denied = C.since(t2, 'tileMatchError');
  assert.ok(denied.length > 0, `${label}: outsider rejected`);
  assert.ok(/not in lobby|no lobby/.test(denied[0].data.message), `${label}: outsider message ${denied[0].data.message}`);

  const t3 = Date.now();
  B.disconnect();
  await sleep(800);
  assert.ok(A.since(t3, 'tileMatchNotice').some((e) => e.data.kind === 'left'), `${label}: leave notice`);

  A.disconnect();
  C.disconnect();
  console.log(`ok - ${label}`);
}

function waitFor(socket, event) {
  return new Promise((res) => socket.once(event, res));
}

(async () => {
  await sleep(300);
  const port = server.address().port;

  await rematchScenario('voice room rematch', port, async (A, B) => {
    const created = waitFor(A, 'voiceRoomCreated');
    A.emit('createVoiceRoom', { playerName: 'A', gameType: 'Tile Match', maxMembers: 4 });
    const { roomCode } = await created;
    B.emit('joinVoiceRoom', { roomCode, playerName: 'B' });
    await sleep(500);
    A.emit('voiceRoomAction', { roomCode, action: 'launchGame', gameType: 'Tile Match' });
    await sleep(800);
    return roomCode;
  });

  await rematchScenario('game room rematch', port, async (A, B) => {
    const created = waitFor(A, 'roomCreated');
    A.emit('createRoom', { playerName: 'A', gameType: 'Tile Match', maxPlayers: 4 });
    const { roomCode } = await created;
    B.emit('joinRoom', { roomCode, playerName: 'B' });
    await sleep(600);
    B.emit('toggleReady', { roomCode });
    await sleep(500);
    A.emit('startGame', { roomCode });
    await sleep(800);
    return roomCode;
  });

  console.log('all rematch checks passed');
  process.exit(0);
})().catch((err) => {
  console.error('FAIL', err && err.message ? err.message : err);
  process.exit(1);
});
