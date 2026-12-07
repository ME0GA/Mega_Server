'use strict';
// Unit tests for the server-side Ghamza engine in ghamzaOnline.js.
// The engine owns the room; these tests drive it through its own API
// (start / wink / undo / accuseStart / accusePick / accuseCancel / leave)
// and read the room back with roomOf / state.
//
// Run with: node ghamzaOnline.test.js  (after the push, or in CI — the
// Mega_Server test script runs node uno.test.js today; add this file to
// the script or the CI step when the module lands.)
const assert = require('assert');
const createGhamzaOnline = require('./ghamzaOnline');
const { maxKillersFor } = createGhamzaOnline;

const io = { to: () => ({ emit: () => {} }), emit: () => {} };
const engine = createGhamzaOnline(io);
let seq = 0;
const nextCode = () => 'G' + (++seq);
const seats = (n) =>
  Array.from({ length: n }, (_, i) => ({ id: 's' + i, name: 'P' + (i + 1) }));

// ---- killer cap follows the table size (online table: the host picks
// the cap or the one below it — 4-5: 1, 6-8: 2, 9-10: 3, 11-12: 4,
// 13-16: 5). Pass-the-phone GhamzaGame uses the same table now
// (its engine cap was updated with this round; max 5 overall).
assert.strictEqual(maxKillersFor(4), 1);
assert.strictEqual(maxKillersFor(5), 1);
assert.strictEqual(maxKillersFor(6), 2);
assert.strictEqual(maxKillersFor(8), 2);
assert.strictEqual(maxKillersFor(9), 3);
assert.strictEqual(maxKillersFor(10), 3);
assert.strictEqual(maxKillersFor(11), 4);
assert.strictEqual(maxKillersFor(12), 4);
assert.strictEqual(maxKillersFor(13), 5);
assert.strictEqual(maxKillersFor(14), 5);
assert.strictEqual(maxKillersFor(15), 5);
assert.strictEqual(maxKillersFor(16), 5);

// ---- deal + validation
const dealCode = nextCode();
const badSmall = engine.start(dealCode, seats(3));
assert.strictEqual(badSmall.error, 'need four players');
const badMany = engine.start(dealCode, seats(17));
assert.strictEqual(badMany.error, 'too many players');
const badKillers = engine.start(dealCode, seats(4), { killerCount: 2 });
assert.strictEqual(badKillers.error, 'bad killer count');
// Below the cap minus one is refused too: 10 players pick 3 or 2 only.
const capCode = nextCode();
const tooFewKillers = engine.start(capCode, seats(10), { killerCount: 1 });
assert.strictEqual(tooFewKillers.error, 'bad killer count');
const capMinusOne = engine.start(capCode, seats(10), {
  killerCount: 2,
  roundMinutes: null,
});
assert.ok(capMinusOne.ok);
const badDup = engine.start(dealCode, [
  { id: 'a', name: 'Same' },
  { id: 'b', name: 'same' },
  { id: 'c', name: 'C' },
  { id: 'd', name: 'D' },
]);
assert.strictEqual(badDup.error, 'duplicate name');

const started = engine.start(dealCode, seats(6), {
  killerCount: 2,
  roundMinutes: 10,
});
assert.ok(started.ok);
const dealt = engine.roomOf(dealCode);
assert.strictEqual(dealt.playerOrder.length, 6);
assert.strictEqual(
  dealt.players.filter((p) => p.role === 'killer').length,
  2,
);
assert.strictEqual(dealt.roundLimitMinutes, 10);
assert.strictEqual(dealt.status, 'playing');

// ---- state privacy: roles never travel to anyone but their owner
const killerKeys = dealt.players
  .filter((p) => p.role === 'killer')
  .map((p) => p.key);
