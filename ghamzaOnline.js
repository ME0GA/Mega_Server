'use strict';

// Ghamza (غمزة) online room state, owned by the server.
//
// The online version of the pass-the-phone game on main
// (lib/ghamza/ghamza_engine.dart): the server deals, validates every wink
// and accusation, owns the round clock, and decides the winner. Clients
// only send intents over the socket (ghamzaSync / ghamzaWink / ghamzaUndo /
// ghamzaAccuseStart / ghamzaAccusePick / ghamzaAccuseCancel / ghamzaLeave /
// ghamzaRematch, see attach) and render the per-viewer state the server
// broadcasts.
//
// Rules are copied from GhamzaGame on purpose, including the reference
// voting the live build plays by:
//  * 4 to 16 players; the killer count is capped by the table size
//    (4-5: 1, 6-8: 2, 9-10: 3, 11-12: 4, 13-16: 5) and the
//    host picks the cap or the one below it — never fewer, so a big
//    table never ends up with a single killer and a long, boring round;
//  * roles are secret and only ever travel to their own owner: state()
//    sends myRole and (for a killer) the fellow killers' names, never
//    anyone else's role — the killer names only travel once the round is
//    finished;
//  * the killer kills by winking, but online the wink is a real eye
//    movement no server can see: the winked player reports it themself
//    with "أنا خرجت" (ghamzaWink). A killer is never the winked player,
//    exactly like the engine's wink() refuses a killer;
//  * exactly two players accuse together and point at the same time:
//    both name a killer and the innocents win there and then, even when
//    another killer is still at the table; both name an innocent, or
//    point at two different people, and both accusers are out while the
//    round goes on. There is no count to three (room message 5133);
//  * the innocents win when every killer is out; the killers win once the
//    innocents still in are no more than the killers still in;
//  * the round clock is a host setting (5 / 10 / 15 / 20 minutes, or off,
//    default 10). The server owns it: the timer fires timeUp here, the
//    client clock is display only, and a late tick never overwrites a
//    catch that landed first.
//
// An accusation is a two-step exchange because the two accusers hold
// different phones: the first accuser names the second (ghamzaAccuseStart),
// then each of them picks a target on their own phone (ghamzaAccusePick).
// The server resolves the moment both picks are in. A pending accusation
// expires after 30s without a penalty, and either accuser can cancel it.

const MIN_PLAYERS = 4;
const MAX_PLAYERS = 16;
const ACCUSATION_TIMEOUT_MS = 30 * 1000;

function maxKillersFor(players) {
  if (players <= 5) return 1;
  if (players <= 8) return 2;
  if (players <= 10) return 3;
  if (players <= 12) return 4;
  return 5;
}

function shuffle(list) {
  for (let i = list.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = list[i];
    list[i] = list[j];
    list[j] = tmp;
  }
  return list;
}

