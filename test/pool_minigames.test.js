// Run: node test/pool_minigames.test.js
// The wheel and the scratch card pay coins, so this file is about the trust
// boundary, not the UI: the outcome, the daily counts, the banked spins and
// the UTC-day cooldown all belong to the server, a request cannot move any of
// them, a guest gets nothing, and a redeploy does not hand the free spin back.
const http = require('http');
const assert = require('assert');
const { Server } = require('socket.io');
const ioClient = require('socket.io-client').io;
const createPoolOnline = require('../poolOnline');

let passed = 0;
function ok(name, fn) {
  return (async () => {
    try {
      await fn();
      passed += 1;
      console.log('ok - ' + name);
    } catch (e) {
      console.error('not ok - ' + name);
      console.error(e && e.stack ? e.stack : e);
      process.exitCode = 1;
    }
  })();
}

function memoryStore() {
  const docs = new Map();
  return {
    durable: false,
    docs,
    async load(uid) { return docs.get(uid) || null; },
    async save(uid, doc) { docs.set(uid, doc); },
  };
}

// One server per test so each can bring its own counter store.
function startServer(deps) {
  const httpServer = http.createServer();
  const io = new Server(httpServer);
  const pool = createPoolOnline(io, deps);
  io.on('connection', (socket) => pool.attach(socket));
  return new Promise((resolve) => {
    httpServer.listen(0, () => {
      const port = httpServer.address().port;
      resolve({
        port,
        close: () => new Promise((done) => { io.close(); httpServer.close(done); }),
        pool,
      });
    });
  });
}

function connect(port, uid) {
  const c = ioClient('http://localhost:' + port, {
    transports: ['websocket'],
    auth: uid ? { uid } : {},
  });
  return new Promise((resolve, reject) => {
    c.on('connect', () => resolve(c));
    c.on('connect_error', reject);
    setTimeout(() => reject(new Error('connect timeout')), 4000);
  });
}

function ask(c, kind, data) {
  return new Promise((resolve, reject) => {
    const requestId = 'r' + Math.random().toString(16).slice(2);
    const timer = setTimeout(() => reject(new Error('no pool:response for ' + kind)), 4000);
    const onResponse = (msg) => {
      if (msg.requestId !== requestId) return;
      clearTimeout(timer);
      c.off('pool:response', onResponse);
      resolve(msg);
    };
    c.on('pool:response', onResponse);
    c.emit('pool:request', Object.assign({ requestId, kind }, data || {}));
  });
}

const WHEEL_AMOUNTS = [50, 100, 250, 500, 1000, 5000];
const MINIGAME_PRIZES = ['coins_100', 'coins_250', 'coins_500', 'coins_1000', 'free_spin', 'cash_5'];