const innocentKey = dealt.players.find((p) => p.role === 'innocent').key;
const killerView = engine.state(dealCode, killerKeys[0]);
assert.strictEqual(killerView.myRole, 'killer');
assert.strictEqual(killerView.fellowKillers.length, 1);
assert.deepStrictEqual(killerView.killerNames, []);
const innocentView = engine.state(dealCode, innocentKey);
assert.strictEqual(innocentView.myRole, 'innocent');
assert.deepStrictEqual(innocentView.fellowKillers, []);
assert.deepStrictEqual(innocentView.killerNames, []);
assert.strictEqual(innocentView.remainingMs > 0, true);
// No role field on any seat in the broadcast shape.
assert.ok(
  killerView.players.every((p) => p.role === undefined),
);

// ---- the clock is off when the host turns it off
const noClockCode = nextCode();
const noClock = engine.start(noClockCode, seats(4), { roundMinutes: null });
assert.ok(noClock.ok);
assert.strictEqual(engine.state(noClockCode, 's0').remainingMs, null);

// ---- wink: the winked player reports themself; a killer is never winked
const winked = engine.wink(dealCode, innocentKey);
assert.ok(winked.ok);
assert.strictEqual(
  engine.roomOf(dealCode).players.find((p) => p.key === innocentKey).isOut,
  true,
);
assert.strictEqual(
  engine.roomOf(dealCode).players.find((p) => p.key === innocentKey).exit,
  'winked',
);
const winkAgain = engine.wink(dealCode, innocentKey);
assert.strictEqual(winkAgain.error, 'already out');
const winkKiller = engine.wink(dealCode, killerKeys[0]);
assert.strictEqual(winkKiller.error, 'a killer cannot be winked');

// ---- undo: only the just-winked player, only a wink
const undoWrong = engine.undo(dealCode, killerKeys[1]);
assert.strictEqual(undoWrong.error, 'not your exit to undo');
const undone = engine.undo(dealCode, innocentKey);
assert.ok(undone.ok);
assert.strictEqual(
  engine.roomOf(dealCode).players.find((p) => p.key === innocentKey).isOut,
  false,
);
const undoEmpty = engine.undo(dealCode, innocentKey);
assert.strictEqual(undoEmpty.error, 'nothing to undo');

// ---- accusation: both on a killer wins the round at once, even with
// another killer still at the table
const accCode = nextCode();
engine.start(accCode, seats(6), { killerCount: 2, roundMinutes: null });
const accRoom = engine.roomOf(accCode);
const accKillers = accRoom.players
  .filter((p) => p.role === 'killer')
  .map((p) => p.key);
const accInnocents = accRoom.players
  .filter((p) => p.role === 'innocent')
  .map((p) => p.key);
const targetKiller = accKillers[0];
const startAcc = engine.accuseStart(accCode, accInnocents[0], accInnocents[1]);
assert.ok(startAcc.ok);
const secondStart = engine.accuseStart(accCode, accInnocents[2], accInnocents[3]);
assert.strictEqual(secondStart.error, 'accusation in progress');
const pickFirst = engine.accusePick(accCode, accInnocents[0], targetKiller);
assert.ok(pickFirst.ok && pickFirst.waiting);
// The waiting state never leaks the first accuser's target.
const waitingView = engine.state(accCode, accInnocents[1]);
assert.strictEqual(waitingView.pendingAccusation.firstPicked, true);
assert.strictEqual(waitingView.pendingAccusation.myPick, null);
const pickSecond = engine.accusePick(accCode, accInnocents[1], targetKiller);
assert.ok(pickSecond.ok);
assert.strictEqual(engine.roomOf(accCode).status, 'finished');
assert.strictEqual(engine.roomOf(accCode).outcome, 'innocentsWin');
assert.strictEqual(
  engine.roomOf(accCode).players.find((p) => p.key === targetKiller).exit,
  'caught',
);
// The finished state reveals the killers to everyone.
assert.strictEqual(engine.state(accCode, accInnocents[2]).killerNames.length, 2);

