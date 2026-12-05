'use strict';
// 8 Ball Pool physics + shot-legality rules for Kivoo rooms.
// Server-authoritative: the client never simulates a shot, validates or
// decides — it renders the state and plays back the sampled trajectory
// this sim returns.
//
// SHARED CONSTANTS: copy-pasted from Kivoo lib/pool/pool_engine.dart.
// Keep the numbers identical in both files when tuning.
//
// Variant implemented (Miniclip 8 Ball Pool style): 2 players, 15 object
// balls (solids 1-7, 8-ball, stripes 9-15) + cue ball. Standard triangle
// rack, apex on the foot spot, 8-ball in the center, one corner solid +
// one corner stripe. Break: balls pocketed on the break do NOT assign
// groups; 8-ball on the break = the breaker wins immediately; scratch on
// the break = foul, ball in hand for the opponent anywhere on the table.
// Open table until a player legally pockets a ball of one group (not on
// the break). Legal shot: cue ball must FIRST contact a ball of your
// group (any ball except the 8 on an open table; the 8 when on the 8),
// and AFTER contact at least one ball must hit a rail or be pocketed.
// Fouls (opponent gets ball in hand): scratch, wrong ball first, no rail
// after contact, no ball contacted, cue ball off the table. A jumped
// object ball stays down (counts as pocketed) AND is a foul. Pocketing
// the 8 early, pocketing the 8 on a foul shot, pocketing the 8 + scratch,
// or the 8 off the table = LOSS. Pocketing the 8 legally while on the 8
// = WIN. Single game per room in v1 (no rematch).

// Playfield size in table units (2:1).
const POOL_TABLE_WIDTH = 100;
const POOL_TABLE_HEIGHT = 50;
// Ball radius in table units.
const POOL_BALL_RADIUS = 1.125;
// Pocket capture radius: a ball is pocketed when its center comes within
// this distance of a pocket center.
const POOL_POCKET_RADIUS_CORNER = 2.2;
const POOL_POCKET_RADIUS_SIDE = 2.0;
// Cushion restitution (velocity kept after a cushion bounce).
const POOL_CUSHION_RESTITUTION = 0.72;
// Ball-ball restitution (equal masses, elastic-ish).
const POOL_BALL_RESTITUTION = 0.96;
// Rolling friction: linear deceleration in units/s^2 at low speed.
const POOL_FRICTION = 1.6;
// Speed-proportional drag (per second): cloth + air resistance, so a
// hard shot settles in roughly 4-6s instead of rolling for half a
// minute. A full-power break settles in ~6.4s in the Dart twin.
const POOL_DRAG = 0.30;
// Below this speed (units/s) a ball is treated as stopped.
const POOL_STOP_SPEED = 0.05;
// Fixed simulation timestep.
const POOL_TIME_STEP = 1 / 120;
// Longest a shot may simulate (seconds).
const POOL_MAX_SIM_SECONDS = 15;
// Cue-ball speed (units/s) at full power (power = 1).
const POOL_MAX_CUE_SPEED = 70;
// Trajectory sampling rate (frames per sim second) and cap.
const POOL_TRAJECTORY_FPS = 30;
const POOL_MAX_TRAJECTORY_FRAMES = 450;
// Head string x (the kitchen is x < this) and foot spot x (rack apex).
const POOL_HEAD_STRING_X = 25;
const POOL_FOOT_SPOT_X = 75;

// The six standard pockets: corners + side middles.
const POOL_POCKETS = [
  { x: 0, y: 0, radius: POOL_POCKET_RADIUS_CORNER },
  { x: POOL_TABLE_WIDTH / 2, y: 0, radius: POOL_POCKET_RADIUS_SIDE },
  { x: POOL_TABLE_WIDTH, y: 0, radius: POOL_POCKET_RADIUS_CORNER },
  { x: 0, y: POOL_TABLE_HEIGHT, radius: POOL_POCKET_RADIUS_CORNER },
  { x: POOL_TABLE_WIDTH / 2, y: POOL_TABLE_HEIGHT, radius: POOL_POCKET_RADIUS_SIDE },
  { x: POOL_TABLE_WIDTH, y: POOL_TABLE_HEIGHT, radius: POOL_POCKET_RADIUS_CORNER },
];

