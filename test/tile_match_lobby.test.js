// Run: node test/tile_match_lobby.test.js  (needs socket.io-client: npm i --no-save socket.io-client)
const http = require('http');
const assert = require('assert');
const { Server } = require('socket.io');
const createTileMatchOnline = require('../tileMatchOnline');
const ioClient = require('socket.io-client').io;

const httpServer = http.createServer();
const io = new Server(httpServer);
const tm = createTileMatchOnline(io);

// Minimal stand-in for the voice room paths in server.js.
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
    const lobby = tm.addMember(d.code, member);
    if (lobby) socket.emit('voiceRoomGameStarted', { roomCode: d.code, gameType: 'Tile Match' });
    socket.emit('ok');
  });
  socket.on('launch', (d) => {
    const room = rooms[d.code];
    tm.openLobby(d.code, room.members, room.host);
    io.to(d.code).emit('voiceRoomGameStarted', { roomCode: d.code, gameType: 'Tile Match' });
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
  await new Promise(r => httpServer.listen(0, r));
  const port = httpServer.address().port;

  const host = client(port); await once(host, 'connect');
  const guest = client(port); await once(guest, 'connect');
  host.emit('mkroom', { code: 'L1', name: 'Host' }); await once(host, 'ok');
  guest.emit('joinroom', { code: 'L1', name: 'Guest' }); await once(guest, 'ok');

  host.emit('launch', { code: 'L1' });
  await Promise.all([once(host, 'voiceRoomGameStarted'), once(guest, 'voiceRoomGameStarted')]);
  await wait(80);
  assert(last(host, 'tileMatchLobby'), 'lobby broadcast on open');
  assert.strictEqual(last(host, 'tileMatchLobby').players.length, 2, 'two players in lobby');

  host.emit('tileMatchLobbyJoin', { roomCode: 'L1' });
  await wait(80);
  const view = last(host, 'tileMatchLobby');
  assert.strictEqual(view.status, 'lobby');
  assert.strictEqual(view.hostId, host.id, 'host id');
  assert.strictEqual(view.maxPlayers, 4);
  assert(view.players.find(p => p.id === host.id).isHost, 'host flagged');

  // A friend who accepts the invite walks into the room: lobby grows.
  const friend = client(port); await once(friend, 'connect');
  friend.emit('joinroom', { code: 'L1', name: 'Friend' });
  const startedForFriend = once(friend, 'voiceRoomGameStarted');
  await once(friend, 'ok');
  await startedForFriend;
  await wait(80);
  assert.strictEqual(last(host, 'tileMatchLobby').players.length, 3, 'friend joined the lobby');

  // Ready toggles are broadcast.
  friend.emit('tileMatchLobbyReady', { roomCode: 'L1', ready: true });
  await wait(60);
  assert(last(host, 'tileMatchLobby').players.find(p => p.id === friend.id).ready, 'ready flag');

  // Only the host starts.
  guest.emit('tileMatchLobbyStart', { roomCode: 'L1' });
  await wait(60);
  assert.strictEqual(last(guest, 'tileMatchError').message, 'only host');

  host.emit('tileMatchLobbyStart', { roomCode: 'L1' });
  await Promise.all([host, guest, friend].map(c => once(c, 'tileMatchStart')));
  await wait(120);
  const started = last(host, 'tileMatchStart');
  assert.strictEqual(started.players.length, 3, 'race has the lobby players');
  assert([host, guest, friend].every(c => c.got.tileMatchGo && c.got.tileMatchGo.length === 1), 'go to everyone once');
  assert.strictEqual(last(host, 'tileMatchLobby').status, 'started');

  // A player who missed the start event still gets in when the lobby screen asks.
  const late = client(port); await once(late, 'connect');
  late.emit('joinroom', { code: 'L1', name: 'Late' }); await once(late, 'ok');
  late.emit('tileMatchLobbyJoin', { roomCode: 'L1' });
  await wait(100);
  assert(last(late, 'tileMatchStart'), 'late joiner receives start');
  assert.strictEqual(last(late, 'tileMatchStart').late, true);

  console.log('tile match lobby tests passed');
  process.exit(0);
})().catch((e) => { console.error('FAILED:', e.message); process.exit(1); });
