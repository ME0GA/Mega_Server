'use strict';
// Unit tests for the server-side UNO engine in unoOnline.js.
// The engine owns the room; these tests drive it through its own API
// (start / play / drawAndEndTurn / leave) and read the room back with roomOf.
const assert = require('assert');
const createUnoOnline = require('./unoOnline');
const { buildDeck, isPlayable } = createUnoOnline;

const io = { to: () => ({ emit: () => {} }), emit: () => {} };
const engine = createUnoOnline(io);
let seq = 0;
const nextCode = () => 'T' + (++seq);

// ---- deck
assert.strictEqual(buildDeck().length, 108);

// ---- deal + privacy
const dealCode = nextCode();
const started = engine.start(dealCode, [
  { id: 'a', name: 'A' },
  { id: 'b', name: 'B' },
  { id: 'c', name: 'C' },
]);
assert.ok(started.ok);
const dealt = engine.roomOf(dealCode);
assert.strictEqual(dealt.playerOrder.length, 3);
for (const id of dealt.playerOrder) {
  assert.strictEqual(dealt.players.find((p) => p.key === id).hand.length, 7);
}
assert.strictEqual(dealt.drawPile.length + dealt.discardPile.length + 21, 108);
assert.notStrictEqual(dealt.topCard.color, 'wild');

const view = engine.state(dealCode, 'a');
assert.strictEqual(view.players.find((p) => p.key === 'a').hand.length, 7);
assert.ok(view.players.filter((p) => p.key !== 'a').every((p) => p.hand === undefined));
assert.ok(view.players.every((p) => typeof p.cards === 'number'));

// ---- state privacy: the deck order never leaves the server
assert.strictEqual(view.drawPile, undefined);
assert.strictEqual(view.drawPileCount, 108 - 21 - 1);
assert.ok(Array.isArray(view.discardPile) && view.discardPile.length <= 5);
assert.strictEqual(view.topCard.color, dealt.topCard.color);

// ---- a live game cannot be re-dealt over, and one player is not a game
assert.ok(!engine.start(dealCode, [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }]).ok);
assert.ok(!engine.start(nextCode(), [{ id: 'a', name: 'A' }]).ok);

// ---- seats are keyed by the verified uid when the server knows one: the
// turn, the order and the winner are uids, so the client can match them
// against its own uid instead of a socket id that changes on reconnect
const uidCode = nextCode();
engine.start(uidCode, [
  { id: 's1', uid: 'u1', name: 'A' },
  { id: 's2', uid: 'u2', name: 'B' },
]);
const uidRoom = engine.roomOf(uidCode);
assert.deepStrictEqual(uidRoom.playerOrder, ['u1', 'u2']);
assert.strictEqual(uidRoom.currentTurnUid, 'u1');
const uidView = engine.state(uidCode, 'u1');
assert.strictEqual(uidView.players.find((p) => p.key === 'u1').hand.length, 7);
assert.strictEqual(uidView.players.find((p) => p.key === 'u2').hand, undefined);
assert.strictEqual(uidView.players.find((p) => p.key === 'u1').uid, 'u1');

// ---- turn enforcement
assert.ok(!engine.play(dealCode, 'b', dealt.players.find((p) => p.key === 'b').hand[0].id, 'red').ok);
assert.ok(!engine.drawAndEndTurn(dealCode, 'b').ok);

// ---- a draw ends the turn
assert.ok(engine.drawAndEndTurn(dealCode, 'a').ok);
assert.strictEqual(dealt.players.find((p) => p.key === 'a').hand.length, 8);
assert.strictEqual(dealt.currentTurnUid, 'b');

