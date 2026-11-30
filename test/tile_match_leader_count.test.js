// Run: node test/tile_match_leader_count.test.js
// Covers the leader rule (the room's leader owns the lobby and the only start)
// and the 2-to-8 player count the leader picks before the game.
const http = require('http');
const assert = require('assert');
const { Server } = require('socket.io');
const createTileMatchOnline = require('../tileMatchOnline');
const ioClient = require('socket.io-client').io;

const httpServer = http.createServer();
const io = new Server(httpServer);
const tm = createTileMatchOnline(io);

const rooms = {};
io.on('connection', (socket) => {
  tm.attach(socket);
  socket.on('mkroom', (d) => {
    rooms[d.code] = { host: socket.id, members: [{ id: socket.id, name: d.name }] };
    socket.join(d.code);
    socket.emit('ok');
  });
  socket.on('joinroom', (d) => {
    const room = rooms[d.code];
    const member = { id: socket.id, name: d.name };
    room.members.push(member);
    socket.join(d.code);
    tm.addMember(d.code, member);
    socket.emit('ok');
  });
  socket.on('lead', (d) => {
    const room = rooms[d.code];
    room.host = d.id;
    room.members.forEach(m => { m.isHost = m.id === d.id; });
    tm.setLobbyHost(d.code, d.id);
    socket.emit('ok');
  });
  socket.on('launch', (d) => {
    const room = rooms[d.code];
    tm.openLobby(d.code, room.members, room.host, d.maxPlayers);
    socket.emit('ok');
  });
});

const wait = (ms) => new Promise(r => setTimeout(r, ms));
function client(port) {
  const c = ioClient(`http://localhost:${port}`, { transports: ['websocket'], forceNew: true });
  c.got = {};
  c.onAny((ev, data) => { (c.got[ev] = c.got[ev] || []).push(data); });
  return c;
}
const once = (c, ev) => new Promise(r => c.once(ev, r));
const last = (c, ev) => (c.got[ev] || []).slice(-1)[0];

(async () => {
  // Player count is always 2..8.
  assert.strictEqual(tm.clampPlayers(undefined), 4, 'default 4');
  assert.strictEqual(tm.clampPlayers(1), 2, 'floor 2');
  assert.strictEqual(tm.clampPlayers(3), 3);
  assert.strictEqual(tm.clampPlayers(9), 8, 'ceiling 8');
  assert.strictEqual(tm.clampPlayers('nope'), 4);

  await new Promise(r => httpServer.listen(0, r));
  const port = httpServer.address().port;

  const host = client(port); await once(host, 'connect');
  const a = client(port); await once(a, 'connect');
  const b = client(port); await once(b, 'connect');
  host.emit('mkroom', { code: 'C1', name: 'Host' }); await once(host, 'ok');
  a.emit('joinroom', { code: 'C1', name: 'A' }); await once(a, 'ok');
  b.emit('joinroom', { code: 'C1', name: 'B' }); await once(b, 'ok');

  // The leader picks 2 players: the lobby only seats two.
  host.emit('launch', { code: 'C1', maxPlayers: 2 }); await once(host, 'ok');
  await wait(80);
  let view = last(host, 'tileMatchLobby');
  assert.strictEqual(view.maxPlayers, 2, 'lobby takes the chosen count');
  assert.strictEqual(view.players.length, 2, 'only two seats filled');
  assert.strictEqual(view.hostId, host.id, 'host owns the lobby');

  // A friend who walks in while the lobby is full is not squeezed in.
  const late = client(port); await once(late, 'connect');
  late.emit('joinroom', { code: 'C1', name: 'Late' }); await once(late, 'ok');
  await wait(80);
  assert.strictEqual(last(host, 'tileMatchLobby').players.length, 2, 'full lobby stays full');

  // Leadership moves to A: A now starts the race, the old leader cannot.
  host.emit('lead', { code: 'C1', id: a.id }); await once(host, 'ok');
  await wait(80);
  view = last(host, 'tileMatchLobby');
  assert.strictEqual(view.hostId, a.id, 'lobby follows the room leader');

  host.emit('tileMatchLobbyStart', { roomCode: 'C1' });
  await wait(60);
  assert.strictEqual(last(host, 'tileMatchError').message, 'only host', 'old leader blocked');

  a.emit('tileMatchLobbyStart', { roomCode: 'C1' });
  await Promise.all([host, a, b].map(c => once(c, 'tileMatchStart')));
  await wait(100);
  const started = last(a, 'tileMatchStart');
  assert.strictEqual(started.players.length, 2, 'race keeps the chosen count');
  assert.strictEqual(last(a, 'tileMatchLobby').status, 'started');

  // A bigger lobby: 6 seats, the seventh guest stays out.
  const h2 = client(port); await once(h2, 'connect');
  h2.emit('mkroom', { code: 'C2', name: 'Host2' }); await once(h2, 'ok');
  const guests = [];
  for (let i = 0; i < 6; i++) {
    const g = client(port); await once(g, 'connect');
    g.emit('joinroom', { code: 'C2', name: `G${i}` }); await once(g, 'ok');
    guests.push(g);
  }
  h2.emit('launch', { code: 'C2', maxPlayers: 6 }); await once(h2, 'ok');
  await wait(100);
  view = last(h2, 'tileMatchLobby');
  assert.strictEqual(view.maxPlayers, 6, 'six seats');
  assert.strictEqual(view.players.length, 6, 'six players in');
  assert.strictEqual(view.players.filter(p => p.isHost).length, 1, 'one leader');
  assert.strictEqual(view.players.find(p => p.isHost).id, h2.id, 'leader flagged');

  console.log('tile match leader and player count tests passed');
  process.exit(0);
})().catch((e) => { console.error('FAILED:', e.message); process.exit(1); });
