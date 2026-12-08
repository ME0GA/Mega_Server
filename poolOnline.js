/**
 * poolOnline.js — Kivoo Pool online systems for Mega_Server (stage 3).
 *
 * Factory module in the same shape as tileMatchOnline / unoOnline:
 *
 *   const createPoolOnline = require('./poolOnline');
 *   const poolOnline = createPoolOnline(io, { uidOf, isGuest });
 *   // inside io.on('connection'): poolOnline.attach(socket);
 *
 * Systems: 1v1 matchmaking + turn-checked shot relay, Events,
 * Clubs (+ chat, Club Quest, weekly relegation), Friends / Inbox /
 * gifts, Venues, Watch Live / spectating, Cheering, presence +
 * challenges, live leaderboards, VIP points.
 *
 * TRUST MODEL — read this before touching the economy:
 * - Turn order is server-checked: a `pool:shot` from the player whose
 *   turn it is NOT is dropped. Ball physics are simulated by the
 *   SHOOTER locally; the server validates the packet SHAPE (ranges,
 *   lengths, types) and relays the final positions/events — it does NOT
 *   re-simulate physics. A hacked client can lie about a shot; that is
 *   accepted until a server-side physics check lands (post-Blaze).
 * - Coins/cash are NEVER moved by this module. Entry fees and pots are
 *   agreed in the match record and the CLIENT applies the grant locally
 *   through the pool wallet. The server is the RECORD of matches and
 *   gifts; the client is the GRANTER. Server-side economy lands with
 *   Blaze, just before publishing.
 * - Gifts: the server validates that a gift exists, belongs to the
 *   claimer and was not already claimed. The client then grants the
 *   coins/cash locally. A hacked client can grant itself coins anyway
 *   (local wallet) — same exposure as today, no worse.
 * - VIP points: the client reports wins (`vipAdd`); the server caps
 *   the per-call amount. Authoritative VIP (server-computed from real
 *   match results) is a Blaze follow-up.
 * - HONEST AI FALLBACK (hard rule): this module NEVER emits a fake
 *   human opponent. If no human is found within 15 seconds the queued
 *   socket gets `pool:queueTimeout` and nothing else; the CLIENT then
 *   offers "Play vs AI instead" and labels the AI opponent as AI.
 *
 * IDENTITY: every handler reads the identity from the handshake
 * (deps.uidOf / deps.isGuest, i.e. identity.js) — never a uid taken
 * from the message body. Guests (no verified Firebase token) may
 * spectate and cheer, but entry-fee matches, clubs, friends and gifts
 * require a verified uid: their records are keyed by uid.
 *
 * STORAGE: all in-memory (same as the rest of Mega_Server). A Railway
 * redeploy / restart clears queues, matches, clubs, gifts and VIP.
 * Durable storage for these is a Blaze follow-up.
 *
 * Venue ids are a cross-worker contract — other workers depend on
 * EXACTLY these ids. Do not rename them.
 */
'use strict';

const crypto = require('crypto');

// ---------------------------------------------------------------------------
// Static data
// ---------------------------------------------------------------------------

const POOL_VENUES = [
  { id: 'london', cityEn: 'London', cityAr: 'لندن', entryFee: 100, minTrophies: 0, prize: 'Winner takes 200 coins', allInPrize: 'All In: 500 coins pot' },
  { id: 'sydney', cityEn: 'Sydney', cityAr: 'سيدني', entryFee: 500, minTrophies: 0, prize: 'Winner takes 1,000 coins', allInPrize: 'All In: 2,500 coins pot' },
  { id: 'tokyo', cityEn: 'Tokyo', cityAr: 'طوكيو', entryFee: 1000, minTrophies: 200, prize: 'Winner takes 2,000 coins', allInPrize: 'All In: 5,000 coins pot' },
  { id: 'cairo', cityEn: 'Cairo', cityAr: 'القاهرة', entryFee: 2500, minTrophies: 500, prize: 'Winner takes 5,000 coins', allInPrize: 'All In: 12,500 coins pot' },
  { id: 'dubai', cityEn: 'Dubai', cityAr: 'دبي', entryFee: 10000, minTrophies: 1000, prize: 'Winner takes 20,000 coins', allInPrize: 'All In: 50,000 coins pot' },
  { id: 'jakarta', cityEn: 'Jakarta', cityAr: 'جاكرتا', entryFee: 50000, minTrophies: 2000, prize: 'Winner takes 100,000 coins', allInPrize: 'All In: 250,000 coins pot' },
];

const POOL_EVENTS = [
  { id: 'neon-nights', nameEn: 'Neon Nights Rush', nameAr: 'سباق ليالي النيون', entryFee: 500, prize: '10,000 coins + Neon Nights box', callPocket: false, shopItems: ['Neon cue piece', '500 coins', 'Neon Nights box'] },
  { id: 'cairo-nights', nameEn: 'Cairo Nights Cup', nameAr: 'كأس ليالي القاهرة', entryFee: 1000, prize: '25,000 coins + Cairo frame', callPocket: true, shopItems: ['Cairo frame', '1,000 coins', 'Golden spin'] },
  { id: 'dubai-gold', nameEn: 'Dubai Gold Rush', nameAr: 'سباق ذهب دبي', entryFee: 5000, prize: '100,000 coins + Gold cue', callPocket: true, shopItems: ['Gold cue piece', '5,000 coins', 'Epic box'] },
  { id: 'jakarta-monsoon', nameEn: 'Jakarta Monsoon Cup', nameAr: 'كأس موسم جاكرتا', entryFee: 2500, prize: '50,000 coins + Monsoon sticker pack', callPocket: false, shopItems: ['Monsoon stickers', '2,500 coins', 'Rare box'] },
];

const QUEUE_TIMEOUT_MS = 15000;
const MAX_CHAT_LEN = 120;
const MAX_NAME_LEN = 30;
const MAX_CLUB_NAME_LEN = 24;
const MAX_CLUB_MEMBERS = 30;

// ---------------------------------------------------------------------------
// Minigames: the wheel and the scratch card
// ---------------------------------------------------------------------------
// The server owns everything a payout depends on: the segment table, the
// prize table, the outcome, the daily free counts, the banked spins and the
// UTC day those counters belong to. A request carries none of that. The
// wallet balance itself stays on the device (the pool wallet is local until
// Blaze), so a reply also carries the net coins/cash these games have moved
// for that uid: the number the server stands behind.
const MINIGAME_FREE_SPINS_PER_DAY = 1;
const MINIGAME_FREE_CARDS_PER_DAY = 3;
const MINIGAME_PAID_SPIN_COINS = 100;
// Muse's empty state offers a paid card as well as a paid spin.
const MINIGAME_PAID_CARD_COINS = 50;
// Muse's card is three slots with one prize on it, so the server deals three
// tiles and every one of them is the symbol that paid.
const MINIGAME_TILES = 3;

