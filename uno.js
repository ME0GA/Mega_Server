'use strict';
// UNO engine: all the game state lives on the server, so clients never see
// other players' hands or the draw pile. Rules match the old client-side
// version in Kivoo (draw = take one card and end the turn, no stacking).
const crypto = require('crypto');

const COLORS = ['red', 'yellow', 'green', 'blue'];

function randomInt(max) {
  return crypto.randomInt(max);
}

function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function buildDeck() {
  const deck = [];
  let id = 0;
  const card = (color, value) => ({ id: `c${id++}`, color, value });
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

function nextIndex(current, step, direction, length) {
  const r = (current + step * direction) % length;
  return r < 0 ? r + length : r;
}

// seats: [{ id, name }] where id is a stable player id (not the socket id)
function createGame(seats) {
  if (!Array.isArray(seats) || seats.length < 2) {
    throw new Error('UNO needs at least 2 players');
  }
  const deck = shuffle(buildDeck());
  let top = deck.pop();
  while (top.color === 'wild') {
    deck.unshift(top);
    shuffle(deck);
    top = deck.pop();
  }
  const game = {
    status: 'playing',
    order: seats.map((s) => s.id),
    names: {},
    hands: {},
    drawPile: deck,
    discardPile: [top],
    direction: 1,
    color: top.color,
    value: top.value,
    topCard: top,
    turn: seats[0].id,
    winner: null,
  };
  for (const s of seats) {
    game.names[s.id] = s.name;
    game.hands[s.id] = [];
    for (let i = 0; i < 7; i++) game.hands[s.id].push(game.drawPile.pop());
  }
  return game;
}

function refill(game) {
  if (game.drawPile.length > 0) return;
  if (game.discardPile.length <= 1) return;
  const top = game.discardPile.pop();
  game.drawPile.push(...shuffle(game.discardPile));
  game.discardPile = [top];
}

function drawCards(game, id, count) {
  const hand = game.hands[id];
  for (let i = 0; i < count; i++) {
    refill(game);
    if (game.drawPile.length === 0) break;
    hand.push(game.drawPile.pop());
  }
}

function isPlayable(game, card) {
  if (card.color === 'wild') return true;
  return card.color === game.color || card.value === game.value;
}

function fail(error) {
  return { ok: false, error };
}

function play(game, id, cardId, chosenColor) {
  if (game.status !== 'playing') return fail('اللعبة خلصت');
  if (game.turn !== id) return fail('مش دورك');
  const hand = game.hands[id];
  if (!hand) return fail('مش في اللعبة');
  const idx = hand.findIndex((c) => c.id === cardId);
  if (idx < 0) return fail('الكارت مش معاك');
  const card = hand[idx];
  if (!isPlayable(game, card)) return fail('الكارت ده مينفعش');
  if (card.color === 'wild' && !COLORS.includes(chosenColor)) {
    return fail('اختار لون');
  }

  hand.splice(idx, 1);
  const played = { ...card };
  let color = card.color;
  if (card.color === 'wild') {
    played.chosenColor = chosenColor;
    color = chosenColor;
  }
  game.discardPile.push(played);
  game.topCard = played;
  game.color = color;
  game.value = card.value;

  if (hand.length === 0) {
    game.status = 'finished';
    game.winner = id;
    return { ok: true, finished: true };
  }

  let direction = game.direction;
  let steps = 1;
  if (card.value === 'reverse') direction = -direction;
  else if (['skip', 'draw2', 'wild_draw4'].includes(card.value)) steps = 2;

  const cur = game.order.indexOf(id);
  const next = game.order[nextIndex(cur, steps, direction, game.order.length)];
  if (card.value === 'draw2') {
    drawCards(game, game.order[nextIndex(cur, 1, direction, game.order.length)], 2);
  } else if (card.value === 'wild_draw4') {
    drawCards(game, game.order[nextIndex(cur, 1, direction, game.order.length)], 4);
  }
  game.direction = direction;
  game.turn = next;
  return { ok: true };
}

function draw(game, id) {
  if (game.status !== 'playing') return fail('اللعبة خلصت');
  if (game.turn !== id) return fail('مش دورك');
  refill(game);
  if (game.drawPile.length === 0) return fail('مفيش كروت');
  game.hands[id].push(game.drawPile.pop());
  const cur = game.order.indexOf(id);
  game.turn = game.order[nextIndex(cur, 1, game.direction, game.order.length)];
  return { ok: true };
}

function removePlayer(game, id) {
  const cur = game.order.indexOf(id);
  if (cur < 0) return;
  const wasTurn = game.turn === id;
  // hand goes back under the draw pile
  game.drawPile.unshift(...game.hands[id]);
  delete game.hands[id];
  game.order.splice(cur, 1);
  if (game.status !== 'playing') return;
  if (game.order.length < 2) {
    game.status = 'abandoned';
    game.turn = '';
    return;
  }
  if (wasTurn) {
    // the player after the leaver now sits at index cur (direction 1)
    const i = game.direction === 1 ? cur % game.order.length : (cur - 1 + game.order.length) % game.order.length;
    game.turn = game.order[i];
  }
}

function publicState(game, viewerId) {
  return {
    status: game.status,
    turn: game.turn,
    direction: game.direction,
    color: game.color,
    value: game.value,
    topCard: game.topCard,
    drawCount: game.drawPile.length,
    winner: game.winner,
    players: game.order.map((id) => ({
      id,
      name: game.names[id],
      cardCount: game.hands[id].length,
    })),
    myHand: game.hands[viewerId] || [],
  };
}

module.exports = { buildDeck, createGame, play, draw, removePlayer, publicState, isPlayable };