function createGhamzaOnline(io, options = {}) {
  const rooms = new Map();
  const expiresAt48h = () => new Date(Date.now() + 48 * 60 * 60 * 1000);
  // Finished / abandoned rooms stay in memory for 48h so a late client can
  // still read the final state, then drop out of the map. The timer never
  // keeps the process alive (unref) and never touches Firestore.
  const expiryTimers = new Map();
  // Disconnect grace: a socket that drops gets 60s to come back (same grace
  // as chess and UNO) before the seat is resigned. Keyed by uid when the
  // player has one, so a reconnect rebinds the seat and cancels the timer.
  const disconnectTimers = new Map();
  const DISCONNECT_GRACE_MS = 60 * 1000;

  function clearExpiry(roomCode) {
    const code = String(roomCode || '').trim();
    const t = expiryTimers.get(code);
    if (t) {
      clearTimeout(t);
      expiryTimers.delete(code);
    }
  }

  function scheduleExpiry(room) {
    clearExpiry(room.roomCode);
    const t = setTimeout(() => {
      if (rooms.get(room.roomCode) === room) rooms.delete(room.roomCode);
    }, 48 * 60 * 60 * 1000);
    if (t.unref) t.unref();
    expiryTimers.set(room.roomCode, t);
  }

  function clearClock(room) {
    if (room.clockTimer) {
      clearTimeout(room.clockTimer);
      room.clockTimer = null;
    }
  }

  function clearAccusationTimer(room) {
    if (room.accusationTimer) {
      clearTimeout(room.accusationTimer);
      room.accusationTimer = null;
    }
  }

  function roomOf(roomCode) {
    return rooms.get(String(roomCode || '').trim()) || null;
  }

  function findPlayer(room, playerId) {
    return room.players.find((p) => p.key === playerId) || null;
  }

  function alivePlayers(room) {
    return room.players.filter((p) => !p.isOut && !p.gone);
  }

  function aliveKillers(room) {
    return room.players.filter((p) => !p.isOut && !p.gone && p.role === 'killer');
  }

  function aliveInnocents(room) {
    return room.players.filter((p) => !p.isOut && !p.gone && p.role === 'innocent');
  }

  // The engine's _settle(), same order: every killer out is the innocents'
  // win; once the innocents are no more than the killers still in play,
  // the killers win. A finished game stays finished.
  function settle(room) {
    if (room.status !== 'playing') return;
    if (aliveKillers(room).length === 0) {
      finish(room, 'innocentsWin');
      return;
    }
    if (aliveInnocents(room).length <= aliveKillers(room).length) {
      finish(room, 'killersWin');
      return;
    }
  }

  function finish(room, outcome) {
    if (room.status !== 'playing') return;
    clearClock(room);
    clearAccusationTimer(room);
    room.pendingAccusation = null;
    room.status = 'finished';
    room.outcome = outcome;
    room.updatedAt = new Date();
    room.expires_at = expiresAt48h();
    scheduleExpiry(room);
  }

  // Mirrors the client's deal: 4..16 seats, unique names, killer count
  // is the cap or the one below it (never fewer — see maxKillersFor).
  // Seats keep the verified Firebase uid (when the player
  // has one) so a reconnect can rebind the seat to the new socket id;
  // guests keep only their socket id and cannot rebind after a reconnect.
  // options: { killerCount, roundMinutes } — roundMinutes null means the
  // clock is off; anything outside 5/10/15/20 falls back to the 10-minute
  // default, so a stale or hand-made client cannot smuggle a weird clock.
  function start(roomCode, players, opts = {}) {
    const code = String(roomCode || '').trim();
    if (!code) return { error: 'no room' };
    const existing = rooms.get(code);
    if (existing && existing.status === 'playing') {
      return { error: 'already playing' };
    }
    const seats = (players || [])
      .map((p) => {
        const socketId = String(p.id || '');
        const uid = String(p.uid || p.firebaseUid || '');
        return {
          key: uid || socketId,
          socketId,
          uid,
          name: String(p.name || '').trim().slice(0, 30) || 'Player',
          role: 'innocent',
          isOut: false,
          exit: null,
          gone: false,
        };
      })
      .filter((s) => s.key);
    if (seats.length < MIN_PLAYERS) return { error: 'need four players' };
    if (seats.length > MAX_PLAYERS) return { error: 'too many players' };
    if (new Set(seats.map((s) => s.key)).size !== seats.length) {
      return { error: 'duplicate player' };
    }
    const names = seats.map((s) => s.name.toLowerCase());
    if (new Set(names).size !== names.length) {
      return { error: 'duplicate name' };
    }
    const cap = maxKillersFor(seats.length);
    // The host picks the cap or the one below it only — a stale client
    // asking for fewer killers gets refused, never a long boring round.
    const minKillers = Math.max(1, cap - 1);
    let killerCount = Number(opts.killerCount);
    if (!Number.isFinite(killerCount)) killerCount = cap;
    killerCount = Math.floor(killerCount);
    if (killerCount < minKillers || killerCount > cap) {
      return { error: 'bad killer count' };
    }
    let roundMinutes = opts.roundMinutes === null ? null : Number(opts.roundMinutes);
    if (roundMinutes !== null &&
        ![5, 10, 15, 20].includes(roundMinutes)) {
      roundMinutes = 10;
    }
    clearExpiry(code);

    const order = shuffle(seats.map((s) => s.key));
    for (let i = 0; i < killerCount; i++) {
      findPlayer({ players: seats }, order[i]).role = 'killer';
    }

    const room = {
      roomCode: code,
      gameType: 'Ghamza',
      status: 'playing',
      outcome: null,
      players: seats,
      playerOrder: seats.map((s) => s.key),
      killerCount,
      roundLimitMinutes: roundMinutes,
      startedAtMs: Date.now(),
      clockTimer: null,
      pendingAccusation: null,
      accusationTimer: null,
      lastEvent: { id: 1, type: 'started' },
      lastEventId: 1,
      outOrder: [],
      createdAt: new Date(),
      updatedAt: new Date(),
      expires_at: expiresAt48h(),
    };
    rooms.set(code, room);

    // The server owns the round clock: when it runs out the killers win.
    // A late tick never overwrites a catch — finish() refuses a game that
    // is already decided, and the timer is cleared the moment the round
    // ends any other way.
    if (roundMinutes !== null) {
      const t = setTimeout(() => {
        const current = roomOf(code);
        if (!current || current !== room || current.status !== 'playing') {
          return;
        }
        current.lastEvent = {
          id: ++current.lastEventId,
          type: 'timeUp',
        };
        finish(current, 'timeUp');
        broadcast(current);
      }, roundMinutes * 60 * 1000);
      if (t.unref) t.unref();
      room.clockTimer = t;
    }
    return { ok: true, room: state(room) };
  }

  // What the room looks like to one viewer. Roles are private: a player
  // sees only their own role, and a killer also sees the fellow killers'
  // names (killers know each other). Nobody sees another player's role
  // until the round is finished, when the killer names travel to everyone.
  // A pending accusation shows who is accusing and who has picked — never
  // the targets, and each accuser sees only their own pick.
  function state(room, viewerId) {
    if (!room) return null;
    const viewer = viewerId ? findPlayer(room, viewerId) : null;
    const myRole = viewer && !viewer.gone ? viewer.role : null;
    const finished = room.status !== 'playing';
    const killers = room.players.filter((p) => p.role === 'killer');
    const remainingMs =
      room.roundLimitMinutes === null || room.status !== 'playing'
        ? null
        : Math.max(
            0,
            room.startedAtMs + room.roundLimitMinutes * 60 * 1000 - Date.now(),
          );
    let pending = null;
    if (room.pendingAccusation) {
      const pa = room.pendingAccusation;
      const first = findPlayer(room, pa.firstAccuserKey);
      const second = findPlayer(room, pa.secondAccuserKey);
      const iAmFirst = viewerId === pa.firstAccuserKey;
      const iAmSecond = viewerId === pa.secondAccuserKey;
      pending = {
        firstAccuserKey: pa.firstAccuserKey,
        secondAccuserKey: pa.secondAccuserKey,
        firstAccuserName: first ? first.name : '',
        secondAccuserName: second ? second.name : '',
        firstPicked: pa.firstTargetKey !== null,
        secondPicked: pa.secondTargetKey !== null,
        // My own pick only; the other accuser's target stays secret until
        // the server resolves.
        myPick: iAmFirst
          ? pa.firstTargetKey
          : iAmSecond
          ? pa.secondTargetKey
          : null,
        expiresAtMs: pa.expiresAtMs,
      };
    }
    return {
      roomCode: room.roomCode,
      gameType: room.gameType,
      status: room.status,
      outcome: room.outcome,
      killerCount: room.killerCount,
      roundLimitMinutes: room.roundLimitMinutes,
      remainingMs,
      playerOrder: room.playerOrder.slice(),
      players: room.players.map((p) => ({
        key: p.key,
        uid: p.uid,
        name: p.name,
        gone: p.gone,
        isOut: p.isOut,
        exit: p.exit,
      })),
      aliveCount: alivePlayers(room).length,
      // Private: only the viewer themself. Out players still know the
      // role they played; a player who left (gone) gets nothing back.
      myRole,
      fellowKillers:
        myRole === 'killer'
          ? killers
              .filter((p) => p.key !== viewerId)
              .map((p) => p.name)
          : [],
      // Public only once the round is finished.
      killerNames: finished ? killers.map((p) => p.name) : [],
      caughtKillerNames: finished
        ? killers.filter((p) => p.exit === 'caught').map((p) => p.name)
        : [],
      thrownOutNames: finished
        ? room.players.filter((p) => p.exit === 'thrownOut').map((p) => p.name)
        : [],
      leftNames: finished
        ? room.players.filter((p) => p.exit === 'left').map((p) => p.name)
        : [],
      pendingAccusation: pending,
      lastEvent: room.lastEvent,
      updatedAt: room.updatedAt,
      expires_at: room.expires_at,
    };
  }

  function noteEvent(room, type, extra = {}) {
    room.lastEvent = { id: ++room.lastEventId, type, ...extra };
  }

  function markOut(room, player, exit) {
    player.isOut = true;
    player.exit = exit;
    room.outOrder.push(player.key);
  }

  // The winked player reports themself ("أنا خرجت"). The server never
  // trusts a killer to report someone else: only the player's own seat
  // can wink themself out, and a killer is never the winked player.
  function wink(roomCode, playerId) {
    const room = roomOf(roomCode);
    if (!room || room.status !== 'playing') return { error: 'not playing' };
    const player = findPlayer(room, playerId);
    if (!player || player.gone) return { error: 'not in room' };
    if (player.isOut) return { error: 'already out' };
    if (player.role === 'killer') return { error: 'a killer cannot be winked' };
    markOut(room, player, 'winked');
    noteEvent(room, 'winked', { id: player.key, name: player.name });
    room.updatedAt = new Date();
    room.expires_at = expiresAt48h();
    settle(room);
    return { ok: true, room: state(room, playerId) };
  }

  // Undo for a mistap on "أنا خرجت": only the player who just went out
  // by a wink, only while the round is still running. An accusation that
  // threw players out is decided by the vote and stays decided — the
  // pass-the-phone undo covers the same mistap, and nothing else.
  function undo(roomCode, playerId) {
    const room = roomOf(roomCode);
    if (!room || room.status !== 'playing') return { error: 'not playing' };
    if (room.outOrder.length === 0) return { error: 'nothing to undo' };
    const lastId = room.outOrder[room.outOrder.length - 1];
    if (lastId !== playerId) return { error: 'not your exit to undo' };
    const player = findPlayer(room, playerId);
    if (!player || player.exit !== 'winked') {
      return { error: 'only a wink can be undone' };
    }
    room.outOrder.pop();
    player.isOut = false;
    player.exit = null;
    noteEvent(room, 'undone', { id: player.key, name: player.name });
    room.updatedAt = new Date();
    room.expires_at = expiresAt48h();
    return { ok: true, room: state(room, playerId) };
  }

  // Step 1 of an accusation: the first accuser names the second. Both
  // must be alive; only one accusation can be pending in a room.
  function accuseStart(roomCode, playerId, coAccuserKey) {
    const room = roomOf(roomCode);
    if (!room || room.status !== 'playing') return { error: 'not playing' };
    if (room.pendingAccusation) {
      return { error: 'accusation in progress' };
    }
    const first = findPlayer(room, playerId);
    if (!first || first.gone || first.isOut) {
      return { error: 'not in game' };
    }
    const second = findPlayer(room, String(coAccuserKey || ''));
    if (!second || second.gone || second.isOut) {
      return { error: 'co-accuser not in game' };
    }
    if (second.key === playerId) {
      return { error: 'an accusation needs two different players' };
    }
    const expiresAtMs = Date.now() + ACCUSATION_TIMEOUT_MS;
    room.pendingAccusation = {
      firstAccuserKey: playerId,
      secondAccuserKey: second.key,
      firstTargetKey: null,
      secondTargetKey: null,
      expiresAtMs,
    };
    const t = setTimeout(() => {
      const current = roomOf(roomCode);
      if (!current || current !== room || !current.pendingAccusation) return;
      current.pendingAccusation = null;
      current.accusationTimer = null;
      noteEvent(current, 'accusationExpired');
      current.updatedAt = new Date();
      broadcast(current);
    }, ACCUSATION_TIMEOUT_MS);
    if (t.unref) t.unref();
    room.accusationTimer = t;
    room.updatedAt = new Date();
    room.expires_at = expiresAt48h();
    return { ok: true, room: state(room, playerId) };
  }

  // Step 2: each accuser picks a target on their own phone. The server
  // resolves the moment both picks are in, with the engine's rules: both
  // on a killer and the innocents win there and then; both on an innocent,
  // or on two different people, and both accusers are out.
  function accusePick(roomCode, playerId, targetKey) {
    const room = roomOf(roomCode);
    if (!room || room.status !== 'playing') return { error: 'not playing' };
    const pa = room.pendingAccusation;
    if (!pa) return { error: 'no accusation pending' };
    const isFirst = pa.firstAccuserKey === playerId;
    const isSecond = pa.secondAccuserKey === playerId;
    if (!isFirst && !isSecond) return { error: 'not an accuser' };
    if (isFirst && pa.firstTargetKey !== null) {
      return { error: 'already picked' };
    }
    if (isSecond && pa.secondTargetKey !== null) {
      return { error: 'already picked' };
    }
    const target = findPlayer(room, String(targetKey || ''));
    if (!target || target.gone || target.isOut) {
      return { error: 'target not in game' };
    }
    if (isFirst) pa.firstTargetKey = target.key;
    else pa.secondTargetKey = target.key;
    room.updatedAt = new Date();
    if (pa.firstTargetKey === null || pa.secondTargetKey === null) {
      return { ok: true, waiting: true, room: state(room, playerId) };
    }

    clearAccusationTimer(room);
    room.pendingAccusation = null;
    const first = findPlayer(room, pa.firstAccuserKey);
    const second = findPlayer(room, pa.secondAccuserKey);
    const firstTarget = findPlayer(room, pa.firstTargetKey);
    const secondTarget = findPlayer(room, pa.secondTargetKey);

    if (pa.firstTargetKey === pa.secondTargetKey && firstTarget.role === 'killer') {
      // The reference ends the round the moment the two voters name a
      // killer: the innocents win even when another killer is still at
      // the table.
      markOut(room, firstTarget, 'caught');
      noteEvent(room, 'accusation', {
        kind: 'caught',
        firstTargetKey: pa.firstTargetKey,
        secondTargetKey: pa.secondTargetKey,
        outKeys: [firstTarget.key],
        targetName: firstTarget.name,
      });
      room.updatedAt = new Date();
      room.expires_at = expiresAt48h();
      finish(room, 'innocentsWin');
      return { ok: true, room: state(room, playerId) };
    }

    const kind =
      pa.firstTargetKey === pa.secondTargetKey ? 'wrongTarget' : 'disagreement';
    const outKeys = [first.key, second.key];
    markOut(room, first, 'thrownOut');
    markOut(room, second, 'thrownOut');
    noteEvent(room, 'accusation', {
      kind,
      firstTargetKey: pa.firstTargetKey,
      secondTargetKey: pa.secondTargetKey,
      outKeys,
      targetName: firstTarget.name,
    });
    room.updatedAt = new Date();
    room.expires_at = expiresAt48h();
    settle(room);
    return { ok: true, room: state(room, playerId) };
  }

  // Either accuser can call the accusation off before both picks are in.
  function accuseCancel(roomCode, playerId) {
    const room = roomOf(roomCode);
    if (!room || room.status !== 'playing') return { error: 'not playing' };
    const pa = room.pendingAccusation;
    if (!pa) return { error: 'no accusation pending' };
    if (pa.firstAccuserKey !== playerId && pa.secondAccuserKey !== playerId) {
      return { error: 'not an accuser' };
    }
    clearAccusationTimer(room);
    room.pendingAccusation = null;
    noteEvent(room, 'accusationCancelled');
    room.updatedAt = new Date();
    return { ok: true, room: state(room, playerId) };
  }

  // Leaving mid-game is a resignation and the server does all of it: drop
  // the player, settle the table, and end the game with a reason when
  // nobody is left. No client has to be trusted to finish the job.
  function leave(roomCode, playerId, reason) {
    const room = roomOf(roomCode);
    if (!room) return { error: 'no room' };
    const player = findPlayer(room, playerId);
    if (!player) return { error: 'not in room' };
    if (player.gone) return { ok: true, room: state(room) };

    // A finished game stays finished: leaving after the win only drops the
    // seat, it must not rewrite the result.
    if (room.status === 'finished' || room.status === 'abandoned') {
      player.gone = true;
      room.updatedAt = new Date();
      return { ok: true, ended: true, room: state(room) };
    }

    player.gone = true;
    if (!player.isOut) markOut(room, player, 'left');
    noteEvent(room, 'left', {
      id: player.key,
      name: player.name,
      reason: reason || 'left',
    });
    room.updatedAt = new Date();
    room.expires_at = expiresAt48h();

    if (alivePlayers(room).length === 0) {
      clearClock(room);
      clearAccusationTimer(room);
      room.pendingAccusation = null;
      room.status = 'abandoned';
      room.abandonReason = reason || 'left';
      scheduleExpiry(room);
      return { ok: true, ended: true, room: state(room) };
    }
    settle(room);
    return { ok: true, ended: room.status !== 'playing', room: state(room) };
  }

  function clear(roomCode) {
    const room = roomOf(roomCode);
    if (room) {
      clearClock(room);
      clearAccusationTimer(room);
    }
    rooms.delete(String(roomCode || '').trim());
  }

  function hasRoom(roomCode) {
    return rooms.has(String(roomCode || '').trim());
  }

  // Which seat this socket is: the verified Firebase uid when the socket
  // has one (same source UNO and chess use), else the live socket id. The
  // client never sends its own uid in these events — the socket's verified
  // identity is the only thing trusted.
  function seatOf(room, socket) {
    const uid =
      socket && socket.identity && socket.identity.uid
        ? String(socket.identity.uid)
        : '';
    if (uid) {
      const byUid = room.players.find((p) => p.uid === uid);
      if (byUid) return byUid;
    }
    return room.players.find((p) => p.socketId === socket.id) || null;
  }

  // A reconnect gives the socket a new id: move the seat onto it and cancel
  // any pending disconnect-resign for that player.
  function rebindSeat(room, seat, socket) {
    if (seat.socketId !== socket.id) seat.socketId = socket.id;
    const key = room.roomCode + ':' + seat.key;
    const t = disconnectTimers.get(key);
    if (t) {
      clearTimeout(t);
      disconnectTimers.delete(key);
    }
  }

  // Roles are private: every seated socket gets its own view of the room,
  // never a room-wide broadcast (io.to(code) would hand every client every
  // role, which is exactly the hole the per-viewer state closes).
  function broadcast(room) {
    for (const p of room.players) {
      if (p.gone) continue;
      io.to(p.socketId).emit('ghamzaState', state(room, p.key));
    }
  }

  // Explicit leave from a still-connected socket (server.js leaveRoom):
  // resign now and tell the rest of the room.
  function leaveRoom(socket, roomCode) {
    const room = roomOf(roomCode);
    if (!room) return;
    const seat = seatOf(room, socket);
    if (!seat || seat.gone) return;
    leave(roomCode, seat.key, 'left');
    broadcast(room);
  }

  // A dropped socket gets the same 60s grace as chess and UNO: the seat is
  // only resigned if the player has not re-synced by then (ghamzaSync
  // cancels the timer through rebindSeat). Finished / abandoned rooms are
  // untouched.
  function disconnect(socket) {
    for (const room of rooms.values()) {
      if (room.status !== 'playing') continue;
      const seat = seatOf(room, socket);
      if (!seat || seat.gone) continue;
      const key = room.roomCode + ':' + seat.key;
      if (disconnectTimers.has(key)) continue;
      const seatKey = seat.key;
      const t = setTimeout(() => {
        disconnectTimers.delete(key);
        const current = roomOf(room.roomCode);
        if (!current || current !== room || current.status !== 'playing') {
          return;
        }
        const still = findPlayer(room, seatKey);
        if (!still || still.gone) return;
        leave(room.roomCode, seatKey, 'disconnected');
        broadcast(room);
      }, DISCONNECT_GRACE_MS);
      if (t.unref) t.unref();
      disconnectTimers.set(key, t);
    }
  }

  // The socket protocol. The client sends only intents: the room code, a
  // co-accuser key, a target key. Every handler resolves the seat from
  // the socket's verified identity, never from a client-sent uid, and
  // answers errors on 'ghamzaError' to the requesting socket only.
  function attach(socket) {
    let lastIntentAt = 0;

    socket.on('ghamzaSync', (data = {}) => {
      const code = String((data && data.roomCode) || '').trim();
      const room = roomOf(code);
      if (!room) return socket.emit('ghamzaError', { message: 'no room' });
      const seat = seatOf(room, socket);
      if (!seat || seat.gone) {
        return socket.emit('ghamzaError', { message: 'not in room' });
      }
      rebindSeat(room, seat, socket);
      socket.join(code);
      socket.emit('ghamzaState', state(room, seat.key));
    });

    const withSeat = (data, handler) => {
      const code = String((data && data.roomCode) || '').trim();
      const room = roomOf(code);
      if (!room) {
        socket.emit('ghamzaError', { message: 'no room' });
        return null;
      }
      const seat = seatOf(room, socket);
      if (!seat || seat.gone) {
        socket.emit('ghamzaError', { message: 'not in room' });
        return null;
      }
      rebindSeat(room, seat, socket);
      return handler(room, seat);
    };

    const rateLimited = () => {
      const now = Date.now();
      if (now - lastIntentAt < 150) return true;
      lastIntentAt = now;
      return false;
    };

    socket.on('ghamzaWink', (data = {}) => {
      if (rateLimited()) return;
      withSeat(data, (room, seat) => {
        const result = wink(room.roomCode, seat.key);
        if (result.error) {
          return socket.emit('ghamzaError', { message: result.error });
        }
        broadcast(room);
      });
    });

    socket.on('ghamzaUndo', (data = {}) => {
      if (rateLimited()) return;
      withSeat(data, (room, seat) => {
        const result = undo(room.roomCode, seat.key);
        if (result.error) {
          return socket.emit('ghamzaError', { message: result.error });
        }
        broadcast(room);
      });
    });

    socket.on('ghamzaAccuseStart', (data = {}) => {
      if (rateLimited()) return;
      withSeat(data, (room, seat) => {
        const result = accuseStart(
          room.roomCode,
          seat.key,
          String((data && data.coAccuserKey) || ''),
        );
        if (result.error) {
          return socket.emit('ghamzaError', { message: result.error });
        }
        broadcast(room);
      });
    });

    socket.on('ghamzaAccusePick', (data = {}) => {
      if (rateLimited()) return;
      withSeat(data, (room, seat) => {
        const result = accusePick(
          room.roomCode,
          seat.key,
          String((data && data.targetKey) || ''),
        );
        if (result.error) {
          return socket.emit('ghamzaError', { message: result.error });
        }
        broadcast(room);
      });
    });

    socket.on('ghamzaAccuseCancel', (data = {}) => {
      withSeat(data, (room, seat) => {
        const result = accuseCancel(room.roomCode, seat.key);
        if (result.error) {
          return socket.emit('ghamzaError', { message: result.error });
        }
        broadcast(room);
      });
    });

    socket.on('ghamzaLeave', (data = {}) => {
      const code = String((data && data.roomCode) || '').trim();
      leaveRoom(socket, code);
      socket.leave(code);
    });

    // Rematch: any player of the room can send it back to the waiting
    // page. The engine room is dropped, the game-room lobby (if any) goes
    // back to 'lobby' through options.onRematch, and every client in the
    // socket room is told to open the lobby.
    socket.on('ghamzaRematch', (data = {}) => {
      const code = String((data && data.roomCode) || '').trim();
      const room = roomOf(code);
      if (!room) return;
      const seat = seatOf(room, socket);
      if (!seat || seat.gone) return;
      clear(code);
      if (options && typeof options.onRematch === 'function') {
        try {
          options.onRematch(code);
        } catch (_) {}
      }
      io.to(code).emit('ghamzaRematch', { roomCode: code });
    });
  }

  return {
    attach,
    start,
    wink,
    undo,
    accuseStart,
    accusePick,
    accuseCancel,
    leave,
    leaveRoom,
    disconnect,
    clear,
    hasRoom,
    state: (roomCode, viewerId) => state(roomOf(roomCode), viewerId),
    roomOf,
    _internal: { maxKillersFor, MIN_PLAYERS, MAX_PLAYERS },
    io,
    options,
  };
}

module.exports = createGhamzaOnline;
module.exports.maxKillersFor = maxKillersFor;