/// Group of ball [n]: 'solids' (1-7), 'stripes' (9-15), 'eight' (8),
/// 'cue' (0). Null for anything else.
function poolGroupOfBall(n) {
  if (n === 0) return 'cue';
  if (n >= 1 && n <= 7) return 'solids';
  if (n === 8) return 'eight';
  if (n >= 9 && n <= 15) return 'stripes';
  return null;
}

/// The standard rack. Row k (0-based) has k+1 balls, apex ball 1 on the
/// foot spot, 8-ball in the center (row 2, middle), corners one solid
/// (5) and one stripe (15). The cue ball starts in the kitchen.
function poolRackedBalls() {
  const rows = [
    [1],
    [9, 2],
    [10, 8, 3],
    [4, 7, 14, 11],
    [5, 6, 13, 12, 15],
  ];
  const balls = [{ n: 0, x: 20, y: POOL_TABLE_HEIGHT / 2, vx: 0, vy: 0, pocketed: false, offTable: false }];
  const rowDx = POOL_BALL_RADIUS * Math.sqrt(3);
  for (let k = 0; k < rows.length; k++) {
    for (let j = 0; j < rows[k].length; j++) {
      balls.push({
        n: rows[k][j],
        x: POOL_FOOT_SPOT_X + k * rowDx,
        y: POOL_TABLE_HEIGHT / 2 + (j - k / 2) * 2 * POOL_BALL_RADIUS,
        vx: 0,
        vy: 0,
        pocketed: false,
        offTable: false,
      });
    }
  }
  balls.sort((a, b) => a.n - b.n);
  return balls;
}

function poolBallSpeed(b) {
  return Math.sqrt(b.vx * b.vx + b.vy * b.vy);
}

function poolBallOnTable(b) {
  return !b.pocketed && !b.offTable;
}