// Muse's wheel: 50 / 100 / 250 / 500 / 1,000 and a gold jackpot. The weights
// are ours: the jackpot is the rare segment and the small ones carry most of
// the probability. The jackpot amount is the one number she has not given.
const MINIGAME_WHEEL = [
  { id: 'seg50', coins: 50, weight: 30 },
  { id: 'seg100', coins: 100, weight: 25 },
  { id: 'seg250', coins: 250, weight: 20 },
  { id: 'seg500', coins: 500, weight: 14 },
  { id: 'seg1000', coins: 1000, weight: 8 },
  { id: 'jackpot', coins: 5000, weight: 3 },
];

// The card: three of a kind wins that symbol's prize. Same symbols the client
// already ships in pool_scratch.dart, so the two cannot disagree about what a
// card pays.
const MINIGAME_SCRATCH = [
  { id: 'coins_100', coins: 100, weight: 26 },
  { id: 'coins_250', coins: 250, weight: 20 },
  { id: 'coins_500', coins: 500, weight: 14 },
  { id: 'coins_1000', coins: 1000, weight: 6 },
  { id: 'free_spin', coins: 0, freeSpins: 1, weight: 16 },
  { id: 'cash_5', coins: 0, cash: 5, weight: 18 },
];

function utcDayKey(date) {
  const d = date instanceof Date ? date : new Date(date);
  return d.getUTCFullYear() + '-' +
    String(d.getUTCMonth() + 1).padStart(2, '0') + '-' +
    String(d.getUTCDate()).padStart(2, '0');
}

/// When the daily free spin and the daily cards come back: the next UTC
/// midnight. Fixed by the clock, so a client can predict it and still not
/// move it.
function nextUtcMidnightMs(date) {
  const d = date instanceof Date ? date : new Date(date);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 0, 0, 0);
}

function weightedPick(table) {
  const total = table.reduce((n, e) => n + e.weight, 0);
  let roll = crypto.randomInt(0, total);
  for (const entry of table) {
    if (roll < entry.weight) return entry;
    roll -= entry.weight;
  }
  return table[table.length - 1];
}

/// Muse's card: three slots and one prize. All three tiles carry the symbol
/// that paid, and the reply also says which tiles paid, so the client can mark
/// them instead of inferring the win from the tiles it happens to draw.
function buildScratchBoard(winnerId) {
  const board = [];
  for (let i = 0; i < MINIGAME_TILES; i++) board.push(winnerId);
  return board;
}

function emptyMinigameDoc(day) {
  return {
    v: 1,
    day,
    spinsUsed: 0,
    cardsUsed: 0,
    bankedSpins: 0,
    netCoins: 0,
    netCash: 0,
    updatedAt: 0,
  };
}

/// A store that forgets: the shape the rest of the server has, where every
/// counter lives in memory. It exists so the tests can show what a redeploy
/// costs, and so the server still runs without a Firestore credential.
function createMemoryMinigameStore() {
  const docs = new Map();
  return {
    durable: false,
    async load(uid) { return docs.get(uid) || null; },
    async save(uid, doc) { docs.set(uid, doc); },
  };
}

/// Firestore, written only by this server: one document per uid under
/// pool_minigame_counters. Durable, so a redeploy does not hand every player
/// their free spin back.
function createFirestoreMinigameStore(admin) {
  const collection = admin.firestore().collection('pool_minigame_counters');
  return {
    durable: true,
    async load(uid) {
      const snap = await collection.doc(uid).get();
      return snap.exists ? snap.data() : null;
    },
    async save(uid, doc) {
      await collection.doc(uid).set(doc);
    },
  };
}
const CLUB_QUEST_TARGET = 100;
const VIP_POINTS_PER_LEVEL = 1000;

function vipLevelFor(points) {
  return Math.floor((points || 0) / VIP_POINTS_PER_LEVEL);
}

function vipMultiplierFor(points) {
  const level = vipLevelFor(points);
  if (level >= 2) return 1.25;
  if (level === 1) return 1.1;
  return 1.0;
}

function weekNumber(date) {
  const d = new Date(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()));
  const day = (d.getUTCDay() + 6) % 7; // Monday = 0
  d.setUTCDate(d.getUTCDate() - day + 3);
  const firstThursday = new Date(Date.UTC(d.getUTCFullYear(), 0, 4));
  const firstDay = (firstThursday.getUTCDay() + 6) % 7;
  firstThursday.setUTCDate(firstThursday.getUTCDate() - firstDay + 3);
  return 1 + Math.round((d - firstThursday) / (7 * 24 * 3600 * 1000));
}

function cleanName(raw, fallback) {
  const s = String(raw || '').trim().slice(0, MAX_NAME_LEN);
  return s || fallback;
}