// ---- forced scenarios: set the hands and the top card, then play
const c = (id, color, value) => ({ id, color, value });
function fixed(hands, top, order = ['a', 'b', 'c']) {
  const code = nextCode();
  engine.start(code, order.map((id) => ({ id, name: id })));
  const room = engine.roomOf(code);
  room.players.forEach((p) => {
    p.hand = hands[p.key].slice();
  });
  room.topCard = top;
  room.currentColor = top.color;
  room.currentValue = top.value;
  room.discardPile = [top];
  room.currentTurnUid = order[0];
  room.direction = 1;
  room.status = 'playing';
  return { code, room };
}
const handOf = (room, id) => room.players.find((p) => p.key === id).hand;

// not playable, and a card that is not in hand
let { code, room } = fixed(
  { a: [c('x1', 'blue', '5'), c('x2', 'red', '1')], b: [c('y', 'red', '2')], c: [c('z', 'red', '3')] },
  c('t', 'red', '7'),
);
assert.ok(!engine.play(code, 'a', 'x1', null).ok);
assert.ok(!engine.play(code, 'a', 'nope', null).ok);
assert.ok(engine.play(code, 'a', 'x2', null).ok);
assert.strictEqual(room.currentTurnUid, 'b');

// skip
({ code, room } = fixed(
  { a: [c('x', 'red', 'skip'), c('x2', 'red', '1')], b: [c('y', 'red', '2')], c: [c('z', 'red', '3')] },
  c('t', 'red', '7'),
));
assert.ok(engine.play(code, 'a', 'x').ok);
assert.strictEqual(room.currentTurnUid, 'c');

// reverse with three players goes the other way
({ code, room } = fixed(
  { a: [c('x', 'red', 'reverse'), c('x2', 'red', '1')], b: [c('y', 'red', '2')], c: [c('z', 'red', '3')] },
  c('t', 'red', '7'),
));
assert.ok(engine.play(code, 'a', 'x').ok);
assert.strictEqual(room.direction, -1);
assert.strictEqual(room.currentTurnUid, 'c');

// draw2 gives two cards to the NEXT player (one step in turn order) and
// skips them, so the turn lands on the player after. That is the rule the
// Flutter client plays (KIVOO_UNO_DRAW_TARGET_FIX): aiming the penalty at
// the two-step seat hands the cards to the player after the skipped seat —
// and in a two-player game back to the player who played the card.
({ code, room } = fixed(
  { a: [c('x', 'red', 'draw2'), c('x2', 'red', '1')], b: [c('y', 'red', '2')], c: [c('z', 'red', '3')] },
  c('t', 'red', '7'),
));
assert.ok(engine.play(code, 'a', 'x').ok);
assert.strictEqual(handOf(room, 'b').length, 3);
assert.strictEqual(handOf(room, 'c').length, 1);
assert.strictEqual(room.currentTurnUid, 'c');

// two players: the penalty still lands on the opponent, and the turn comes
// back to the player who played it (two steps round a two-seat table).
({ code, room } = fixed(
  { a: [c('x', 'red', 'draw2'), c('x2', 'red', '1')], b: [c('y', 'red', '2')] },
  c('t', 'red', '7'),
  ['a', 'b'],
));
assert.ok(engine.play(code, 'a', 'x').ok);
assert.strictEqual(handOf(room, 'b').length, 3);
assert.strictEqual(handOf(room, 'a').length, 1);
assert.strictEqual(room.currentTurnUid, 'a');

// a wild needs a real colour; wild_draw4 gives four to the next player and skips
({ code, room } = fixed(
  { a: [c('w', 'wild', 'wild_draw4'), c('x2', 'red', '1')], b: [c('y', 'red', '2')], c: [c('z', 'red', '3')] },
  c('t', 'red', '7'),
));
assert.ok(!engine.play(code, 'a', 'w', 'purple').ok);
assert.ok(engine.play(code, 'a', 'w', 'green').ok);
assert.strictEqual(room.currentColor, 'green');
assert.strictEqual(handOf(room, 'b').length, 5);
assert.strictEqual(handOf(room, 'c').length, 1);
assert.strictEqual(room.currentTurnUid, 'c');