/// Simulates one shot from [start] (ball-number order, cue first).
/// The cue ball is struck along [opts.angle] (radians) with
/// [opts.power] 0..1 and spin [opts.spinX]/[opts.spinY] (-1..1).
/// Only the cue ball gets an initial velocity; everything else moves
/// through collisions.
///
/// SPIN MODEL (approximation, documented): side spin (spinX) deflects
/// the cue ball sideways on its first ball contact (a small velocity
/// added perpendicular to the shot direction) and rotates the cue
/// ball's cushion rebounds a little; top/back spin (spinY) adds
/// follow/draw — a velocity along the shot direction on first contact
/// — and reduces the cue ball's rolling friction afterwards, so follow
/// runs on and draw pulls back. Real spin is a full angular-momentum
/// model; this is a playable stand-in with the same feel.
function poolSimulate(start, opts) {
  const angle = opts.angle;
  const power = Math.max(0, Math.min(1, opts.power || 0));
  const spinX = Math.max(-1, Math.min(1, opts.spinX || 0));
  const spinY = Math.max(-1, Math.min(1, opts.spinY || 0));
  const balls = start.map((b) => ({
    n: b.n,
    x: b.x,
    y: b.y,
    vx: 0,
    vy: 0,
    pocketed: !!b.pocketed,
    offTable: !!b.offTable,
  }));
  const cue = balls.find((b) => b.n === 0);
  const speed = power * POOL_MAX_CUE_SPEED;
  cue.vx = Math.cos(angle) * speed;
  cue.vy = Math.sin(angle) * speed;
  const shotDirX = Math.cos(angle);
  const shotDirY = Math.sin(angle);

  let firstContact = null;
  let firstContactStep = -1;
  let railAfterContact = false;
  const pocketed = [];
  const jumped = [];
  const trajectory = [];
  const frame = () =>
    balls.map((b) => [
      Math.round(b.x * 100) / 100,
      Math.round(b.y * 100) / 100,
    ]);
  trajectory.push(frame());

  let spinApplied = false;
  // Friction multiplier for the cue ball once spin is on it (follow/draw
  // keep it rolling longer). Set at first contact.
  let cueFrictionFactor = 1;

  const maxSteps = Math.round(POOL_MAX_SIM_SECONDS / POOL_TIME_STEP);
  let step = 0;
  let settled = false;
  while (step < maxSteps && !settled) {
    // 1. Friction then integrate.
    for (const b of balls) {
      if (!poolBallOnTable(b)) continue;
      let sp = poolBallSpeed(b);
      if (sp <= 0) continue;
      const drag = POOL_FRICTION + POOL_DRAG * sp;
      const friction = b.n === 0 ? drag * cueFrictionFactor : drag;
      sp = Math.max(0, sp - friction * POOL_TIME_STEP);
      if (sp < POOL_STOP_SPEED) sp = 0;
      if (sp === 0) {
        b.vx = 0;
        b.vy = 0;
      } else {
        const k = sp / poolBallSpeed(b);
        b.vx *= k;
        b.vy *= k;
      }
      b.x += b.vx * POOL_TIME_STEP;
      b.y += b.vy * POOL_TIME_STEP;
    }
    // 2. Pocket capture.
    for (const b of balls) {
      if (!poolBallOnTable(b)) continue;
      for (const p of POOL_POCKETS) {
        const dx = b.x - p.x;
        const dy = b.y - p.y;
        if (dx * dx + dy * dy < p.radius * p.radius) {
          b.pocketed = true;
          b.vx = 0;
          b.vy = 0;
          pocketed.push(b.n);
          break;
        }
      }
    }
    // 3. Cushion bounces. Near a pocket mouth the cushion is open (the
    // ball can drop in); otherwise the ball bounces with restitution.
    // A ball that slips out through a mouth without being captured is
    // caught by the off-table check below.
    for (const b of balls) {
      if (!poolBallOnTable(b)) continue;
      let bounced = false;
      const nearPocketOnVerticalWall = (x) => {
        for (const p of POOL_POCKETS) {
          if (Math.abs(p.x - x) < 0.01 && Math.abs(b.y - p.y) < p.radius) {
            return true;
          }
        }
        return false;
      };
      const nearPocketOnHorizontalWall = (y) => {
        for (const p of POOL_POCKETS) {
          if (Math.abs(p.y - y) < 0.01 && Math.abs(b.x - p.x) < p.radius) {
            return true;
          }
        }
        return false;
      };
      if (b.x < POOL_BALL_RADIUS) {
        if (!nearPocketOnVerticalWall(0)) {
          b.x = POOL_BALL_RADIUS;
          b.vx = -b.vx * POOL_CUSHION_RESTITUTION;
          bounced = true;
        }
      } else if (b.x > POOL_TABLE_WIDTH - POOL_BALL_RADIUS) {
        if (!nearPocketOnVerticalWall(POOL_TABLE_WIDTH)) {
          b.x = POOL_TABLE_WIDTH - POOL_BALL_RADIUS;
          b.vx = -b.vx * POOL_CUSHION_RESTITUTION;
          bounced = true;
        }
      }
      if (b.y < POOL_BALL_RADIUS) {
        if (!nearPocketOnHorizontalWall(0)) {
          b.y = POOL_BALL_RADIUS;
          b.vy = -b.vy * POOL_CUSHION_RESTITUTION;
          bounced = true;
        }
      } else if (b.y > POOL_TABLE_HEIGHT - POOL_BALL_RADIUS) {
        if (!nearPocketOnHorizontalWall(POOL_TABLE_HEIGHT)) {
          b.y = POOL_TABLE_HEIGHT - POOL_BALL_RADIUS;
          b.vy = -b.vy * POOL_CUSHION_RESTITUTION;
          bounced = true;
        }
      }
      if (bounced) {
        // Side spin rotates the cue ball's cushion rebound a little.
        if (b.n === 0 && spinX !== 0) {
          const rot = spinX * 0.1;
          const c = Math.cos(rot);
          const si = Math.sin(rot);
          const vx = b.vx * c - b.vy * si;
          const vy = b.vx * si + b.vy * c;
          b.vx = vx;
          b.vy = vy;
        }
        if (firstContact !== null && step > firstContactStep) {
          railAfterContact = true;
        }
      }
    }
    // 4. Off the table (jumped through a pocket mouth or over a rail).
    for (const b of balls) {
      if (!poolBallOnTable(b)) continue;
      if (
        b.x < -POOL_BALL_RADIUS ||
        b.x > POOL_TABLE_WIDTH + POOL_BALL_RADIUS ||
        b.y < -POOL_BALL_RADIUS ||
        b.y > POOL_TABLE_HEIGHT + POOL_BALL_RADIUS
      ) {
        b.offTable = true;
        b.vx = 0;
        b.vy = 0;
        jumped.push(b.n);
      }
    }
    // 5. Ball-ball collisions (equal masses, restitution).
    for (let i = 0; i < balls.length; i++) {
      const a = balls[i];
      if (!poolBallOnTable(a)) continue;
      for (let j = i + 1; j < balls.length; j++) {
        const c = balls[j];
        if (!poolBallOnTable(c)) continue;
        const dx = c.x - a.x;
        const dy = c.y - a.y;
        const minDist = 2 * POOL_BALL_RADIUS;
        const dist2 = dx * dx + dy * dy;
        if (dist2 >= minDist * minDist || dist2 === 0) continue;
        const dist = Math.sqrt(dist2);
        const nx = dx / dist;
        const ny = dy / dist;
        // Separate the overlap so resting balls do not stick.
        const overlap = (minDist - dist) / 2;
        a.x -= nx * overlap;
        a.y -= ny * overlap;
        c.x += nx * overlap;
        c.y += ny * overlap;
        // Impulse along the line of centers when approaching.
        const rvn = (c.vx - a.vx) * nx + (c.vy - a.vy) * ny;
        if (rvn >= 0) continue;
        const impulse = (-(1 + POOL_BALL_RESTITUTION) * rvn) / 2;
        const aSpeedBefore = poolBallSpeed(a);
        const cSpeedBefore = poolBallSpeed(c);
        a.vx -= impulse * nx;
        a.vy -= impulse * ny;
        c.vx += impulse * nx;
        c.vy += impulse * ny;
        // First contact of the cue ball: record it, then put the spin
        // on the cue ball (once per shot).
        const cueBall = a.n === 0 ? a : c.n === 0 ? c : null;
        if (cueBall !== null && firstContact === null) {
          firstContact = a.n === 0 ? c.n : a.n;
          firstContactStep = step;
          if (!spinApplied && (spinX !== 0 || spinY !== 0)) {
            spinApplied = true;
            const before = cueBall === a ? aSpeedBefore : cSpeedBefore;
            // Follow/draw along the shot direction, side spin across it.
            cueBall.vx += shotDirX * spinY * 0.22 * before;
            cueBall.vy += shotDirY * spinY * 0.22 * before;
            cueBall.vx += -shotDirY * spinX * 0.1 * before;
            cueBall.vy += shotDirX * spinX * 0.1 * before;
            cueFrictionFactor = Math.max(
              0.5,
              Math.min(1, 1 - 0.35 * Math.abs(spinY) - 0.15 * Math.abs(spinX)),
            );
          }
        }
      }
    }
    step++;
    // Sample the trajectory at ~30 fps plus the final frame.
    if (step % 4 === 0 && trajectory.length < POOL_MAX_TRAJECTORY_FRAMES) {
      trajectory.push(frame());
    }
    settled = balls.every(
      (b) => !poolBallOnTable(b) || poolBallSpeed(b) < POOL_STOP_SPEED,
    );
  }
  if (trajectory.length < POOL_MAX_TRAJECTORY_FRAMES) {
    trajectory.push(frame());
  }
  return {
    balls,
    firstContact,
    pocketed,
    jumped,
    railAfterContact,
    simSeconds: step * POOL_TIME_STEP,
    trajectory,
    cuePocketed: balls.find((b) => b.n === 0).pocketed,
    cueOffTable: balls.find((b) => b.n === 0).offTable,
    eightPocketed: pocketed.includes(8),
    eightOffTable: jumped.includes(8),
  };
}

