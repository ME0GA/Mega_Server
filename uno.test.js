'use strict';
const assert = require('assert');
const uno = require('./uno');

assert.strictEqual(uno.buildDeck().length, 108);

// deal + privacy
let g = uno.createGame([{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }, { id: 'c', name: 'C' }]);
assert.strictEqual(g.order.length, 3);
for (const id of g.order) assert.strictEqual(g.hands[id].length, 7);
assert.strictEqual(g.drawPile.length + g.discardPile.length + 21, 108);
assert.notStrictEqual(g.topCard.color, 'wild');
const st = uno.publicState(g, 'a');
assert.strictEqual(st.myHand.length, 7);
assert.ok(!('hands' in st) && !('drawPile' in st));
assert.ok(st.players.every((p) => typeof p.cardCount === 'number' && !p.hand));

// turn enforcement
assert.strictEqual(uno.play(g, 'b', g.hands.b[0].id, 'red').ok, false);
assert.strictEqual(uno.draw(g, 'b').ok, false);

// draw ends turn
assert.strictEqual(uno.draw(g, 'a').ok, true);
assert.strictEqual(g.hands.a.length, 8);
assert.strictEqual(g.turn, 'b');

// forced scenarios
function fixed(hands, top, order = ['a', 'b', 'c']) {
  const game = uno.createGame(order.map((id) => ({ id, name: id })));
  game.hands = hands;
  game.topCard = top; game.color = top.color; game.value = top.value;
  game.discardPile = [top]; game.turn = order[0]; game.direction = 1;
  return game;
}
const c = (id, color, value) => ({ id, color, value });
// not playable
g = fixed({ a: [c('x1', 'blue', '5'), c('x2', 'red', '1')], b: [c('y', 'red', '2')], c: [c('z', 'red', '3')] }, c('t', 'red', '7'));
assert.strictEqual(uno.play(g, 'a', 'x1', null).ok, false);
assert.strictEqual(uno.play(g, 'a', 'nope', null).ok, false);
assert.strictEqual(uno.play(g, 'a', 'x2', null).ok, true);
assert.strictEqual(g.turn, 'b');
// skip
g = fixed({ a: [c('x', 'red', 'skip'), c('x2', 'red', '1')], b: [c('y', 'red', '2')], c: [c('z', 'red', '3')] }, c('t', 'red', '7'));
uno.play(g, 'a', 'x'); assert.strictEqual(g.turn, 'c');
// reverse (3 players)
g = fixed({ a: [c('x', 'red', 'reverse'), c('x2', 'red', '1')], b: [c('y', 'red', '2')], c: [c('z', 'red', '3')] }, c('t', 'red', '7'));
uno.play(g, 'a', 'x'); assert.strictEqual(g.direction, -1); assert.strictEqual(g.turn, 'c');
// draw2
g = fixed({ a: [c('x', 'red', 'draw2'), c('x2', 'red', '1')], b: [c('y', 'red', '2')], c: [c('z', 'red', '3')] }, c('t', 'red', '7'));
uno.play(g, 'a', 'x'); assert.strictEqual(g.hands.b.length, 3); assert.strictEqual(g.turn, 'c');
// wild needs colour; wild draw4
g = fixed({ a: [c('w', 'wild', 'wild_draw4'), c('x2', 'red', '1')], b: [c('y', 'red', '2')], c: [c('z', 'red', '3')] }, c('t', 'red', '7'));
assert.strictEqual(uno.play(g, 'a', 'w', 'purple').ok, false);
assert.strictEqual(uno.play(g, 'a', 'w', 'green').ok, true);
assert.strictEqual(g.color, 'green'); assert.strictEqual(g.hands.b.length, 5); assert.strictEqual(g.turn, 'c');
// win
g = fixed({ a: [c('x', 'red', '1')], b: [c('y', 'red', '2')], c: [c('z', 'red', '3')] }, c('t', 'red', '7'));
const r = uno.play(g, 'a', 'x'); assert.ok(r.finished); assert.strictEqual(g.status, 'finished'); assert.strictEqual(g.winner, 'a');
assert.strictEqual(uno.play(g, 'b', 'y').ok, false);
// leave: turn passes, <2 abandons
g = fixed({ a: [c('x', 'red', '1'), c('x3', 'red', '4')], b: [c('y', 'red', '2')], c: [c('z', 'red', '3')] }, c('t', 'red', '7'));
uno.removePlayer(g, 'a'); assert.strictEqual(g.turn, 'b'); assert.strictEqual(g.status, 'playing');
uno.removePlayer(g, 'b'); assert.strictEqual(g.status, 'abandoned');
// draw pile refill
g = fixed({ a: [c('x', 'red', '1'), c('x3', 'red', '4')], b: [c('y', 'red', '2')], c: [c('z', 'red', '3')] }, c('t', 'red', '7'));
g.discardPile = [c('d1', 'red', '1'), c('d2', 'red', '2'), c('t', 'red', '7')]; g.drawPile = [];
assert.strictEqual(uno.draw(g, 'a').ok, true); assert.strictEqual(g.discardPile.length, 1);
// full random playthrough never throws and always finishes or runs out
for (let n = 0; n < 200; n++) {
  const game = uno.createGame([{ id: 'p1', name: '1' }, { id: 'p2', name: '2' }, { id: 'p3', name: '3' }]);
  let guard = 0;
  while (game.status === 'playing' && guard++ < 5000) {
    const id = game.turn;
    const hand = game.hands[id];
    const pc = hand.find((k) => uno.isPlayable(game, k));
    const res = pc ? uno.play(game, id, pc.id, 'red') : uno.draw(game, id);
    if (!res.ok) { if (!pc) break; throw new Error(res.error); }
    const total = game.order.reduce((s, k) => s + game.hands[k].length, 0) + game.drawPile.length + game.discardPile.length;
    assert.strictEqual(total, 108);
  }
}
console.log('uno engine tests passed');