(async () => {
  // --- the state the client draws from ---------------------------------------
  await ok('spinState hands the client the tables and the counts, nothing more', async () => {
    const srv = await startServer({ uidOf: (s) => (s.handshake.auth && s.handshake.auth.uid) || '', isGuest: (s) => !(s.handshake.auth && s.handshake.auth.uid), minigameStore: memoryStore() });
    const c = await connect(srv.port, 'u1');
    const res = await ask(c, 'spinState');
    assert.strictEqual(res.ok, true, 'state failed: ' + res.error);
    const d = res.data;
    assert.strictEqual(d.freeSpinsLeft, 1, 'one free spin a day');
    assert.strictEqual(d.freeCardsLeft, 3, 'three cards a day');
    assert.strictEqual(d.paidSpinCost, 100, 'the paid spin is 100 coins');
    assert.deepStrictEqual(d.wheel.map((w) => w.coins).sort((a, b) => a - b), WHEEL_AMOUNTS);
    assert.strictEqual(d.nextFreeAt % 86400000, 0, 'the next free spin is a UTC midnight');
    assert.ok(d.nextFreeAt > Date.now(), 'the next free spin is in the future');
    assert.deepStrictEqual(d.balance, { coins: 0, cash: 0 });
    assert.strictEqual(d.durable, false, 'a memory store must say it is not durable');
    c.close();
    await srv.close();
  });

  // --- guests get nothing ----------------------------------------------------
  await ok('a guest cannot read the state, spin or scratch', async () => {
    const srv = await startServer({ uidOf: () => '', isGuest: () => true, minigameStore: memoryStore() });
    const c = await connect(srv.port, '');
    for (const kind of ['spinState', 'spin', 'scratch']) {
      const res = await ask(c, kind);
      assert.strictEqual(res.ok, false, kind + ' must fail for a guest');
      assert.strictEqual(res.error, 'login-required', kind + ' error: ' + res.error);
    }
    c.close();
    await srv.close();
  });

  // --- the outcome is the server's ------------------------------------------
  await ok('a spin cannot choose its segment, and the prizes are the table\'s', async () => {
    const srv = await startServer({ uidOf: (s) => (s.handshake.auth && s.handshake.auth.uid) || '', isGuest: (s) => !(s.handshake.auth && s.handshake.auth.uid), minigameStore: memoryStore() });
    const c = await connect(srv.port, 'u2');
    const seen = new Set();
    for (let i = 0; i < 60; i += 1) {
      // Every field a cheating client would try. None of it may matter.
      const res = await ask(c, 'spin', { segment: 'jackpot', segmentIndex: 5, coins: 999999, awardedCoins: 999999, paid: true });
      assert.strictEqual(res.ok, true, 'spin failed: ' + res.error);
      const coins = res.data.awardedCoins;
      assert.ok(WHEEL_AMOUNTS.indexOf(coins) !== -1, 'awarded a prize that is not in the table: ' + coins);
      assert.strictEqual(res.data.segment.coins, coins, 'the segment must carry its own amount');
      seen.add(coins);
    }
    assert.ok(seen.size >= 3, 'the outcome must vary, saw only ' + [...seen].join(','));
    c.close();
    await srv.close();
  });

  // --- the counts are the server's ------------------------------------------
  await ok('the free spin is spent once, then refused, then charged', async () => {
    const srv = await startServer({ uidOf: (s) => (s.handshake.auth && s.handshake.auth.uid) || '', isGuest: (s) => !(s.handshake.auth && s.handshake.auth.uid), minigameStore: memoryStore() });
    const c = await connect(srv.port, 'u3');
    const first = await ask(c, 'spin', { freeSpinsLeft: 99, spinsUsed: -5, bankedSpins: 50, day: '2099-01-01' });
    assert.strictEqual(first.ok, true, 'the free spin must work: ' + first.error);
    assert.strictEqual(first.data.chargedCoins, 0, 'the free spin is free');
    assert.strictEqual(first.data.state.freeSpinsLeft, 0, 'the free spin is spent');
    assert.strictEqual(first.data.state.bankedSpins, 0, 'the client cannot bank spins');

    const second = await ask(c, 'spin');
    assert.strictEqual(second.ok, false, 'a second free spin the same day must fail');
    assert.strictEqual(second.error, 'no-spins');

    const paid = await ask(c, 'spin', { paid: true });
    assert.strictEqual(paid.ok, true, 'a paid spin must work: ' + paid.error);
    assert.strictEqual(paid.data.chargedCoins, 100, 'the paid spin costs the price the server owns');
    assert.strictEqual(
      paid.data.state.balance.coins,
      first.data.awardedCoins + paid.data.awardedCoins - 100,
      'the balance the server reports must be prizes minus the charge',
    );
    c.close();
    await srv.close();
  });

  // --- the cooldown is a UTC day --------------------------------------------
  await ok('a new UTC day gives the free spin back and keeps the balance', async () => {
    const store = memoryStore();
    const yesterday = new Date(Date.now() - 24 * 3600 * 1000);
    const day = yesterday.getUTCFullYear() + '-' + String(yesterday.getUTCMonth() + 1).padStart(2, '0') + '-' + String(yesterday.getUTCDate()).padStart(2, '0');
    store.docs.set('u4', { v: 1, day, spinsUsed: 1, cardsUsed: 3, bankedSpins: 2, netCoins: 400, netCash: 0, updatedAt: 0 });
    const srv = await startServer({ uidOf: (s) => (s.handshake.auth && s.handshake.auth.uid) || '', isGuest: (s) => !(s.handshake.auth && s.handshake.auth.uid), minigameStore: store });
    const c = await connect(srv.port, 'u4');
    const res = await ask(c, 'spinState');
    assert.strictEqual(res.data.freeSpinsLeft, 1, 'the new day gives the free spin back');
    assert.strictEqual(res.data.freeCardsLeft, 3, 'the new day gives the cards back');
    assert.strictEqual(res.data.bankedSpins, 2, 'banked spins are not daily');
    assert.strictEqual(res.data.balance.coins, 400, 'the balance is not daily');
    c.close();
    await srv.close();
  });

  // --- durability ------------------------------------------------------------
  await ok('a redeploy does not reset the counters', async () => {
    const store = memoryStore();
    const deps = { uidOf: (s) => (s.handshake.auth && s.handshake.auth.uid) || '', isGuest: (s) => !(s.handshake.auth && s.handshake.auth.uid), minigameStore: store };
    const first = await startServer(deps);
    const c1 = await connect(first.port, 'u5');
    const spin = await ask(c1, 'spin');
    assert.strictEqual(spin.ok, true, 'spin failed: ' + spin.error);
    c1.close();
    await first.close();

    // Same durable store, brand-new server process.
    const second = await startServer(deps);
    const c2 = await connect(second.port, 'u5');
    const state = await ask(c2, 'spinState');
    assert.strictEqual(state.data.freeSpinsLeft, 0, 'the free spin must stay spent across a redeploy');
    assert.strictEqual(state.data.balance.coins, spin.data.awardedCoins, 'the balance must survive a redeploy');
    c2.close();
    await second.close();
  });

  await ok('with no durable store the counters reset, which is why Firestore is required', async () => {
    const deps = { uidOf: (s) => (s.handshake.auth && s.handshake.auth.uid) || '', isGuest: (s) => !(s.handshake.auth && s.handshake.auth.uid), minigameStore: memoryStore() };
    const first = await startServer(deps);
    const c1 = await connect(first.port, 'u6');
    await ask(c1, 'spin');
    c1.close();
    await first.close();
    // A fresh memory store is what the server has today: everything gone.
    const second = await startServer({ uidOf: deps.uidOf, isGuest: deps.isGuest, minigameStore: memoryStore() });
    const c2 = await connect(second.port, 'u6');
    const state = await ask(c2, 'spinState');
    assert.strictEqual(state.data.freeSpinsLeft, 1, 'the in-memory store really does forget');
    c2.close();
    await second.close();
  });

  // --- the scratch card ------------------------------------------------------
  await ok('a card is three slots, one prize, and says which tiles paid', async () => {
    const srv = await startServer({ uidOf: (s) => (s.handshake.auth && s.handshake.auth.uid) || '', isGuest: (s) => !(s.handshake.auth && s.handshake.auth.uid), minigameStore: memoryStore() });
    const c = await connect(srv.port, 'u7');
    for (let i = 0; i < 3; i += 1) {
      const res = await ask(c, 'scratch', { tiles: ['coins_1000', 'coins_1000', 'coins_1000'], prize: { id: 'coins_1000', coins: 1000 }, winningIndices: [0, 1, 2] });
      assert.strictEqual(res.ok, true, 'scratch failed: ' + res.error);
      const tiles = res.data.tiles;
      assert.strictEqual(tiles.length, 3, 'Muse\'s card is three slots');
      assert.ok(tiles.every((t) => t === res.data.prize.id), 'every slot carries the symbol that paid');
      assert.deepStrictEqual(res.data.winningIndices, [0, 1, 2], 'the reply must name the tiles that paid');
      assert.ok(MINIGAME_PRIZES.indexOf(res.data.prize.id) !== -1, 'the prize must be from the table: ' + res.data.prize.id);
      assert.strictEqual(res.data.state.freeCardsLeft, 2 - i, 'each card spends one daily play');
    }
    const refused = await ask(c, 'scratch');
    assert.strictEqual(refused.ok, false, 'a fourth card the same day must fail');
    assert.strictEqual(refused.error, 'no-cards');
    assert.ok(refused.data && refused.data.state, 'the refusal must still carry the counts');
    assert.strictEqual(refused.data.state.freeCardsLeft, 0, 'the refusal must still report the counts');
    c.close();
    await srv.close();
  });

  await ok('a paid card costs the server\'s 50 and says so', async () => {
    const srv = await startServer({ uidOf: (s) => (s.handshake.auth && s.handshake.auth.uid) || '', isGuest: (s) => !(s.handshake.auth && s.handshake.auth.uid), minigameStore: memoryStore() });
    const c = await connect(srv.port, 'u9');
    const state = await ask(c, 'scratchState');
    assert.strictEqual(state.data.paidCardCost, 50, 'the paid card price must come from the server');
    let last = null;
    for (let i = 0; i < 3; i += 1) last = await ask(c, 'scratch');
    assert.strictEqual(last.data.state.freeCardsLeft, 0);
    // The client tries to set the price and the counters: neither may matter.
    const paid = await ask(c, 'scratch', { paid: true, chargedCoins: 0, paidCardCost: 1 });
    assert.strictEqual(paid.ok, true, 'a paid card must work: ' + paid.error);
    assert.strictEqual(paid.data.chargedCoins, 50, 'the paid card costs what the server says');
    assert.strictEqual(
      paid.data.state.balance.coins,
      last.data.state.balance.coins + (paid.data.prize.coins || 0) - 50,
      'the balance must move by the prize minus the price',
    );
    const free = await ask(c, 'scratch');
    assert.strictEqual(free.ok, false, 'without paying there is no fourth card');
    assert.strictEqual(free.error, 'no-cards');
    c.close();
    await srv.close();
  });

  // --- two spins landing together -------------------------------------------
  await ok('two spins at once cannot both spend the last free spin', async () => {
    const srv = await startServer({ uidOf: (s) => (s.handshake.auth && s.handshake.auth.uid) || '', isGuest: (s) => !(s.handshake.auth && s.handshake.auth.uid), minigameStore: memoryStore() });
    const c = await connect(srv.port, 'u8');
    const [a, b] = await Promise.all([ask(c, 'spin'), ask(c, 'spin')]);
    const oks = [a, b].filter((r) => r.ok).length;
    const free = [a, b].filter((r) => r.ok && r.data.chargedCoins === 0).length;
    assert.strictEqual(free, 1, 'exactly one of the two may take the free spin, got ' + free);
    assert.strictEqual(oks, 1, 'the other has nothing left and must be refused');
    c.close();
    await srv.close();
  });

  console.log(passed + ' minigame checks passed');
  // socket.io keeps handles open; the other pool tests end the same way.
  process.exit(process.exitCode ? 1 : 0);
})();