/// Decides a shot from its simulation. [opts.shooterGroup] is the
/// shooter's assigned group or null for an open table; [opts.isBreak]
/// marks the break shot (pocketed balls do not assign groups);
/// [opts.shooterOnEight] is true when the shooter had already cleared
/// their whole group before this shot. Returns:
/// { foul, foulReason, eightPocketed, shooterWins, shooterLoses,
///   endReason, assignedGroup, shooterContinues, pocketed, jumped,
///   firstContact }.
/// Foul codes: 'no-contact' | 'wrong-ball-first' | 'scratch' |
/// 'cue-off-table' | 'jumped' | 'no-rail'. End reasons: 'break-eight' |
/// 'eight' | 'early-eight' | 'eight-foul' | 'eight-off-table'.
function poolAnalyzeShot(opts) {
  const sim = opts.sim;
  const shooterGroup = opts.shooterGroup || null;
  const isBreak = !!opts.isBreak;
  const shooterOnEight = !!opts.shooterOnEight;
  const pocketed = sim.pocketed;
  const jumped = sim.jumped;
  const eightPocketed = sim.eightPocketed;
  const eightOffTable = sim.eightOffTable;

  // Fouls, in the order they are reported: wrong ball first (it happens
  // before anything else on the shot), then the cue ball dropping or
  // jumping off, then no contact at all, then a jumped object ball, and
  // finally no rail after contact.
  let foulReason = null;
  if (sim.firstContact !== null && sim.firstContact !== undefined) {
    if (shooterOnEight) {
      if (sim.firstContact !== 8) foulReason = 'wrong-ball-first';
    } else if (shooterGroup !== null) {
      if (poolGroupOfBall(sim.firstContact) !== shooterGroup) {
        foulReason = 'wrong-ball-first';
      }
    } else if (sim.firstContact === 8) {
      // Open table (including the break): the 8 may not be hit first.
      foulReason = 'wrong-ball-first';
    }
  }
  if (!foulReason && sim.cuePocketed) foulReason = 'scratch';
  if (!foulReason && sim.cueOffTable) foulReason = 'cue-off-table';
  if (!foulReason && (sim.firstContact === null || sim.firstContact === undefined)) {
    foulReason = 'no-contact';
  }
  if (!foulReason && jumped.length) foulReason = 'jumped';
  if (
    !foulReason &&
    sim.firstContact !== null &&
    sim.firstContact !== undefined &&
    !sim.railAfterContact &&
    pocketed.length === 0
  ) {
    foulReason = 'no-rail';
  }
  const foul = foulReason !== null;

  // The 8-ball decides the game.
  let shooterWins = false;
  let shooterLoses = false;
  let endReason = null;
  if (eightOffTable) {
    shooterLoses = true;
    endReason = 'eight-off-table';
  } else if (eightPocketed) {
    if (isBreak) {
      shooterWins = true;
      endReason = 'break-eight';
    } else if (foul || !shooterOnEight) {
      shooterLoses = true;
      endReason = foul ? 'eight-foul' : 'early-eight';
    } else {
      shooterWins = true;
      endReason = 'eight';
    }
  }

  // Group assignment: only on a legal (non-foul) non-break shot, from
  // the first non-8 ball pocketed, and only while the table is open.
  let assignedGroup = null;
  if (!isBreak && shooterGroup === null && !foul && !eightPocketed) {
    for (const n of pocketed) {
      const g = poolGroupOfBall(n);
      if (g === 'solids' || g === 'stripes') {
        assignedGroup = g;
        break;
      }
    }
  }

  // The shooter continues only on a legal shot that pocketed one of
  // their own (or, on an open table, any non-8 ball, which also assigns
  // the group). A foul or a finished game ends the turn.
  let shooterContinues = false;
  if (!foul && !shooterWins && !shooterLoses) {
    const effectiveGroup = assignedGroup || shooterGroup;
    if (effectiveGroup !== null) {
      shooterContinues = pocketed.some(
        (n) => poolGroupOfBall(n) === effectiveGroup,
      );
    }
  }

  return {
    foul,
    foulReason,
    eightPocketed,
    shooterWins,
    shooterLoses,
    endReason,
    assignedGroup,
    shooterContinues,
    pocketed,
    jumped,
    firstContact: sim.firstContact,
  };
}