// two players, wild_draw4: four cards to the opponent, turn back to the player
({ code, room } = fixed(
  { a: [c('w', 'wild', 'wild_draw4'), c('x2', 'red', '1')], b: [c('y', 'red', '2')] },
  c('t', 'red', '7'),
  ['a', 'b'],
));
assert.ok(engine.play(code, 'a', 'w', 'green').ok);
assert.strictEqual(handOf(room, 'b').length, 5);
assert.strictEqual(room.currentTurnUid, 'a');

// an empty hand wins, and the game stops taking plays
({ code, room } = fixed(
  { a: [c('x', 'red', '1')], b: [c('y', 'red', '2')], c: [c('z', 'red', '3')] },
  c('t', 'red', '7'),
));
const win = engine.play(code, 'a', 'x');
assert.ok(win.ok);
assert.strictEqual(room.status, 'finished');
assert.strictEqual(room.winnerUid, 'a');
assert.ok(!engine.play(code, 'b', 'y').ok);

// leaving a finished game keeps the result: the winner stands, the status
// is not rewritten to 'abandoned'
engine.leave(code, 'b');
assert.strictEqual(room.status, 'finished');
assert.strictEqual(room.winnerUid, 'a');

// leaving: the turn moves off the leaver, and under two players the game ends
({ code, room } = fixed(
  { a: [c('x', 'red', '1'), c('x3', 'red', '4')], b: [c('y', 'red', '2')], c: [c('z', 'red', '3')] },
  c('t', 'red', '7'),
));
engine.leave(code, 'a');
assert.strictEqual(room.currentTurnUid, 'b');
assert.strictEqual(room.status, 'playing');
engine.leave(code, 'b');
assert.strictEqual(room.status, 'abandoned');

// leaving on your own turn passes it to the next seat in turn order,
// not back to the first remaining seat
({ code, room } = fixed(
  { a: [c('x', 'red', '1'), c('x3', 'red', '4')], b: [c('y', 'red', '2')], c: [c('z', 'red', '3')] },
  c('t', 'red', '7'),
));
room.currentTurnUid = 'b';
engine.leave(code, 'b');
assert.strictEqual(room.currentTurnUid, 'c');
assert.strictEqual(room.status, 'playing');

// an empty draw pile reshuffles the discard pile, keeping the top card
({ code, room } = fixed(
  { a: [c('x', 'red', '1'), c('x3', 'red', '4')], b: [c('y', 'red', '2')], c: [c('z', 'red', '3')] },
  c('t', 'red', '7'),
));
room.discardPile = [c('d1', 'red', '1'), c('d2', 'red', '2'), c('t', 'red', '7')];
room.drawPile = [];
assert.ok(engine.drawAndEndTurn(code, 'a').ok);
assert.strictEqual(room.discardPile.length, 1);

// ---- a full random playthrough never throws, never loses a card, and ends
for (let n = 0; n < 200; n++) {
  const runCode = nextCode();
  engine.start(runCode, [
    { id: 'p1', name: '1' },
    { id: 'p2', name: '2' },
    { id: 'p3', name: '3' },
  ]);
  const game = engine.roomOf(runCode);
  let guard = 0;
  while (game.status === 'playing' && guard++ < 5000) {
    const id = game.currentTurnUid;
    const player = game.players.find((p) => p.key === id);
    const playable = player.hand.find((k) => isPlayable(game, k));
    const result = playable
      ? engine.play(runCode, id, playable.id, 'red')
      : engine.drawAndEndTurn(runCode, id);
    if (!result.ok) {
      if (!playable) break;
      throw new Error(result.error);
    }
    const total =
      game.playerOrder.reduce((sum, pid) => sum + handOf(game, pid).length, 0) +
      game.drawPile.length +
      game.discardPile.length;
    assert.strictEqual(total, 108);
  }
}

console.log('uno engine tests passed');