function isInt(n) {
  return typeof n === 'number' && Number.isFinite(n) && Math.floor(n) === n;
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

function createPoolOnline(io, deps = {}) {
  const uidOf = deps.uidOf || ((socket) => {
    const identity = socket && socket.identity;
    return identity && identity.kind === 'user' ? String(identity.uid || '') : '';
  });
  const isGuest = deps.isGuest || ((socket) => uidOf(socket) === '');

  // uid -> { uid, name, trophies, level, vipPoints, rushPoints, cheersReceived,
  //   cheersSent, friends:Set, requests:[{id, fromUid, fromName}],
  //   inbox:[gift], clubId, status, lastSeenMs, country }
  const users = new Map();
  // socket.id -> uid ('' for guests without a record)
  const socketToUid = new Map();
  // uid -> socket (latest socket for that uid)
  const uidToSocket = new Map();
  // queue entries: { socket, uid, name, entryFee, venueId, trophies, timer }
  const queue = [];
  // matchId -> { id, players:[uidA, uidB], venueId, entryFee, pot,
  //   turnUid, spectators:Set<socket.id>, status }
  const matches = new Map();
  // challengeId -> { id, fromUid, toUid, venueId, entryFee }
  const challenges = new Map();
  // clubId -> { id, name, members:Set<uid>, roles:Map<uid,role>, league, questProgress,
  //   questTarget, chat:[{fromUid, fromName, text, at}], relegatedWeek }
  const clubs = new Map();
  // Minigame counters: one document per uid, written only by this server.
  // Firestore when the service account is configured, otherwise memory with
  // a warning, because a redeploy that resets every cooldown is worse than a
  // loud log line.
  const minigameStore = (() => {
    if (deps.minigameStore) return deps.minigameStore;
    const admin = typeof deps.getAdmin === 'function' ? deps.getAdmin() : null;
    if (admin) return createFirestoreMinigameStore(admin);
    console.warn('pool minigames: no Firestore credential, counters are in memory and a redeploy resets them');
    return createMemoryMinigameStore();
  })();
  // One write at a time per uid, so two spins landing together cannot read the
  // same counter and both spend the last free spin.
  const minigameLocks = new Map();

  function withMinigameDoc(uid, fn) {
    const previous = minigameLocks.get(uid) || Promise.resolve();
    const next = previous.then(async () => {
      const now = new Date();
      const today = utcDayKey(now);
      const stored = await minigameStore.load(uid);
      const doc = Object.assign(emptyMinigameDoc(today), stored || {});
      if (doc.day !== today) {
        // A new UTC day: the daily counters go back to zero. The banked spins
        // and the net totals are not daily and stay.
        doc.day = today;
        doc.spinsUsed = 0;
        doc.cardsUsed = 0;
      }
      const out = await fn(doc, now);
      doc.updatedAt = now.getTime();
      await minigameStore.save(uid, doc);
      return out;
    });
    minigameLocks.set(uid, next.catch(() => {}));
    return next;
  }

  function minigameStatePayload(doc, now) {
    return {
      day: doc.day,
      nextFreeAt: nextUtcMidnightMs(now),
      freeSpinsLeft: Math.max(0, MINIGAME_FREE_SPINS_PER_DAY - doc.spinsUsed),
      bankedSpins: doc.bankedSpins,
      freeCardsLeft: Math.max(0, MINIGAME_FREE_CARDS_PER_DAY - doc.cardsUsed),
      paidSpinCost: MINIGAME_PAID_SPIN_COINS,
      paidCardCost: MINIGAME_PAID_CARD_COINS,
      // What the server stands behind: the net these two games have moved for
      // this uid. The wallet balance itself is still the device's.
      balance: { coins: doc.netCoins, cash: doc.netCash },
      wheel: MINIGAME_WHEEL.map((seg) => ({ id: seg.id, coins: seg.coins })),
      scratchSymbols: MINIGAME_SCRATCH.map((sym) => ({
        id: sym.id, coins: sym.coins || 0, cash: sym.cash || 0, freeSpins: sym.freeSpins || 0,
      })),
      durable: !!minigameStore.durable,
    };
  }

  // recent results for the Activity tab: [{ text, at }]
  const activity = [];
  let lastRelegationWeek = weekNumber(new Date());

  function userRecord(uid, name) {
    let u = users.get(uid);
    if (!u) {
      u = {
        uid,
        name: cleanName(name, 'Player'),
        trophies: 0,
        // Client-reported, display-only: the club member row prints it. It is
        // NOT authoritative and must never feed coins, payouts or a match
        // result. A trustworthy level would need server-side XP.
        level: 1,
        vipPoints: 0,
        rushPoints: 0,
        cheersReceived: 0,
        cheersSent: 0,
        friends: new Set(),
        requests: [],
        inbox: [],
        clubId: '',
        status: 'online',
        lastSeenMs: Date.now(),
        country: '',
      };
      users.set(uid, u);
    } else if (name) {
      u.name = cleanName(name, u.name);
    }
    return u;
  }

  function publicPlayer(uid) {
    const u = users.get(uid);
    if (!u) return { uid, name: 'Player', trophies: 0, cueId: 'maple', isAi: false };
    const club = u.clubId ? clubs.get(u.clubId) : null;
    return {
      uid: u.uid,
      name: u.name,
      trophies: u.trophies,
      cueId: 'maple',
      isAi: false,
      country: u.country,
      clubName: club ? club.name : '',
    };
  }

  function pushActivity(text) {
    activity.unshift({ text, at: Date.now() });
    if (activity.length > 30) activity.length = 30;
  }

  function socketForUid(uid) {
    return uidToSocket.get(uid) || null;
  }

  function emitToUid(uid, event, data) {
    const s = socketForUid(uid);
    if (s) s.emit(event, data);
  }

  // Weekly relegation: on the first request of a new week, the bottom
  // club of each league (by quest progress) drops one league. League
  // order: Bronze -> Silver -> Gold -> Platinum.
  const LEAGUES = ['Bronze', 'Silver', 'Gold', 'Platinum'];
  function runWeeklyRelegationIfNeeded() {
    const week = weekNumber(new Date());
    if (week === lastRelegationWeek) return;
    lastRelegationWeek = week;
    const byLeague = new Map();
    for (const club of clubs.values()) {
      if (!byLeague.has(club.league)) byLeague.set(club.league, []);
      byLeague.get(club.league).push(club);
    }
    for (const [league, list] of byLeague) {
      if (list.length < 2) continue;
      list.sort((a, b) => a.questProgress - b.questProgress);
      const bottom = list[0];
      const idx = LEAGUES.indexOf(league);
      if (idx > 0) {
        bottom.league = LEAGUES[idx - 1];
        bottom.relegatedWeek = week;
        for (const uid of bottom.members) {
          emitToUid(uid, 'pool:clubRelegated', { clubId: bottom.id, league: bottom.league });
        }
      }
      for (const club of list) club.questProgress = 0;
    }
  }

  // A club must never end up with two leaders or none. Create makes one,
  // join adds members, leave hands the badge on, and this heals anything
  // that still slips through.
  function ensureLeader(club) {
    const leaders = [...club.roles.values()].filter((r) => r === 'leader');
    if (leaders.length === 1) return;
    if (leaders.length > 1) {
      let kept = false;
      for (const [memberUid, role] of club.roles) {
        if (role !== 'leader') continue;
        if (!kept) { kept = true; continue; }
        club.roles.set(memberUid, 'member');
      }
      return;
    }
    const first = club.members.values().next().value;
    if (first) club.roles.set(first, 'leader');
  }

  function clubPublic(club, myUid) {
    return {
      id: club.id,
      name: club.name,
      members: club.members.size,
      maxMembers: MAX_CLUB_MEMBERS,
      questProgress: club.questProgress,
      questTarget: club.questTarget,
      league: club.league,
      isMine: myUid ? club.members.has(myUid) : false,
    };
  }

  function leaveQueueEntry(entry) {
    const i = queue.indexOf(entry);
    if (i !== -1) queue.splice(i, 1);
    if (entry.timer) clearTimeout(entry.timer);
  }

  function removeFromQueue(socket) {
    const entry = queue.find((e) => e.socket === socket);
    if (entry) leaveQueueEntry(entry);
  }

  function tryMatch(entry) {
    const idx = queue.findIndex(
      (e) => e !== entry && e.venueId === entry.venueId && e.entryFee === entry.entryFee,
    );
    if (idx === -1) return null;
    const other = queue[idx];
    leaveQueueEntry(other);
    leaveQueueEntry(entry);
    const matchId = 'pool_' + crypto.randomBytes(6).toString('hex');
    const match = {
      id: matchId,
      players: [entry.uid, other.uid],
      venueId: entry.venueId,
      entryFee: entry.entryFee,
      pot: entry.entryFee * 2,
      turnUid: entry.uid,
      spectators: new Set(),
      status: 'playing',
    };
    matches.set(matchId, match);
    const payloadFor = (me, opp) => ({
      matchId,
      opponent: publicPlayer(opp),
      entryFee: match.entryFee,
      pot: match.pot,
      venueId: match.venueId,
      yourSeat: match.players[0] === me ? 0 : 1,
      isAi: false,
      // The real 8-ball turn rule is on for this match: a legal pot of
      // your own ball keeps you at the table. The client only holds the
      // turn when it sees this flag, so an older server that flips
      // turnUid after every shot keeps working with a newer client.
      continuesOnPot: true,
    });
    entry.socket.emit('pool:matched', payloadFor(entry.uid, other.uid));
    other.socket.emit('pool:matched', payloadFor(other.uid, entry.uid));
    return match;
  }

  function endMatch(match, winnerUid, reason) {
    if (match.status !== 'playing') return;
    match.status = 'ended';
    const loserUid = match.players.find((u) => u !== winnerUid);
    const winner = winnerUid ? users.get(winnerUid) : null;
    const loser = loserUid && winnerUid ? users.get(loserUid) : null;
    if (winner) {
      winner.trophies += 30;
      winner.rushPoints += 100;
      winner.vipPoints += 1;
      pushActivity(winner.name + ' won a ' + match.entryFee + '-coin match in ' + match.venueId);
    }
    if (loser) loser.trophies = Math.max(0, loser.trophies - 15);
    const payload = { matchId: match.id, winnerUid: winnerUid || '', reason, venueId: match.venueId };
    for (const uid of match.players) emitToUid(uid, 'pool:matchEnd', payload);
    for (const sid of match.spectators) {
      const s = io.sockets.sockets.get(sid);
      if (s) s.emit('pool:matchEnd', payload);
    }
    matches.delete(match.id);
  }

  function liveMatchesList() {
    return [...matches.values()]
      .filter((m) => m.status === 'playing')
      .map((m) => ({
        matchId: m.id,
        playerA: publicPlayer(m.players[0]),
        playerB: publicPlayer(m.players[1]),
        venueId: m.venueId,
        entryFee: m.entryFee,
        spectators: m.spectators.size,
      }));
  }

  function handleRequest(socket, data = {}) {
    const requestId = String(data.requestId || '');
    const kind = String(data.kind || '');
    const uid = uidOf(socket);
    const reply = (ok, payload) => {
      socket.emit('pool:response', { requestId, kind, ok, data: payload || null, error: ok ? null : (payload && payload.error) || 'failed' });
    };
    const needUser = () => {
      if (isGuest(socket)) { reply(false, { error: 'login-required' }); return null; }
      return userRecord(uid, data.name);
    };

    runWeeklyRelegationIfNeeded();

    switch (kind) {
      case 'events': {
        const now = new Date();
        const week = weekNumber(now);
        // REAL count, not a formula: players currently connected to
        // pool on this server (logged-in sockets + queued players).
        // At launch this is small, and that is honest — the client
        // never shows fabricated "players online".
        const onlineNow = uidToSocket.size + queue.length;
        const rotated = POOL_EVENTS.map((e, i) => ({
          ...e,
          playersOnline: onlineNow,
          endsIn: (3 + ((week + i) % 4)) + 'd ' + ((week * 7 + i * 3) % 20) + 'h',
        }));
        const me = uid ? users.get(uid) : null;
        return reply(true, { events: rotated, rushPoints: me ? me.rushPoints : 0 });
      }
      case 'spinState':
      case 'scratchState': {
        if (isGuest(socket)) return reply(false, { error: 'login-required' });
        withMinigameDoc(uid, async (doc, now) => minigameStatePayload(doc, now))
          .then((payload) => reply(true, payload))
          .catch((e) => {
            console.error('pool minigame state:', e && e.message ? e.message : e);
            reply(false, { error: 'store-failed' });
          });
        return;
      }
      case 'spin': {
        if (isGuest(socket)) return reply(false, { error: 'login-required' });
        // The only thing a client may say about a spin is that it is paying.
        // No segment, no amount and no counter is read from the request.
        const wantsPaid = data.paid === true;
        withMinigameDoc(uid, async (doc, now) => {
          const freeLeft = MINIGAME_FREE_SPINS_PER_DAY - doc.spinsUsed;
          let charged = 0;
          if (freeLeft > 0) {
            doc.spinsUsed += 1;
          } else if (doc.bankedSpins > 0) {
            doc.bankedSpins -= 1;
          } else if (wantsPaid) {
            charged = MINIGAME_PAID_SPIN_COINS;
          } else {
            return { refused: 'no-spins', state: minigameStatePayload(doc, now) };
          }
          const segment = weightedPick(MINIGAME_WHEEL);
          doc.netCoins += segment.coins - charged;
          if (segment.freeSpins) doc.bankedSpins += segment.freeSpins;
          return {
            segment: { id: segment.id, coins: segment.coins },
            awardedCoins: segment.coins,
            chargedCoins: charged,
            state: minigameStatePayload(doc, now),
          };
        }).then((out) => {
          if (out && out.refused) return reply(false, { error: out.refused, state: out.state });
          return reply(true, out);
        }).catch((e) => {
          console.error('pool spin:', e && e.message ? e.message : e);
          reply(false, { error: 'store-failed' });
        });
        return;
      }
      case 'scratch': {
        if (isGuest(socket)) return reply(false, { error: 'login-required' });
        // Same rule as the wheel: the client may only say it is paying.
        const wantsPaid = data.paid === true;
        withMinigameDoc(uid, async (doc, now) => {
          let charged = 0;
          if (doc.cardsUsed >= MINIGAME_FREE_CARDS_PER_DAY) {
            if (!wantsPaid) return { refused: 'no-cards', state: minigameStatePayload(doc, now) };
            charged = MINIGAME_PAID_CARD_COINS;
          } else {
            doc.cardsUsed += 1;
          }
          const winner = weightedPick(MINIGAME_SCRATCH);
          doc.netCoins += (winner.coins || 0) - charged;
          doc.netCash += winner.cash || 0;
          if (winner.freeSpins) doc.bankedSpins += winner.freeSpins;
          const tiles = buildScratchBoard(winner.id);
          return {
            tiles,
            chargedCoins: charged,
            // The tiles that paid. With one prize on a three-slot card that is
            // all of them, and saying so keeps the client from guessing.
            winningIndices: tiles.map((_, i) => i),
            prize: {
              id: winner.id,
              coins: winner.coins || 0,
              cash: winner.cash || 0,
              freeSpins: winner.freeSpins || 0,
            },
            state: minigameStatePayload(doc, now),
          };
        }).then((out) => {
          if (out && out.refused) return reply(false, { error: out.refused, state: out.state });
          return reply(true, out);
        }).catch((e) => {
          console.error('pool scratch:', e && e.message ? e.message : e);
          reply(false, { error: 'store-failed' });
        });
        return;
      }
      case 'venues':
        return reply(true, { venues: POOL_VENUES });
      case 'leaderboard': {
        const scope = String(data.scope || 'world');
        const rows = [...users.values()]
          .sort((a, b) => b.trophies - a.trophies)
          .slice(0, 20)
          .map((u, i) => ({
            rank: i + 1,
            uid: u.uid,
            name: u.name,
            trophies: u.trophies,
            country: u.country,
            clubName: u.clubId && clubs.get(u.clubId) ? clubs.get(u.clubId).name : '',
            isYou: u.uid === uid,
          }));
        return reply(true, {
          scope,
          rows,
          note: 'Live data from connected players — only players who have played online pool on this server appear here.',
        });
      }
      case 'friends': {
        const me = needUser();
        if (!me) return;
        const friends = [...me.friends].map((fid) => {
          const f = users.get(fid);
          const online = !!socketForUid(fid);
          return {
            uid: fid,
            name: f ? f.name : 'Player',
            trophies: f ? f.trophies : 0,
            status: online ? 'online' : (f && Date.now() - f.lastSeenMs < 24 * 3600 * 1000 ? 'recently' : 'offline'),
            lastSeenText: online ? '' : 'was recently online',
          };
        });
        const suggested = [...users.values()]
          .filter((u) => u.uid !== uid && !me.friends.has(u.uid))
          .sort((a, b) => b.trophies - a.trophies)
          .slice(0, 10)
          .map((u) => ({
            uid: u.uid,
            name: u.name,
            trophies: u.trophies,
            status: socketForUid(u.uid) ? 'online' : 'offline',
            lastSeenText: '',
            isSuggested: true,
          }));
        return reply(true, { friends, suggested, activity: activity.slice(0, 10).map((a) => a.text), requests: me.requests.map((r) => ({ id: r.id, fromUid: r.fromUid, fromName: r.fromName })) });
      }
      case 'searchUsers': {
        const q = String(data.query || '').trim().toLowerCase();
        if (!q) return reply(true, { users: [] });
        const found = [...users.values()]
          .filter((u) => u.name.toLowerCase().includes(q) || u.uid.toLowerCase().includes(q))
          .slice(0, 10)
          .map((u) => ({ uid: u.uid, name: u.name, trophies: u.trophies, status: socketForUid(u.uid) ? 'online' : 'offline' }));
        return reply(true, { users: found });
      }
      case 'inbox': {
        const me = needUser();
        if (!me) return;
        return reply(true, {
          gifts: me.inbox.map((g) => ({
            id: g.id,
            fromUid: g.fromUid,
            fromName: g.fromName,
            kind: g.kind,
            amount: g.amount,
            receivedText: g.receivedText,
            claimed: g.claimed,
          })),
        });
      }
      case 'clubs': {
        const list = [...clubs.values()].map((c) => clubPublic(c, uid));
        return reply(true, { clubs: list });
      }
      case 'myClub': {
        const me = needUser();
        if (!me) return;
        const club = me.clubId ? clubs.get(me.clubId) : null;
        if (!club) return reply(true, { club: null });
        return reply(true, {
          club: clubPublic(club, uid),
          relegated: club.relegatedWeek === lastRelegationWeek,
          chat: club.chat.slice(-50),
        });
      }
      case 'clubMembers': {
        const me = needUser();
        if (!me) return;
        const club = clubs.get(String(data.clubId || me.clubId || ''));
        if (!club) return reply(false, { error: 'club-not-found' });
        ensureLeader(club);
        const pageSize = Math.max(1, Math.min(50, isInt(data.pageSize) ? data.pageSize : 20));
        const page = Math.max(0, isInt(data.page) ? data.page : 0);
        const uids = [...club.members];
        const slice = uids.slice(page * pageSize, (page + 1) * pageSize);
        // Only what the member row draws: name, level, trophies, role, online.
        const members = slice.map((memberUid) => {
          const u = users.get(memberUid) || null;
          return {
            uid: memberUid,
            name: u ? u.name : '',
            level: u ? u.level : 0, // client-reported, display only
            trophies: u ? u.trophies : 0,
            role: club.roles.get(memberUid) || 'member',
            online: !!(u && u.status === 'online'),
          };
        });
        return reply(true, {
          clubId: club.id,
          members,
          page,
          pageSize,
          total: uids.length,
          hasMore: (page + 1) * pageSize < uids.length,
        });
      }
      case 'profile': {
        const me = needUser();
        if (!me) return;
        if (isInt(data.level)) me.level = Math.max(1, Math.min(999, data.level));
        return reply(true, { level: me.level, trophies: me.trophies });
      }
      case 'vip': {
        const me = needUser();
        if (!me) return;
        return reply(true, {
          points: me.vipPoints,
          level: vipLevelFor(me.vipPoints),
          multiplier: vipMultiplierFor(me.vipPoints),
        });
      }
      case 'cheers': {
        const me = needUser();
        if (!me) return;
        return reply(true, { received: me.cheersReceived, sent: me.cheersSent });
      }
      case 'vipAdd': {
        const me = needUser();
        if (!me) return;
        const points = isInt(data.points) ? Math.max(0, Math.min(100, data.points)) : 0;
        me.vipPoints += points;
        return reply(true, { points: me.vipPoints, level: vipLevelFor(me.vipPoints), multiplier: vipMultiplierFor(me.vipPoints) });
      }
      case 'giftSend': {
        const me = needUser();
        if (!me) return;
        const toUid = String(data.toUid || '');
        // Gift kind arrives as `giftKind` — `kind` is the envelope's
        // request kind ('giftSend'), see the client PoolOnlineService.
        const kind = String(data.giftKind || '');
        const target = users.get(toUid);
        if (!target) return reply(false, { error: 'user-not-found' });
        if (kind === 'coins') {
          // Free-coins gift: exactly 500, the video's free-gift amount.
          // Real-money kinds (cash) are never gifted server-side.
          if (data.amount !== 500) return reply(false, { error: 'bad-amount' });
        } else if (kind === 'request' || kind === 'spin' || kind === 'box') {
          // allowed, amount ignored
        } else {
          return reply(false, { error: 'bad-kind' });
        }
        const gift = {
          id: 'gift_' + crypto.randomBytes(6).toString('hex'),
          fromUid: uid,
          fromName: me.name,
          kind,
          amount: kind === 'coins' ? 500 : 0,
          receivedText: 'just now',
          claimed: false,
        };
        target.inbox.unshift(gift);
        if (target.inbox.length > 50) target.inbox.length = 50;
        emitToUid(toUid, 'pool:inboxUpdate', { gift: gift.id });
        return reply(true, { giftId: gift.id });
      }
      case 'giftClaim': {
        const me = needUser();
        if (!me) return;
        const gift = me.inbox.find((g) => g.id === String(data.giftId || ''));
        if (!gift) return reply(false, { error: 'gift-not-found' });
        if (gift.claimed) return reply(false, { error: 'already-claimed' });
        gift.claimed = true;
        // The CLIENT grants the coins/cash locally (trust boundary).
        return reply(true, { kind: gift.kind, amount: gift.amount });
      }
      case 'friendRequest': {
        const me = needUser();
        if (!me) return;
        const toUid = String(data.toUid || '');
        const target = users.get(toUid);
        if (!target) return reply(false, { error: 'user-not-found' });
        if (toUid === uid) return reply(false, { error: 'self' });
        if (me.friends.has(toUid)) return reply(false, { error: 'already-friends' });
        if (target.requests.some((r) => r.fromUid === uid)) {
          return reply(false, { error: 'already-sent' });
        }
        target.requests.push({ id: 'fr_' + crypto.randomBytes(6).toString('hex'), fromUid: uid, fromName: me.name });
        emitToUid(toUid, 'pool:inboxUpdate', { friendRequest: true });
        return reply(true, {});
      }
      case 'friendAccept': {
        const me = needUser();
        if (!me) return;
        // The friend-request id arrives as `friendRequestId` —
        // `requestId` is the envelope's id. The fallback covers a
        // stale client that sent the request id as `requestId`.
        const req = me.requests.find((r) => r.id === String(data.friendRequestId || data.requestId || ''));
        if (!req) return reply(false, { error: 'request-not-found' });
        me.requests = me.requests.filter((r) => r.id !== req.id);
        me.friends.add(req.fromUid);
        const other = users.get(req.fromUid);
        if (other) other.friends.add(uid);
        return reply(true, {});
      }
      case 'friendDecline': {
        const me = needUser();
        if (!me) return;
        const req = me.requests.find((r) => r.id === String(data.friendRequestId || data.requestId || ''));
        if (!req) return reply(false, { error: 'request-not-found' });
        me.requests = me.requests.filter((r) => r.id !== req.id);
        return reply(true, {});
      }
      case 'clubCreate': {
        const me = needUser();
        if (!me) return;
        if (me.clubId) return reply(false, { error: 'already-in-club' });
        const name = cleanName(data.name, '').slice(0, MAX_CLUB_NAME_LEN);
        if (name.length < 3) return reply(false, { error: 'bad-name' });
        const id = 'club_' + crypto.randomBytes(6).toString('hex');
        const club = {
          id,
          name,
          members: new Set([uid]),
          // Exactly one leader: whoever created it. Everyone after is a member.
          roles: new Map([[uid, 'leader']]),
          league: 'Bronze',
          questProgress: 0,
          questTarget: CLUB_QUEST_TARGET,
          chat: [],
          relegatedWeek: 0,
        };
        clubs.set(id, club);
        me.clubId = id;
        return reply(true, { club: clubPublic(club, uid) });
      }
      case 'clubJoin': {
        const me = needUser();
        if (!me) return;
        if (me.clubId) return reply(false, { error: 'already-in-club' });
        const club = clubs.get(String(data.clubId || ''));
        if (!club) return reply(false, { error: 'club-not-found' });
        if (club.members.size >= MAX_CLUB_MEMBERS) return reply(false, { error: 'club-full' });
        club.members.add(uid);
        club.roles.set(uid, 'member');
        me.clubId = club.id;
        return reply(true, { club: clubPublic(club, uid) });
      }
      case 'clubLeave': {
        const me = needUser();
        if (!me) return;
        const club = me.clubId ? clubs.get(me.clubId) : null;
        if (!club) return reply(false, { error: 'not-in-club' });
        const wasLeader = club.roles.get(uid) === 'leader';
        club.members.delete(uid);
        club.roles.delete(uid);
        me.clubId = '';
        if (club.members.size === 0) {
          clubs.delete(club.id);
          return reply(true, {});
        }
        // A club always has a leader: the longest-standing member takes over.
        if (wasLeader) {
          const next = club.members.values().next().value;
          if (next) club.roles.set(next, 'leader');
        }
        return reply(true, {});
      }
      default:
        return reply(false, { error: 'unknown-kind' });
    }
  }

  // -------------------------------------------------------------------------
  // Socket attach
  // -------------------------------------------------------------------------

  function attach(socket) {
    const uid = uidOf(socket);
    const guestId = uid || ('guest:' + socket.id);
    socketToUid.set(socket.id, guestId);
    if (uid) {
      uidToSocket.set(uid, socket);
      const u = userRecord(uid, socket.identity && socket.identity.name);
      u.status = 'online';
      u.lastSeenMs = Date.now();
    }

    socket.on('disconnect', () => {
      removeFromQueue(socket);
      socketToUid.delete(socket.id);
      if (uid) {
        if (uidToSocket.get(uid) === socket) uidToSocket.delete(uid);
        const u = users.get(uid);
        if (u) {
          u.status = 'offline';
          u.lastSeenMs = Date.now();
        }
        // Opponent left mid-match: the other player wins by forfeit.
        for (const match of [...matches.values()]) {
          if (match.players.includes(uid) && match.status === 'playing') {
            const other = match.players.find((p) => p !== uid);
            endMatch(match, other || '', 'opponent-left');
          }
          match.spectators.delete(socket.id);
        }
      } else {
        for (const match of matches.values()) match.spectators.delete(socket.id);
      }
    });

    // ---- Matchmaking ------------------------------------------------------
    socket.on('pool:joinQueue', (data = {}) => {
      try {
        removeFromQueue(socket);
        const entryFee = isInt(data.entryFee) ? data.entryFee : 0;
        const venueId = String(data.venueId || 'london');
        const venue = POOL_VENUES.find((v) => v.id === venueId);
        if (!venue || entryFee !== venue.entryFee) {
          return socket.emit('pool:queueUpdate', { position: 0, error: 'bad-venue-or-fee' });
        }
        // Guests cannot join entry-fee matchmaking: there is no wallet
        // to charge and no uid to record the match under. They may still
        // spectate, cheer and watch live matches.
        if (isGuest(socket)) {
          return socket.emit('pool:queueUpdate', { position: 0, error: 'login-required' });
        }
        const me = uid ? userRecord(uid, data.name) : null;
        if (me) {
          // Country (ISO code, sent by the client from the profile)
          // powers the live leaderboard's Country scope.
          const country = String(data.country || '').trim().slice(0, 2).toUpperCase();
          if (country) me.country = country;
        }
        if (me && me.trophies < venue.minTrophies) {
          return socket.emit('pool:queueUpdate', { position: 0, error: 'venue-locked' });
        }
        const entry = {
          socket,
          uid: guestId,
          name: cleanName(data.name, me ? me.name : 'Player'),
          entryFee,
          venueId,
          trophies: me ? me.trophies : 0,
          timer: null,
        };
        queue.push(entry);
        socket.emit('pool:queueUpdate', { position: queue.filter((e) => e.venueId === venueId && e.entryFee === entryFee).length, waiting: queue.length });
        if (tryMatch(entry)) return;
        entry.timer = setTimeout(() => {
          if (!queue.includes(entry)) return;
          leaveQueueEntry(entry);
          // HONEST AI FALLBACK: no fake human, just the timeout. The
          // client offers "Play vs AI instead" and labels the AI.
          socket.emit('pool:queueTimeout', { waitedMs: QUEUE_TIMEOUT_MS });
        }, QUEUE_TIMEOUT_MS);
      } catch (e) {
        console.error('pool:joinQueue error:', e && e.message ? e.message : e);
      }
    });

    socket.on('pool:leaveQueue', () => {
      try { removeFromQueue(socket); } catch (e) { /* ignore */ }
    });

    // ---- Shots ------------------------------------------------------------
    socket.on('pool:shot', (data = {}) => {
      try {
        const match = matches.get(String(data.matchId || ''));
        if (!match || match.status !== 'playing') return;
        if (!match.players.includes(guestId)) return;
        // TURN CHECK: only the player whose turn it is may shoot.
        if (match.turnUid !== guestId) return;
        const angle = typeof data.angle === 'number' ? data.angle : NaN;
        const power = typeof data.power === 'number' ? data.power : NaN;
        const spin = typeof data.spin === 'number' ? data.spin : NaN;
        if (!Number.isFinite(angle) || !Number.isFinite(power) || power < 0 || power > 1 || !Number.isFinite(spin) || spin < -1 || spin > 1) return;
        const balls = Array.isArray(data.ballPositions) ? data.ballPositions.slice(0, 16) : null;
        const events = Array.isArray(data.events) ? data.events.map(String).slice(0, 16) : null;
        if (!balls || !events) return;
        for (const b of balls) {
          if (!b || !isInt(b.id) || typeof b.x !== 'number' || typeof b.y !== 'number') return;
        }
        // CALL-POCKET (queue matches — same server rule as the room
        // game in partyGames.js): the client may send `calledPocket`
        // (pocket index 0-5), `pocketedIn` ({ballNumber: pocketIndex})
        // and `callPocketAllShots` with the shot. A missing call is
        // never punished (old clients never send one). A WRONG call
        // is enforced: the 8 in any pocket other than the called one
        // ends the match as a loss ('wrong-pocket'); any other ball
        // pocketed with nothing at all in the called pocket is a foul
        // ('wrong-pocket') when the variant is on. The queue carries
        // no match settings, so the variant flag travels per-shot —
        // the match screen sends the flag it plays under. The server
        // tracks no groups here, so it does not decide 8-ball wins;
        // the clients still report matchEnd as today.
        const cp = Number(data.calledPocket);
        const calledPocket = Number.isInteger(cp) && cp >= 0 && cp < 6 ? cp : null;
        const callAll = data.callPocketAllShots === true;
        const pocketedIn = {};
        if (data.pocketedIn && typeof data.pocketedIn === 'object') {
          for (const [k, v] of Object.entries(data.pocketedIn).slice(0, 16)) {
            const ball = Number(k);
            const pocket = Number(v);
            if (Number.isInteger(ball) && ball >= 0 && ball <= 15 && Number.isInteger(pocket) && pocket >= 0 && pocket < 6) pocketedIn[ball] = pocket;
          }
        }
        const pocketedIds = balls.filter((b) => b.potted === true).map((b) => b.id);        const eightPocket = pocketedIn[8] !== undefined ? pocketedIn[8] : null;
        let foul = String(data.foul || '');
        let eightWrongPocket = false;
        if (calledPocket !== null && eightPocket !== null) {
          if (calledPocket !== eightPocket) eightWrongPocket = true;
        } else if (calledPocket !== null && callAll && pocketedIds.length > 0 && !foul) {
          // Non-8 shot under the variant: the called pocket must have
          // received at least one ball (the 8 is handled above).
          const inCalled = pocketedIds.some((id) => id !== 8 && pocketedIn[id] === calledPocket);
          const onlyEight = pocketedIds.length === 1 && pocketedIds[0] === 8;
          if (!inCalled && !onlyEight) foul = 'wrong-pocket';
        }
        // Real 8-ball turn rule: the shooter keeps the table only when
        // they report a legal pot of one of their own balls. This path
        // does not track groups (the shooter's device runs the physics
        // and the rules — see the trust model), so the ruling travels
        // with the shot: the server applies it to its own turn check and
        // relays it so both clients agree. The one thing the server can
        // check for itself is that something actually dropped: a shot
        // with no potted ball and no foul can never keep the turn.
        const pottedSomething = pocketedIds.some((id) => id !== 8);
        const continues =
          data.continues === true &&
          !foul &&
          !eightWrongPocket &&
          pottedSomething;
        const packet = {
          matchId: match.id,
          fromUid: guestId,
          angle,
          power,
          spin,
          ballPositions: balls,
          events,
          foul,
          calledPocket,
          pocketedIn,
          callPocketAllShots: callAll,
          // Turn ruling, decided before the relay so both clients and
          // the server's turn check agree: the shooter keeps the table
          // only when they say they potted one of their own legally.
          continues,
        };
        const otherUid = match.players.find((u) => u !== guestId);
        if (otherUid) emitToUid(otherUid, 'pool:shot', packet);
        for (const sid of match.spectators) {
          const s = io.sockets.sockets.get(sid);
          if (s && s !== socket) s.emit('pool:spectateShot', packet);
        }
        // Next turn: the shooter keeps it on a legal pot of their own
        // ball (the real 8-ball rule), otherwise it goes to the
        // opponent. A wrong-pocket 8 ends the match instead — the
        // shooter loses immediately.
        if (eightWrongPocket) {
          endMatch(match, otherUid || '', 'wrong-pocket');
          return;
        }
        match.turnUid = continues ? guestId : (otherUid || match.turnUid);
      } catch (e) {
        console.error('pool:shot error:', e && e.message ? e.message : e);
      }
    });

    socket.on('pool:matchEnd', (data = {}) => {
      try {
        const match = matches.get(String(data.matchId || ''));
        if (!match || !match.players.includes(guestId)) return;
        endMatch(match, String(data.winnerUid || ''), String(data.reason || 'finished'));
      } catch (e) { /* ignore */ }
    });

    // ---- Presence + challenges --------------------------------------------
    socket.on('pool:presence', (data = {}) => {
      try {
        if (!uid) return;
        const u = users.get(uid);
        if (!u) return;
        const status = String(data.status || 'online');
        u.status = ['online', 'away', 'offline'].includes(status) ? status : 'online';
        u.lastSeenMs = Date.now();
        for (const fid of u.friends) {
          emitToUid(fid, 'pool:presenceUpdate', { uid, name: u.name, status: u.status, lastSeenMs: u.lastSeenMs });
        }
      } catch (e) { /* ignore */ }
    });

    socket.on('pool:challenge', (data = {}) => {
      try {
        if (isGuest(socket)) return socket.emit('pool:challengeReceived', { error: 'login-required' });
        const toUid = String(data.toUid || '');
        const targetSocket = socketForUid(toUid);
        if (!targetSocket) return socket.emit('pool:challengeReceived', { error: 'user-offline' });
        const venue = POOL_VENUES.find((v) => v.id === String(data.venueId || 'london')) || POOL_VENUES[0];
        const challengeId = 'ch_' + crypto.randomBytes(6).toString('hex');
        challenges.set(challengeId, {
          id: challengeId,
          fromUid: uid,
          toUid,
          venueId: venue.id,
          entryFee: venue.entryFee,
        });
        const me = users.get(uid);
        targetSocket.emit('pool:challengeReceived', {
          challengeId,
          fromUid: uid,
          fromName: me ? me.name : 'Player',
          venueId: venue.id,
          entryFee: venue.entryFee,
        });
      } catch (e) { /* ignore */ }
    });

    socket.on('pool:challengeRespond', (data = {}) => {
      try {
        const ch = challenges.get(String(data.challengeId || ''));
        if (!ch || ch.toUid !== uid) return;
        challenges.delete(ch.id);
        if (data.accept !== true) {
          emitToUid(ch.fromUid, 'pool:challengeAccepted', { challengeId: ch.id, accepted: false });
          return;
        }
        const matchId = 'pool_' + crypto.randomBytes(6).toString('hex');
        const match = {
          id: matchId,
          players: [ch.fromUid, ch.toUid],
          venueId: ch.venueId,
          entryFee: ch.entryFee,
          pot: ch.entryFee * 2,
          turnUid: ch.fromUid,
          spectators: new Set(),
          status: 'playing',
        };
        matches.set(matchId, match);
        const payload = {
          challengeId: ch.id,
          accepted: true,
          matchId,
          opponent: publicPlayer(ch.fromUid),
          entryFee: match.entryFee,
          pot: match.pot,
          venueId: match.venueId,
          yourSeat: 1,
          isAi: false,
        };
        emitToUid(ch.toUid, 'pool:challengeAccepted', payload);
        emitToUid(ch.fromUid, 'pool:matched', {
          matchId,
          opponent: publicPlayer(ch.toUid),
          entryFee: match.entryFee,
          pot: match.pot,
          venueId: match.venueId,
          yourSeat: 0,
          isAi: false,
        });
      } catch (e) { /* ignore */ }
    });

    // ---- Cheering -----------------------------------------------------------
    socket.on('pool:cheer', (data = {}) => {
      try {
        const match = data.matchId ? matches.get(String(data.matchId)) : null;
        const targetUid = data.toUid ? String(data.toUid) : (match ? match.players.find((u) => u !== guestId) : '');
        if (uid) {
          const me = users.get(uid);
          if (me) me.cheersSent += 1;
        }
        if (targetUid && users.get(targetUid)) users.get(targetUid).cheersReceived += 1;
        const payload = {
          fromUid: guestId,
          fromName: uid && users.get(uid) ? users.get(uid).name : 'Guest',
          matchId: match ? match.id : '',
        };
        if (match) {
          for (const p of match.players) emitToUid(p, 'pool:cheered', payload);
          for (const sid of match.spectators) {
            const s = io.sockets.sockets.get(sid);
            if (s) s.emit('pool:cheered', payload);
          }
        } else if (targetUid) {
          emitToUid(targetUid, 'pool:cheered', payload);
        }
      } catch (e) { /* ignore */ }
    });

    // ---- Spectating ---------------------------------------------------------
    socket.on('pool:liveMatches', () => {
      try {
        socket.emit('pool:liveMatches', { matches: liveMatchesList() });
      } catch (e) { /* ignore */ }
    });

    socket.on('pool:spectate', (data = {}) => {
      try {
        const match = matches.get(String(data.matchId || ''));
        if (!match) return socket.emit('pool:liveMatches', { matches: liveMatchesList() });
        match.spectators.add(socket.id);
        socket.emit('pool:spectateJoined', { matchId: match.id, spectators: match.spectators.size });
      } catch (e) { /* ignore */ }
    });

    socket.on('pool:stopSpectate', (data = {}) => {
      try {
        const match = matches.get(String(data.matchId || ''));
        if (match) match.spectators.delete(socket.id);
      } catch (e) { /* ignore */ }
    });

    // ---- In-match chat ------------------------------------------------------
    socket.on('pool:chat', (data = {}) => {
      try {
        const match = matches.get(String(data.matchId || ''));
        if (!match) return;
        const isPlayer = match.players.includes(guestId);
        const isSpectator = match.spectators.has(socket.id);
        if (!isPlayer && !isSpectator) return;
        const phrase = String(data.phrase || '').trim().slice(0, MAX_CHAT_LEN);
        if (!phrase) return;
        const payload = {
          matchId: match.id,
          fromUid: guestId,
          fromName: uid && users.get(uid) ? users.get(uid).name : 'Guest',
          phrase,
        };
        for (const p of match.players) {
          if (p !== guestId) emitToUid(p, 'pool:chat', payload);
        }
        for (const sid of match.spectators) {
          const s = io.sockets.sockets.get(sid);
          if (s && s !== socket) s.emit('pool:chat', payload);
        }
      } catch (e) { /* ignore */ }
    });

    // ---- Club chat ------------------------------------------------------------
    socket.on('pool:clubChat', (data = {}) => {
      try {
        if (isGuest(socket)) return;
        const me = users.get(uid);
        const club = me && me.clubId ? clubs.get(me.clubId) : null;
        if (!club || club.id !== String(data.clubId || '')) return;
        const text = String(data.text || '').trim().slice(0, MAX_CHAT_LEN);
        if (!text) return;
        const msg = { fromUid: uid, fromName: me.name, text, at: Date.now() };
        club.chat.push(msg);
        if (club.chat.length > 100) club.chat.shift();
        const payload = { clubId: club.id, ...msg };
        for (const memberUid of club.members) {
          if (memberUid !== uid) emitToUid(memberUid, 'pool:clubMessage', payload);
        }
        socket.emit('pool:clubMessage', payload);
      } catch (e) { /* ignore */ }
    });

    // ---- Request / response ---------------------------------------------------
    socket.on('pool:request', (data = {}) => {
      try {
        handleRequest(socket, data);
      } catch (e) {
        console.error('pool:request error:', e && e.message ? e.message : e);
        socket.emit('pool:response', {
          requestId: String((data && data.requestId) || ''),
          kind: String((data && data.kind) || ''),
          ok: false,
          data: null,
          error: 'internal',
        });
      }
    });
  }

  return { attach };
}

createPoolOnline.POOL_VENUES = POOL_VENUES;
createPoolOnline.POOL_EVENTS = POOL_EVENTS;
createPoolOnline.QUEUE_TIMEOUT_MS = QUEUE_TIMEOUT_MS;

module.exports = createPoolOnline;