/// Is the shooter on the 8? True when their group is assigned and every
/// ball of that group is down (pocketed or jumped).
function poolIsOnEight(group, balls) {
  if (group !== 'solids' && group !== 'stripes') return false;
  for (const b of balls) {
    if (poolGroupOfBall(b.n) === group && poolBallOnTable(b)) return false;
  }
  return true;
}

/// Balls of [group] still on the table.
function poolBallsRemaining(group, balls) {
  if (group !== 'solids' && group !== 'stripes') {
    return balls.filter((b) => b.n >= 1 && b.n <= 15 && poolBallOnTable(b)).length;
  }
  let n = 0;
  for (const b of balls) {
    if (poolGroupOfBall(b.n) === group && poolBallOnTable(b)) n++;
  }
  return n;
}

/// Ball-in-hand placement check: inside the playfield, not overlapping
/// another ball, not inside a pocket. (Near a pocket mouth is fine —
/// only overlap / pocket checks apply.)
function poolPlacementValid(balls, x, y) {
  if (
    x < POOL_BALL_RADIUS ||
    x > POOL_TABLE_WIDTH - POOL_BALL_RADIUS ||
    y < POOL_BALL_RADIUS ||
    y > POOL_TABLE_HEIGHT - POOL_BALL_RADIUS
  ) {
    return false;
  }
  for (const p of POOL_POCKETS) {
    const dx = x - p.x;
    const dy = y - p.y;
    if (dx * dx + dy * dy < p.radius * p.radius) return false;
  }
  for (const b of balls) {
    if (!poolBallOnTable(b) || b.n === 0) continue;
    const dx = x - b.x;
    const dy = y - b.y;
    if (dx * dx + dy * dy < 4 * POOL_BALL_RADIUS * POOL_BALL_RADIUS) {
      return false;
    }
  }
  return true;
}

module.exports = {
  POOL_TABLE_WIDTH,
  POOL_TABLE_HEIGHT,
  POOL_BALL_RADIUS,
  POOL_POCKET_RADIUS_CORNER,
  POOL_POCKET_RADIUS_SIDE,
  POOL_CUSHION_RESTITUTION,
  POOL_BALL_RESTITUTION,
  POOL_FRICTION,
  POOL_DRAG,
  POOL_STOP_SPEED,
  POOL_TIME_STEP,
  POOL_MAX_SIM_SECONDS,
  POOL_MAX_CUE_SPEED,
  POOL_TRAJECTORY_FPS,
  POOL_MAX_TRAJECTORY_FRAMES,
  POOL_HEAD_STRING_X,
  POOL_FOOT_SPOT_X,
  POOL_POCKETS,
  poolGroupOfBall,
  poolRackedBalls,
  poolSimulate,
  poolAnalyzeShot,
  poolIsOnEight,
  poolBallsRemaining,
  poolPlacementValid,
};
