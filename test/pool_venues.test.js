// Run: node test/pool_venues.test.js  (needs socket.io-client: npm i --no-save socket.io-client)
// Pins the venues payload the client draws its 1v1 screen from: the six
// venues, their fees, their trophy locks, and the English name under the
// Arabic one. cairo/dubai/jakarta shipped with their cityEn copied from
// cityAr, so the English line under the Arabic name printed Arabic twice.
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

const ARABIC = /[\u0600-\u06FF]/;
const LATIN = /^[A-Za-z][A-Za-z ]*$/;

function request(c, kind, data) {
  return new Promise((resolve, reject) => {
    const requestId = 'r' + Math.random().toString(16).slice(2);
    const timer = setTimeout(() => reject(new Error('no pool:response for ' + kind)), 4000);
    c.once('pool:response', (msg) => {
      clearTimeout(timer);
      if (msg.requestId !== requestId) return reject(new Error('wrong requestId'));
      if (!msg.ok) return reject(new Error('request failed: ' + msg.error));
      resolve(msg.data);
    });
    c.emit('pool:request', Object.assign({ requestId, kind }, data || {}));
  });
}

(async () => {
  await new Promise((r) => httpServer.listen(0, r));
  const port = httpServer.address().port;
  const c = ioClient(`http://localhost:${port}`, {
    transports: ['websocket'],
    forceNew: true,
    auth: {},
  });
  await new Promise((r) => c.on('connect', r));

  const data = await request(c, 'venues');
  const venues = data.venues;
  assert.ok(Array.isArray(venues), 'venues must be an array');
  assert.deepStrictEqual(
    venues.map((v) => v.id),
    ['london', 'sydney', 'tokyo', 'cairo', 'dubai', 'jakarta'],
    'venue ids and order',
  );
  assert.deepStrictEqual(
    venues.map((v) => v.entryFee),
    [100, 500, 1000, 2500, 10000, 50000],
    'entry fees',
  );
  assert.deepStrictEqual(
    venues.map((v) => v.minTrophies),
    [0, 0, 200, 500, 1000, 2000],
    'trophy locks',
  );

  for (const v of venues) {
    assert.ok(LATIN.test(v.cityEn), `${v.id}: cityEn must be an English name, got ${JSON.stringify(v.cityEn)}`);
    assert.ok(ARABIC.test(v.cityAr), `${v.id}: cityAr must be Arabic, got ${JSON.stringify(v.cityAr)}`);
    const doubled = (v.entryFee * 2).toLocaleString('en-US');
    assert.ok(
      v.prize.includes(doubled),
      `${v.id}: prize "${v.prize}" must name twice the fee (${doubled})`,
    );
  }

  c.close();
  io.close();
  httpServer.close();
  console.log('pool venues payload ok:', venues.length, 'venues');
  process.exit(0);
})().catch((e) => {
  console.error('FAILED:', e && e.message ? e.message : e);
  process.exit(1);
});
