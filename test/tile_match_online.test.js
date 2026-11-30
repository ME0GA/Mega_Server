// Run: node test/tile_match_online.test.js  (needs socket.io-client: npm i --no-save socket.io-client)
const http = require('http');
const assert = require('assert');
const { Server } = require('socket.io');
const createTileMatchOnline = require('../tileMatchOnline');
let ioClient;
ioClient = require('socket.io-client').io;

const httpServer = http.createServer();
const io = new Server(httpServer);
const tm = createTileMatchOnline(io);
// Minimal stand-in for the voice room launch in server.js.
const rooms = {};
io.on('connection', (socket) => {
  tm.attach(socket);
  socket.on('mkroom', (d) => { rooms[d.code] = { members: [{ id: socket.id, name: d.name }] }; socket.join(d.code); socket.emit('ok'); });
  socket.on('joinroom', (d) => { rooms[d.code].members.push({ id: socket.id, name: d.name }); socket.join(d.code); socket.emit('ok'); });
  socket.on('launch', (d) => { tm.start(d.code, rooms[d.code].members); io.to(d.code).emit('voiceRoomGameStarted', {}); });
});

const wait = (ms) => new Promise(r => setTimeout(r, ms));
function client(port) {
  const c = ioClient(`http://localhost:${port}`, { transports: ['websocket'], forceNew: true });
  c.got = {};
  c.onAny((ev, data) => { (c.got[ev] = c.got[ev] || []).push(data); });
  return c;
}
const once = (c, ev) => new Promise(r => c.once(ev, r));

async function setup(port, n, code) {
  const cs = [];
  for (let i = 0; i < n; i++) { const c = client(port); await once(c, 'connect'); cs.push(c); }
  cs[0].emit('mkroom', { code, name: 'P0' }); await once(cs[0], 'ok');
  for (let i = 1; i < n; i++) { cs[i].emit('joinroom', { code, name: 'P' + i }); await once(cs[i], 'ok'); }
  cs[0].emit('launch', { code });
  await Promise.all(cs.map(c => once(c, 'voiceRoomGameStarted')));
  for (const c of cs) c.emit('tileMatchJoin', { roomCode: code });
  await wait(100);
  return cs;
}

(async () => {
  await new Promise(r => httpServer.listen(0, r));
  const port = httpServer.address().port;

  // --- 3 players: same seed, live progress, winner + spectate, result
  let cs = await setup(port, 3, 'R1');
  const seeds = cs.map(c => c.got.tileMatchInit[0].seed);
  assert(seeds.every(s => s === seeds[0]), 'same seed');
  assert.strictEqual(cs[0].got.tileMatchInit[0].players.length, 3);
  cs.forEach(c => c.emit('tileMatchReady', { roomCode: 'R1' }));
  await wait(150);
  assert(cs.every(c => c.got.tileMatchGo && c.got.tileMatchGo.length === 1), 'go sent to all once');
  cs[1].emit('tileMatchState', { roomCode: 'R1', cleared: 30, total: 300, snap: { b: [1, 2] } });
  await wait(100);
  assert(cs[0].got.tileMatchProgress.some(p => Math.abs(p.progress - 0.1) < 1e-9), 'progress broadcast');
  cs[0].emit('tileMatchFinished', { roomCode: 'R1', won: true, cleared: 300, total: 300 });
  await wait(100);
  assert.strictEqual(cs[1].got.tileMatchWinner[0].id, cs[0].id, 'winner announced');
  cs[0].emit('tileMatchWatch', { roomCode: 'R1', targetId: cs[1].id });
  await wait(100);
  assert.deepStrictEqual(cs[0].got.tileMatchSnap[0].snap, { b: [1, 2] }, 'spectator gets snapshot');
  cs[1].emit('tileMatchState', { roomCode: 'R1', cleared: 60, total: 300, snap: { b: [3] } });
  await wait(100);
  assert.deepStrictEqual(cs[0].got.tileMatchSnap[1].snap, { b: [3] }, 'spectator gets live snapshot');
  assert(!cs[2].got.tileMatchSnap, 'non-watchers get no snapshots');
  cs[1].emit('tileMatchWatch', { roomCode: 'R1', targetId: cs[2].id });
  await wait(50);
  assert(cs[1].got.tileMatchError, 'a player still racing cannot spectate');
  cs[2].disconnect(); // leaves mid race
  await wait(100);
  cs[1].emit('tileMatchFinished', { roomCode: 'R1', won: false });
  await wait(150);
  const res = cs[0].got.tileMatchResult[0].ranks;
  assert.strictEqual(res[0].id, cs[0].id); assert.strictEqual(res[0].rank, 1);
  assert.strictEqual(res[1].id, cs[1].id); // lost at 20%
  assert.strictEqual(res[2].state, 'left');
  assert(cs[1].got.tileMatchResult, 'everyone receives result');
  cs.forEach(c => c.disconnect());

  // --- fake win rejected
  cs = await setup(port, 2, 'R2');
  cs.forEach(c => c.emit('tileMatchReady', { roomCode: 'R2' }));
  await wait(100);
  cs[0].emit('tileMatchFinished', { roomCode: 'R2', won: true, cleared: 5, total: 300 });
  await wait(100);
  assert(!cs[0].got.tileMatchWinner, 'incomplete win is ignored');
  cs.forEach(c => c.disconnect());

  // --- solo
  cs = await setup(port, 1, 'R3');
  cs[0].emit('tileMatchReady', { roomCode: 'R3' });
  await wait(100);
  assert(cs[0].got.tileMatchGo, 'solo starts');
  cs[0].emit('tileMatchFinished', { roomCode: 'R3', won: true, cleared: 9, total: 9 });
  await wait(100);
  assert.strictEqual(cs[0].got.tileMatchResult[0].ranks[0].rank, 1);
  cs[0].disconnect();

  // --- 5th member is a spectator
  cs = await setup(port, 5, 'R4');
  assert.strictEqual(cs[4].got.tileMatchInit[0].role, 'spectator');
  assert.strictEqual(cs[0].got.tileMatchInit[0].players.length, 4);
  cs.forEach(c => c.disconnect());

  // --- player leaves while others still in the tutorial: race starts when the rest are ready
  cs = await setup(port, 3, 'R5');
  cs[0].emit('tileMatchReady', { roomCode: 'R5' });
  cs[1].emit('tileMatchReady', { roomCode: 'R5' });
  await wait(80);
  assert(!cs[0].got.tileMatchGo, 'waits for third');
  cs[2].disconnect();
  await wait(100);
  assert(cs[0].got.tileMatchGo, 'starts once the missing player left');
  cs.forEach(c => c.disconnect());

  console.log('ALL TILE MATCH ONLINE TESTS PASSED');
  process.exit(0);
})().catch(e => { console.error('FAIL', e); process.exit(1); });
