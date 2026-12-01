'use strict';

// UNO online room state, owned by the server.
//
// Step 1 of moving UNO off client-written Firestore state: this module holds the
// same room shape the Flutter client writes today (status, playerOrder,
// currentTurnUid, direction, currentColor, currentValue, topCard, drawPile,
// discardPile, winnerUid and one hand per player) and the same rules. Nothing
// reads it yet, so no behaviour changes; the client keeps using Firestore until
// the later steps point it here.
//
// Rules are copied from lib/uno_game_screen.dart on purpose, including the
// quirks: wild cards always playable, reverse flips direction, skip / draw2 /
// wild_draw4 skip the next player, draw2 / wild_draw4 give that player 2 or 4
// cards, a draw ends the turn without a play, and an empty hand wins.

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

  function roomOf(roomCode) {
    return rooms.get(String(roomCode || '').trim()) || null;
  }

  function findPlayer(room, playerId) {
    return room.players.find((p) => p.id === playerId) || null;
  }

  // Mirrors the client's start: 7 each, no wild on top, first player to move.
  function start(roomCode, players) {
    const code = String(roomCode || '').trim();
    if (!code) return { error: 'no room' };
    const seats = (players || []).map((p) => ({
      id: String(p.id || ''),
      name: String(p.name || '').trim() || 'Player',
      hand: [],
      gone: false,
    }));
    if (seats.length < 2) return { error: 'need two players' };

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
      playerOrder: seats.map((s) => s.id),
      currentTurnUid: seats[0].id,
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
      drawPile: room.drawPile.slice(),
      discardPile: room.discardPile.slice(),
      winnerUid: room.winnerUid,
      players: room.players.map((p) => ({
        id: p.id,
        name: p.name,
        gone: p.gone,
        cards: p.hand.length,
        hand: viewerId && p.id === viewerId ? p.hand.slice() : undefined,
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

    if (played.value === 'draw2' || played.value === 'wild_draw4') {
      const target = findPlayer(room, nextId);
      if (target) drawCards(room, target, played.value === 'wild_draw4' ? 4 : 2);
    }

    room.direction = nextDirection;
    const finished = player.hand.length === 0;
    room.status = finished ? 'finished' : 'playing';
    room.winnerUid = finished ? playerId : '';
    room.currentTurnUid = finished ? playerId : nextId;
    room.updatedAt = new Date();
    room.expires_at = expiresAt48h();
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

    player.gone = true;
    player.hand = [];
    room.lastEvent = { type: 'left', id: player.id, name: player.name, reason: reason || 'left' };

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
      return { ok: true, ended: true, room: state(room) };
    }

    if (room.currentTurnUid === playerId) {
      const index = remaining.indexOf(playerId);
      const start = index >= 0 ? index : 0;
      room.currentTurnUid = remaining[start % remaining.length];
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

  // Socket wiring comes in a later step. attach() is here so server.js can wire
  // it without this module changing shape, but it deliberately registers
  // nothing yet: no client sends these events.
  function attach(_socket) {}

  return {
    attach,
    start,
    play,
    drawAndEndTurn,
    leave,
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
