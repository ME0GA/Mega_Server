'use strict';

// UNO online room state, owned by the server.
//
// Step 2 of moving UNO off client-written Firestore state: this module is
// now authoritative. The server deals (start), validates every play and
// draw (play / drawAndEndTurn), decides the winner, and ends the game when
// a player leaves (leave). Clients only send intents over the socket
// (unoSync / unoPlay / unoDraw / unoLeave / unoReaction / unoRematch, see
// attach) and render the per-viewer state the server broadcasts: each
// player sees only their own hand, never the deck order (state() sends a
// draw-pile count, not the pile) and never another player's hand.
//
// Rules are copied from lib/uno_game_screen.dart on purpose, including the
// quirks: wild cards always playable, reverse flips direction, skip / draw2 /
// wild_draw4 skip the next player, draw2 / wild_draw4 give the NEXT player
// (one step in turn order) 2 or 4 cards — the KIVOO_UNO_DRAW_TARGET_FIX
// rule, not the two-step target the step-1 engine had — a draw ends the
// turn without a play, and an empty hand wins.

const COLORS = ['red', 'yellow', 'green', 'blue'];
const HAND_SIZE = 7;

function buildDeck() {
  const deck = [];
  let id = 0;
  const card = (color, value) => ({ id: 'c' + id++, color, value });
  for (const color of COLORS) {
    deck.push(card(color, '0'));
    for (let n = 1; n <= 9; n++) {
      deck.push(card(color, String(n)));
      deck.push(card(color, String(n)));
    }
    for (let i = 0; i < 2; i++) {
      deck.push(card(color, 'skip'));
      deck.push(card(color, 'reverse'));
      deck.push(card(color, 'draw2'));
    }
  }
  for (let i = 0; i < 4; i++) {
    deck.push(card('wild', 'wild'));
    deck.push(card('wild', 'wild_draw4'));
  }
  return deck;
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

function isWild(card) {
  return !!card && card.color === 'wild';
}

// Same check the client uses: a wild is always playable, anything else must
// match the colour in play or the value on top.
function isPlayable(room, card) {
  if (!card) return false;
  if (isWild(card)) return true;
  return card.color === room.currentColor || card.value === room.currentValue;
}

function nextIndex(currentIndex, step, direction, length) {
  const raw = currentIndex + step * direction;
  const result = raw % length;
  return result < 0 ? result + length : result;
}

// Draw pile empty: keep the top card and reshuffle the rest back in, exactly as
// the client does.
function refill(room) {
  if (room.drawPile.length > 0) return;
  if (room.discardPile.length <= 1) return;
  const top = room.discardPile.pop();
  room.drawPile.push(...room.discardPile);
  shuffle(room.drawPile);
  room.discardPile = [top];
}

function drawCards(room, player, count) {
  for (let i = 0; i < count; i++) {
    refill(room);
    if (room.drawPile.length === 0) return;
    player.hand.push(room.drawPile.pop());
  }
}

function createUnoOnline(io, options = {}) {
  const rooms = new Map();
  const expiresAt48h = () => new Date(Date.now() + 48 * 60 * 60 * 1000);
  // Finished / abandoned rooms stay in memory for 48h so a late client can
  // still read the final state, then drop out of the map. The timer never
  // keeps the process alive (unref) and never touches Firestore: the
  // Firestore sweep (unoRoomSweep.js) only deletes old Firestore rooms.
  const expiryTimers = new Map();
  // Disconnect grace: a socket that drops gets 60s to come back (same grace
  // as chess) before the seat is resigned. Keyed by uid when the player has
  // one, so a reconnect rebinds the seat and cancels the timer.
  const disconnectTimers = new Map();
  const DISCONNECT_GRACE_MS = 60 * 1000;
  const REACTION_EMOJIS = ['👍', '😂', '😮', '😡', '😭', '🔥'];

  function clearExpiry(roomCode) {
    const t = expiryTimers.get(String(roomCode || '').trim());
    if (t) {
      clearTimeout(t);
      expiryTimers.delete(String(roomCode || '').trim());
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

  function roomOf(roomCode) {
    return rooms.get(String(roomCode || '').trim()) || null;
  }

  function findPlayer(room, playerId) {
    return room.players.find((p) => p.key === playerId) || null;
  }

  // Mirrors the client's start: 7 each, no wild on top, first player to move.
  // Seats keep the verified Firebase uid (when the player has one) so a
  // reconnect can rebind the seat to the new socket id; guests keep only
  // their socket id and cannot rebind after a reconnect.
  function start(roomCode, players) {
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
          // Stable key: the verified Firebase uid when the server knows
          // one, else the socket id at deal time. The turn, the order and
          // the winner are all keys — the client matches them against its
          // own uid (or its socket id as a guest). socketId is only ever
          // the live address for emits, rebound on re-sync.
          key: uid || socketId,
          socketId,
          uid,
          name: String(p.name || '').trim().slice(0, 30) || 'Player',
          hand: [],
          gone: false,
        };
      })
      .filter((s) => s.key);
    if (seats.length < 2) return { error: 'need two players' };
    if (seats.length > 10) return { error: 'too many players' };
    if (new Set(seats.map((s) => s.key)).size !== seats.length) {
      return { error: 'duplicate player' };
    }
    clearExpiry(code);

    const drawPile = shuffle(buildDeck());
    let topCard = drawPile.pop();
    while (isWild(topCard)) {
      drawPile.unshift(topCard);
      shuffle(drawPile);
      topCard = drawPile.pop();
    }
    for (const seat of seats) {
      for (let i = 0; i < HAND_SIZE; i++) seat.hand.push(drawPile.pop());
    }

    const room = {
      roomCode: code,
      gameType: 'UNO',
      status: 'playing',
      players: seats,
      playerOrder: seats.map((s) => s.key),
      currentTurnUid: seats[0].key,
      direction: 1,
      currentColor: topCard.color,
      currentValue: topCard.value,
      topCard,
      drawPile,
      discardPile: [topCard],
      winnerUid: '',
      createdAt: new Date(),
      updatedAt: new Date(),
      expires_at: expiresAt48h(),
    };
    rooms.set(code, room);
    return { ok: true, room: state(room) };
  }

  // What the room looks like to a client. Hands are only included for the
  // player asking, the way the client reads only its own hand doc today.
  // The draw pile is NEVER sent: only its count. Sending the pile would
  // hand every client the deck order (the next draws). The discard pile is
  // public knowledge, but only its last 5 cards are rendered, so only
  // those travel.
  function state(room, viewerId) {
    if (!room) return null;
    return {
      roomCode: room.roomCode,
      gameType: room.gameType,
      status: room.status,
      playerOrder: room.playerOrder.slice(),
      currentTurnUid: room.currentTurnUid,
      direction: room.direction,
      currentColor: room.currentColor,
      currentValue: room.currentValue,
      topCard: room.topCard,
      drawPileCount: room.drawPile.length,
      discardPile: room.discardPile.slice(-5),
      winnerUid: room.winnerUid,
      players: room.players.map((p) => ({
        key: p.key,
        uid: p.uid,
        name: p.name,
        gone: p.gone,
        cards: p.hand.length,
        hand: viewerId && p.key === viewerId ? p.hand.slice() : undefined,
      })),
      updatedAt: room.updatedAt,
      expires_at: room.expires_at,
    };
  }

  // Same turn maths as the client's _playCard.
  function play(roomCode, playerId, cardId, chosenColor) {
    const room = roomOf(roomCode);
    if (!room || room.status !== 'playing') return { error: 'not playing' };
    if (room.currentTurnUid !== playerId) return { error: 'not your turn' };
    const player = findPlayer(room, playerId);
    if (!player || player.gone) return { error: 'not in room' };
    const index = player.hand.findIndex((c) => c.id === cardId);
    if (index < 0) return { error: 'no such card' };
    const card = player.hand[index];
    if (!isPlayable(room, card)) return { error: 'not playable' };

    let color = null;
    if (isWild(card)) {
      color = COLORS.includes(String(chosenColor || '')) ? String(chosenColor) : null;
      if (!color) return { error: 'pick a colour' };
    }

    const order = room.playerOrder.filter((id) => {
      const p = findPlayer(room, id);
      return !!p && !p.gone;
    });
    if (order.length < 2) return { error: 'need two players' };
    const currentIndex = order.indexOf(playerId);
    if (currentIndex < 0) return { error: 'not in room' };

    let nextDirection = room.direction;
    let steps = 1;
    player.hand.splice(index, 1);
    const played = { ...card };
    if (isWild(played)) played.chosenColor = color;
    room.discardPile.push(played);
    room.currentColor = isWild(played) ? color : played.color;
    room.currentValue = played.value;

    if (played.value === 'reverse') {
      nextDirection = -room.direction;
    } else if (played.value === 'skip' || played.value === 'draw2' || played.value === 'wild_draw4') {
      steps = 2;
    }
    const nextId = order[nextIndex(currentIndex, steps, nextDirection, order.length)];

    // KIVOO_UNO_DRAW_TARGET_FIX (same rule the client plays): the penalty
    // always lands on the NEXT player in turn order — one step in the new
    // direction — while only the turn itself skips them (two steps). The
    // step-1 engine aimed the penalty at the two-step seat, which hands the
    // cards to the player after the skipped seat — and in a two-player game
    // back to the player who played the card.
    if (played.value === 'draw2' || played.value === 'wild_draw4') {
      const penaltyId = order[nextIndex(currentIndex, 1, nextDirection, order.length)];
      const target = findPlayer(room, penaltyId);
      if (target) drawCards(room, target, played.value === 'wild_draw4' ? 4 : 2);
    }

    room.direction = nextDirection;
    const finished = player.hand.length === 0;
    room.status = finished ? 'finished' : 'playing';
    room.winnerUid = finished ? playerId : '';
    room.currentTurnUid = finished ? playerId : nextId;
    room.updatedAt = new Date();
    room.expires_at = expiresAt48h();
    if (finished) scheduleExpiry(room);
    return { ok: true, room: state(room, playerId) };
  }

  // Same as the client's _drawAndEndTurn: one card, then the turn passes.
  function drawAndEndTurn(roomCode, playerId) {
    const room = roomOf(roomCode);
    if (!room || room.status !== 'playing') return { error: 'not playing' };
    if (room.currentTurnUid !== playerId) return { error: 'not your turn' };
    const player = findPlayer(room, playerId);
    if (!player || player.gone) return { error: 'not in room' };
    const order = room.playerOrder.filter((id) => {
      const p = findPlayer(room, id);
      return !!p && !p.gone;
    });
    if (order.length < 2) return { error: 'need two players' };
    const myIndex = order.indexOf(playerId);
    if (myIndex < 0) return { error: 'not in room' };

    refill(room);
    if (room.drawPile.length === 0) return { error: 'deck empty' };
    player.hand.push(room.drawPile.pop());
    room.currentTurnUid = order[nextIndex(myIndex, 1, room.direction, order.length)];
    room.updatedAt = new Date();
    room.expires_at = expiresAt48h();
    return { ok: true, room: state(room, playerId) };
  }

  // Leaving mid-game is a resignation and the server does all of it: drop the
  // player, move the turn off them if it was theirs, and end the game with a
  // reason when fewer than two players are left. No client has to be trusted to
  // finish the job.
  function leave(roomCode, playerId, reason) {
    const room = roomOf(roomCode);
    if (!room) return { error: 'no room' };
    const player = findPlayer(room, playerId);
    if (!player) return { error: 'not in room' };
    if (player.gone) return { ok: true, room: state(room) };

    // A finished game stays finished: leaving after the win only drops the
    // seat, it must not rewrite the result into 'abandoned'.
    if (room.status === 'finished') {
      player.gone = true;
      player.hand = [];
      room.updatedAt = new Date();
      return { ok: true, ended: true, room: state(room) };
    }

    // The turn passes to the player AFTER the leaver in the current
    // direction, read from the order before the leaver is removed. The
    // step-1 code looked the leaver up in the already-shortened order,
    // which always missed and fell back to the first remaining seat.
    const orderBefore = room.playerOrder.slice();
    const leaverIndex = orderBefore.indexOf(playerId);
    const nextAfterLeaver =
      leaverIndex < 0
        ? null
        : orderBefore[
            (leaverIndex + room.direction + orderBefore.length) %
              orderBefore.length
          ];

    player.gone = true;
    player.hand = [];
    room.lastEvent = { type: 'left', id: player.key, name: player.name, reason: reason || 'left' };

    const remaining = room.playerOrder.filter((id) => {
      const p = findPlayer(room, id);
      return !!p && !p.gone;
    });
    room.playerOrder = remaining;

    if (remaining.length < 2) {
      room.status = 'abandoned';
      room.winnerUid = remaining.length === 1 ? remaining[0] : '';
      room.currentTurnUid = remaining.length === 1 ? remaining[0] : '';
      room.abandonReason = reason || 'left';
      room.updatedAt = new Date();
      room.expires_at = expiresAt48h();
      scheduleExpiry(room);
      return { ok: true, ended: true, room: state(room) };
    }

    if (room.currentTurnUid === playerId) {
      room.currentTurnUid =
        nextAfterLeaver && remaining.includes(nextAfterLeaver)
          ? nextAfterLeaver
          : remaining[0];
    }
    room.updatedAt = new Date();
    room.expires_at = expiresAt48h();
    return { ok: true, ended: false, room: state(room) };
  }

  function clear(roomCode) {
    rooms.delete(String(roomCode || '').trim());
  }

  function hasRoom(roomCode) {
    return rooms.has(String(roomCode || '').trim());
  }

  // Which seat this socket is: the verified Firebase uid when the socket
  // has one (same source chessOnline uses), else the live socket id. The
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

  // Hands are private: every seated socket gets its own view of the room,
  // never a room-wide broadcast (io.to(code) would hand every client
  // every hand, which is exactly the S3 hole this closes).
  function broadcast(room) {
    for (const p of room.players) {
      if (p.gone) continue;
      io.to(p.socketId).emit('unoState', state(room, p.key));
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

  // A dropped socket gets the same 60s grace as chess: the seat is only
  // resigned if the player has not re-synced by then (unoSync cancels the
  // timer through rebindSeat). Finished / abandoned rooms are untouched.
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

  // The socket protocol. Event names keep the tileMatch* style (unoPlay,
  // unoDraw, ...) and the client sends only intents: the room code, a card
  // id, a chosen colour, an emoji. Every handler resolves the seat from
  // the socket's verified identity, never from a client-sent uid, and
  // answers errors on 'unoError' to the requesting socket only.
  function attach(socket) {
    let lastPlayAt = 0;
    let lastReactionAt = 0;

    socket.on('unoSync', (data = {}) => {
      const code = String((data && data.roomCode) || '').trim();
      const room = roomOf(code);
      if (!room) return socket.emit('unoError', { message: 'no room' });
      const seat = seatOf(room, socket);
      if (!seat || seat.gone) {
        return socket.emit('unoError', { message: 'not in room' });
      }
      rebindSeat(room, seat, socket);
      socket.join(code);
      socket.emit('unoState', state(room, seat.key));
    });

    socket.on('unoPlay', (data = {}) => {
      const now = Date.now();
      if (now - lastPlayAt < 150) return;
      lastPlayAt = now;
      const code = String((data && data.roomCode) || '').trim();
      const room = roomOf(code);
      if (!room) return socket.emit('unoError', { message: 'no room' });
      const seat = seatOf(room, socket);
      if (!seat || seat.gone) {
        return socket.emit('unoError', { message: 'not in room' });
      }
      rebindSeat(room, seat, socket);
      const result = play(
        code,
        seat.key,
        String((data && data.cardId) || ''),
        (data && data.chosenColor) || null,
      );
      if (result.error) {
        return socket.emit('unoError', { message: result.error });
      }
      broadcast(room);
    });

    socket.on('unoDraw', (data = {}) => {
      const now = Date.now();
      if (now - lastPlayAt < 150) return;
      lastPlayAt = now;
      const code = String((data && data.roomCode) || '').trim();
      const room = roomOf(code);
      if (!room) return socket.emit('unoError', { message: 'no room' });
      const seat = seatOf(room, socket);
      if (!seat || seat.gone) {
        return socket.emit('unoError', { message: 'not in room' });
      }
      rebindSeat(room, seat, socket);
      const result = drawAndEndTurn(code, seat.key);
      if (result.error) {
        return socket.emit('unoError', { message: result.error });
      }
      broadcast(room);
    });

    socket.on('unoLeave', (data = {}) => {
      const code = String((data && data.roomCode) || '').trim();
      leaveRoom(socket, code);
      socket.leave(code);
    });

    // Reactions are decoration, relayed like tileMatchEmote: only a
    // player of the room may post into it, only the six emojis the client
    // offers, and the name comes from the server-side seat, never from
    // the client. The UNO! button is one of these reactions (fire).
    socket.on('unoReaction', (data = {}) => {
      const now = Date.now();
      if (now - lastReactionAt < 1000) return;
      lastReactionAt = now;
      const code = String((data && data.roomCode) || '').trim();
      const room = roomOf(code);
      if (!room) return;
      const seat = seatOf(room, socket);
      if (!seat || seat.gone) return;
      const emoji = String((data && data.emoji) || '');
      if (!REACTION_EMOJIS.includes(emoji)) return;
      io.to(code).emit('unoReaction', {
        id: seat.key,
        name: seat.name,
        emoji,
      });
    });

    // Rematch: any player of the room can send it back to the waiting
    // page. The engine room is dropped, the game-room lobby (if any) goes
    // back to 'lobby' through options.onRematch, and every client in the
    // socket room is told to open the lobby.
    socket.on('unoRematch', (data = {}) => {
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
      io.to(code).emit('unoRematch', { roomCode: code });
    });
  }

  return {
    attach,
    start,
    play,
    drawAndEndTurn,
    leave,
    leaveRoom,
    disconnect,
    clear,
    hasRoom,
    state: (roomCode, viewerId) => state(roomOf(roomCode), viewerId),
    roomOf,
    _internal: { buildDeck, isPlayable, nextIndex, HAND_SIZE, COLORS },
    io,
    options,
  };
}

module.exports = createUnoOnline;
module.exports.buildDeck = buildDeck;
module.exports.isPlayable = isPlayable;
module.exports.nextIndex = nextIndex;
