// Run: node test/pool_rules.test.js
// Rules-only tests for poolPhysics.poolAnalyzeShot — no sockets, no io.
// Each case names the rule it pins; the first four pin the 8-ball rules
// that used to be wrong (break pot continuation, 8 on a foul break,
// call-pocket ball-and-pocket, group hand-over).
const assert = require('assert');
const P = require('../poolPhysics');

// A rigged sim: the rack, plus the shot facts the rules read. The real
// sim cannot be forced to drop a given ball, and these tests are about
// the rules, not the physics.
function rig(over = {}) {
  return Object.assign({
    balls: P.poolRackedBalls(),
    firstContact: 1,
    pocketed: [],
    pocketedPockets: [],
    jumped: [],
    railAfterContact: true,
    simSeconds: 1,
    trajectory: [],
    cuePocketed: false,
    cueOffTable: false,
    eightPocketed: false,
    eightOffTable: false,
  }, over);
}

function analyze(opts) {
  return P.poolAnalyzeShot(Object.assign({
    shooterSeat: 0,
    shooterGroup: null,
    isBreak: false,
    shooterOnEight: false,
  }, opts));
}

let n = 0;
function ok(name, fn) {
  fn();
  n++;
  console.log('  ok  ' + name);
}

console.log('pool rules');

// --- break -----------------------------------------------------------
ok('a legal pot on the break keeps the breaker at the table', () => {
  const out = analyze({
    isBreak: true,
    sim: rig({ pocketed: [3], pocketedPockets: [1] }),
  });
  assert.strictEqual(out.foul, false, 'no foul');
  assert.strictEqual(out.assignedGroup, null, 'table stays open');
  assert.strictEqual(out.shooterContinues, true, 'shoot again');
});

ok('a dry break hands the table over', () => {
  const out = analyze({ isBreak: true, sim: rig() });
  assert.strictEqual(out.foul, false);
  assert.strictEqual(out.shooterContinues, false);
});

ok('a break scratch does not keep the breaker at the table', () => {
  const out = analyze({
    isBreak: true,
    sim: rig({ pocketed: [3], pocketedPockets: [1], cuePocketed: true }),
  });
  assert.strictEqual(out.foulReason, 'scratch');
  assert.strictEqual(out.shooterContinues, false);
});

// --- 8 on the break ---------------------------------------------------
ok('8 on a legal break wins', () => {
  const out = analyze({
    isBreak: true,
    sim: rig({ pocketed: [8], pocketedPockets: [4], eightPocketed: true }),
  });
  assert.strictEqual(out.shooterWins, true);
  assert.strictEqual(out.endReason, 'break-eight');
});

ok('8 on the break WITH a scratch is a loss, not a win', () => {
  const out = analyze({
    isBreak: true,
    sim: rig({
      pocketed: [8], pocketedPockets: [4], eightPocketed: true, cuePocketed: true,
    }),
  });
  assert.strictEqual(out.foulReason, 'scratch');
  assert.strictEqual(out.shooterWins, false, 'a foul break must not win');
  assert.strictEqual(out.shooterLoses, true);
  assert.strictEqual(out.endReason, 'eight-foul');
});

ok('8 on the break with a jumped object ball is a loss', () => {
  const out = analyze({
    isBreak: true,
    sim: rig({ pocketed: [8], pocketedPockets: [4], eightPocketed: true, jumped: [4] }),
  });
  assert.strictEqual(out.shooterWins, false);
  assert.strictEqual(out.endReason, 'eight-foul');
});

ok('8 on the break with the cue ball off the table is a loss', () => {
  const out = analyze({
    isBreak: true,
    sim: rig({
      pocketed: [8], pocketedPockets: [4], eightPocketed: true, cueOffTable: true,
    }),
  });
  assert.strictEqual(out.shooterWins, false);
  assert.strictEqual(out.endReason, 'eight-foul');
});

// --- call pocket ------------------------------------------------------
ok('own ball in the called pocket passes the call', () => {
  const out = analyze({
    shooterGroup: 'solids',
    sim: rig({ firstContact: 3, pocketed: [3], pocketedPockets: [5] }),
    calledPocket: 5,
    callPocketRequired: true,
  });
  assert.strictEqual(out.foul, false);
  assert.strictEqual(out.shooterContinues, true);
});

ok("the opponent's ball in the called pocket is a wrong-pocket foul", () => {
  const out = analyze({
    shooterGroup: 'solids',
    sim: rig({ firstContact: 3, pocketed: [3, 9], pocketedPockets: [1, 5] }),
    calledPocket: 5,
    callPocketRequired: true,
  });
  assert.strictEqual(out.foul, true);
  assert.strictEqual(out.foulReason, 'wrong-pocket');
  assert.strictEqual(out.shooterContinues, false, 'a wrong-pocket foul ends the turn');
});

ok('nothing in the called pocket is a wrong-pocket foul', () => {
  const out = analyze({
    shooterGroup: 'solids',
    sim: rig({ firstContact: 3, pocketed: [3], pocketedPockets: [2] }),
    calledPocket: 5,
    callPocketRequired: true,
  });
  assert.strictEqual(out.foulReason, 'wrong-pocket');
});

ok('a missing call is not adjudicated', () => {
  const out = analyze({
    shooterGroup: 'solids',
    sim: rig({ firstContact: 3, pocketed: [3], pocketedPockets: [2] }),
    calledPocket: null,
    callPocketRequired: true,
  });
  assert.strictEqual(out.foul, false);
});

ok('8 in the wrong called pocket is a loss', () => {
  const out = analyze({
    shooterGroup: 'solids',
    shooterOnEight: true,
    sim: rig({ firstContact: 8, pocketed: [8], pocketedPockets: [1], eightPocketed: true }),
    calledPocket: 5,
    callPocketRequired: true,
  });
  assert.strictEqual(out.shooterLoses, true);
  assert.strictEqual(out.endReason, 'wrong-pocket');
});

// --- group hand-over --------------------------------------------------
ok('a legal open-table pot assigns the shooter and hands over the other group', () => {
  // The engine reports only the shooter's group; partyGames.js applies
  // the complement to the other seat. This pins the value it derives.
  const out = analyze({
    sim: rig({ firstContact: 2, pocketed: [11], pocketedPockets: [0] }),
  });
  assert.strictEqual(out.assignedGroup, 'stripes');
});

ok('no assignment on a foul, and no continuation', () => {
  const out = analyze({
    sim: rig({ firstContact: 2, pocketed: [11], pocketedPockets: [0], cuePocketed: true }),
  });
  assert.strictEqual(out.assignedGroup, null);
  assert.strictEqual(out.shooterContinues, false);
});

console.log(n + ' rules tests passed');