// ---- accusation: both on an innocent throws both accusers out
const wrongCode = nextCode();
engine.start(wrongCode, seats(6), { killerCount: 1, roundMinutes: null });
const wrongRoom = engine.roomOf(wrongCode);
const wrongInnocents = wrongRoom.players
  .filter((p) => p.role === 'innocent')
  .map((p) => p.key);
engine.accuseStart(wrongCode, wrongInnocents[0], wrongInnocents[1]);
engine.accusePick(wrongCode, wrongInnocents[0], wrongInnocents[2]);
const wrongResult = engine.accusePick(wrongCode, wrongInnocents[1], wrongInnocents[2]);
assert.ok(wrongResult.ok);
const wrongAfter = engine.roomOf(wrongCode);
assert.strictEqual(wrongAfter.status, 'playing');
assert.strictEqual(
  wrongAfter.players.find((p) => p.key === wrongInnocents[0]).exit,
  'thrownOut',
);
assert.strictEqual(
  wrongAfter.players.find((p) => p.key === wrongInnocents[1]).exit,
  'thrownOut',
);

// ---- accusation: two different targets throws both accusers out
const splitCode = nextCode();
engine.start(splitCode, seats(6), { killerCount: 1, roundMinutes: null });
const splitRoom = engine.roomOf(splitCode);
const splitInnocents = splitRoom.players
  .filter((p) => p.role === 'innocent')
  .map((p) => p.key);
engine.accuseStart(splitCode, splitInnocents[0], splitInnocents[1]);
engine.accusePick(splitCode, splitInnocents[0], splitInnocents[2]);
engine.accusePick(splitCode, splitInnocents[1], splitInnocents[3]);
const splitAfter = engine.roomOf(splitCode);
assert.strictEqual(
  splitAfter.players.find((p) => p.key === splitInnocents[0]).isOut,
  true,
);
assert.strictEqual(
  splitAfter.players.find((p) => p.key === splitInnocents[1]).isOut,
  true,
);

// ---- accusation: cancel before both picks are in
const cancelCode = nextCode();
engine.start(cancelCode, seats(5), { killerCount: 1, roundMinutes: null });
const cancelRoom = engine.roomOf(cancelCode);
const cancelInnocents = cancelRoom.players
  .filter((p) => p.role === 'innocent')
  .map((p) => p.key);
engine.accuseStart(cancelCode, cancelInnocents[0], cancelInnocents[1]);
const cancelled = engine.accuseCancel(cancelCode, cancelInnocents[1]);
assert.ok(cancelled.ok);
assert.strictEqual(engine.roomOf(cancelCode).pendingAccusation, null);

// ---- parity: winking innocents down to the killer count hands the
// round to the killers
const parityCode = nextCode();
engine.start(parityCode, seats(4), { killerCount: 1, roundMinutes: null });
const parityRoom = engine.roomOf(parityCode);
const parityInnocents = parityRoom.players
  .filter((p) => p.role === 'innocent')
  .map((p) => p.key);
engine.wink(parityCode, parityInnocents[0]);
engine.wink(parityCode, parityInnocents[1]);
assert.strictEqual(engine.roomOf(parityCode).status, 'finished');
assert.strictEqual(engine.roomOf(parityCode).outcome, 'killersWin');

// ---- leave: the leaver is out, the table settles, and an empty table
// is abandoned instead of decided
const leaveCode = nextCode();
engine.start(leaveCode, seats(4), { killerCount: 1, roundMinutes: null });
const leaveRoom = engine.roomOf(leaveCode);
const leaverKey = leaveRoom.players[0].key;
const left = engine.leave(leaveCode, leaverKey, 'left');
assert.ok(left.ok);
assert.strictEqual(
  engine.roomOf(leaveCode).players.find((p) => p.key === leaverKey).exit,
  'left',
);
assert.strictEqual(
  engine.roomOf(leaveCode).players.find((p) => p.key === leaverKey).gone,
  true,
);

console.log('ghamzaOnline.test.js: all assertions passed');
