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
// groups, and a legal pot on the break keeps the breaker at the table;
// 8-ball on a LEGAL break = the breaker wins immediately (a break that
// pots the 8 and fouls is a loss); scratch on the break = foul, ball in
// hand for the opponent anywhere on the table.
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
// Cue-tip offset at full spin, as a fraction of the ball radius. The
// strike spin below is derived from this offset with the solid-sphere
// inertia (I = 2/5 m R^2): a tip offset (a, b) at cue speed V gives
// angular velocity (5 b V) / (2 R^2) about the lateral axis and
// (5 a V) / (2 R^2) about the vertical axis. At the maximum offset
// (0.5 R) the strike spin is 1.25x the rolling spin for that speed, so
// full follow over-spins (runs on) and full draw under-spins hard
// (pulls back) — the real mechanism, not a fudge factor.
const POOL_SPIN_MAX_OFFSET = 0.5;
// Spin kept by the cue ball through one ball-ball collision (the
// brief contact transfers only a little spin away).
const POOL_SPIN_KEEP_AFTER_CONTACT = 0.9;
// Throw: fraction of the cue ball's spin surface velocity at a
// ball-ball contact that is thrown onto the other ball (equal and
// opposite on the cue ball). This is how side spin deflects both balls
// at contact.
const POOL_SPIN_THROW = 0.12;
// Cushion spin transfer: fraction of the spin-induced contact-point
// velocity at a cushion that is turned into rebound tangential
// velocity. The cue ball's side spin is reduced by the same fraction
// at the bounce.
const POOL_CUSHION_SPIN = 0.25;
// Sidespin decay (per second) from spinning friction against the
// cloth. Side spin survives a long roll but is gone after a few
// seconds, so a cushion reached late feels less english.
const POOL_SPIN_DECAY = 0.15;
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
/// SPIN MODEL (real angular momentum, shared with
/// Kivoo lib/pool/pool_engine.dart): the strike puts angular velocity
/// on the cue ball from the cue-tip offset ([POOL_SPIN_MAX_OFFSET] of
/// the radius at full spin, solid-sphere inertia): top/back spin about
/// the lateral axis, side spin about the vertical axis. Each step the
/// ball's slip velocity at the cloth — u = v + ω × (0, 0, -R) — decides
/// what happens: while slipping, friction opposes u (not v) and its
/// torque spins the ball toward rolling (du/dt = 7/2 a for
/// I = 2/5 m R^2), so follow over-spins the ball forward after contact
/// and draw drags it back; once the slip is gone the ball rolls and the
/// spin locks to the roll. Side spin does not bend the ball on the
/// cloth (it cannot — it adds no slip there), but at a ball-ball
/// contact it throws both balls sideways ([POOL_SPIN_THROW]) and at a
/// cushion it turns part of the spin into rebound tangential velocity
/// ([POOL_CUSHION_SPIN]). Side spin decays slowly ([POOL_SPIN_DECAY]/s)
/// from spinning friction. With no spin the slip equals the velocity,
/// so a spinless shot behaves exactly as before.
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
    wx: 0,
    wy: 0,
    wz: 0,
    pocketed: !!b.pocketed,
    offTable: !!b.offTable,
  }));
  const cue = balls.find((b) => b.n === 0);
  const speed = power * POOL_MAX_CUE_SPEED;
  cue.vx = Math.cos(angle) * speed;
  cue.vy = Math.sin(angle) * speed;
  // Strike spin from the cue-tip offset: top/back spin about the
  // lateral axis (-sin, cos), side spin about the vertical axis.
  // (5·offset·V)/(2·R²) per axis for a solid sphere, with the offset
  // capped at POOL_SPIN_MAX_OFFSET of the radius.
  const spinTop =
    (5 * spinY * POOL_SPIN_MAX_OFFSET * speed) / (2 * POOL_BALL_RADIUS);
  cue.wx = spinTop * -Math.sin(angle);
  cue.wy = spinTop * Math.cos(angle);
  cue.wz =
    (-5 * spinX * POOL_SPIN_MAX_OFFSET * speed) / (2 * POOL_BALL_RADIUS);

  let firstContact = null;
  let firstContactStep = -1;
  let railAfterContact = false;
  const pocketed = [];
  // Pocket index (into POOL_POCKETS) for each ball in [pocketed], same
  // order — mirrors the client's pool_engine.dart `pocketedPockets`, so
  // call-pocket can check WHERE the 8 (or any ball) actually dropped.
  const pocketedPockets = [];
  const jumped = [];
  const trajectory = [];
  const frame = () =>
    balls.map((b) => [
      Math.round(b.x * 100) / 100,
      Math.round(b.y * 100) / 100,
    ]);
  trajectory.push(frame());

  const maxSteps = Math.round(POOL_MAX_SIM_SECONDS / POOL_TIME_STEP);
  let step = 0;
  let settled = false;
  while (step < maxSteps && !settled) {
    // 1. Cloth friction + spin, then integrate. For each ball the slip
    // velocity at the cloth contact point is u = v + ω × (0, 0, -R) =
    // (vx - wy·R, vy + wx·R). While slipping, friction opposes u with
    // magnitude POOL_FRICTION + POOL_DRAG·|v| (the same magnitude as
    // before, so a spinless shot is unchanged) and its torque
    // (αx = 5·ay/2R, αy = -5·ax/2R for I = 2/5 m R²) spins the ball
    // toward rolling; the slip then shrinks at 7/2 the friction rate,
    // so when |u| would vanish inside this step the ball snaps to its
    // rolling speed (Δv = 2/7 u) and the spin locks to the roll
    // (wx = -vy/R, wy = vx/R). Side spin decays slowly on its own.
    // Never zero the speed mid-slide: a drawing ball reverses through
    // zero instead of stopping.
    for (const b of balls) {
      if (!poolBallOnTable(b)) continue;
      b.wz *= 1 - POOL_SPIN_DECAY * POOL_TIME_STEP;
      let sp = poolBallSpeed(b);
      const ux = b.vx - b.wy * POOL_BALL_RADIUS;
      const uy = b.vy + b.wx * POOL_BALL_RADIUS;
      const slip = Math.sqrt(ux * ux + uy * uy);
      if (sp <= 0 && slip <= 0) continue;
      const mag = POOL_FRICTION + POOL_DRAG * sp;
      if (slip > 3.5 * mag * POOL_TIME_STEP) {
        // Sliding.
        const ax = (-mag * ux) / slip;
        const ay = (-mag * uy) / slip;
        b.vx += ax * POOL_TIME_STEP;
        b.vy += ay * POOL_TIME_STEP;
        b.wx += (5 / (2 * POOL_BALL_RADIUS)) * ay * POOL_TIME_STEP;
        b.wy += (-5 / (2 * POOL_BALL_RADIUS)) * ax * POOL_TIME_STEP;
      } else {
        // Rolling (or the last bit of slide, finished here).
        b.vx += (2 / 7) * ux;
        b.vy += (2 / 7) * uy;
        sp = poolBallSpeed(b);
        if (sp <= 0) {
          b.vx = 0;
          b.vy = 0;
        } else {
          let sp2 = Math.max(0, sp - mag * POOL_TIME_STEP);
          if (sp2 < POOL_STOP_SPEED) sp2 = 0;
          if (sp2 === 0) {
            b.vx = 0;
            b.vy = 0;
          } else {
            const k = sp2 / poolBallSpeed(b);
            b.vx *= k;
            b.vy *= k;
          }
        }
        b.wx = -b.vy / POOL_BALL_RADIUS;
        b.wy = b.vx / POOL_BALL_RADIUS;
      }
      b.x += b.vx * POOL_TIME_STEP;
      b.y += b.vy * POOL_TIME_STEP;
    }
    // 2. Pocket capture.
    for (const b of balls) {
      if (!poolBallOnTable(b)) continue;
      for (let pi = 0; pi < POOL_POCKETS.length; pi++) {
        const p = POOL_POCKETS[pi];
        const dx = b.x - p.x;
        const dy = b.y - p.y;
        if (dx * dx + dy * dy < p.radius * p.radius) {
          b.pocketed = true;
          b.vx = 0;
          b.vy = 0;
          pocketed.push(b.n);
          pocketedPockets.push(pi);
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
          // Side spin turns into rebound tangential velocity: the
          // contact-point slip at the left wall is -wz·R in y.
          if (b.wz !== 0) {
            b.vy += POOL_CUSHION_SPIN * b.wz * POOL_BALL_RADIUS;
            b.wz *= 1 - POOL_CUSHION_SPIN;
          }
          bounced = true;
        }
      } else if (b.x > POOL_TABLE_WIDTH - POOL_BALL_RADIUS) {
        if (!nearPocketOnVerticalWall(POOL_TABLE_WIDTH)) {
          b.x = POOL_TABLE_WIDTH - POOL_BALL_RADIUS;
          b.vx = -b.vx * POOL_CUSHION_RESTITUTION;
          // Right wall: contact-point slip is +wz·R in y.
          if (b.wz !== 0) {
            b.vy -= POOL_CUSHION_SPIN * b.wz * POOL_BALL_RADIUS;
            b.wz *= 1 - POOL_CUSHION_SPIN;
          }
          bounced = true;
        }
      }
      if (b.y < POOL_BALL_RADIUS) {
        if (!nearPocketOnHorizontalWall(0)) {
          b.y = POOL_BALL_RADIUS;
          b.vy = -b.vy * POOL_CUSHION_RESTITUTION;
          // Bottom wall: contact-point slip is +wz·R in x.
          if (b.wz !== 0) {
            b.vx -= POOL_CUSHION_SPIN * b.wz * POOL_BALL_RADIUS;
            b.wz *= 1 - POOL_CUSHION_SPIN;
          }
          bounced = true;
        }
      } else if (b.y > POOL_TABLE_HEIGHT - POOL_BALL_RADIUS) {
        if (!nearPocketOnHorizontalWall(POOL_TABLE_HEIGHT)) {
          b.y = POOL_TABLE_HEIGHT - POOL_BALL_RADIUS;
          b.vy = -b.vy * POOL_CUSHION_RESTITUTION;
          // Top wall: contact-point slip is -wz·R in x.
          if (b.wz !== 0) {
            b.vx += POOL_CUSHION_SPIN * b.wz * POOL_BALL_RADIUS;
            b.wz *= 1 - POOL_CUSHION_SPIN;
          }
          bounced = true;
        }
      }
      if (bounced) {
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
        a.vx -= impulse * nx;
        a.vy -= impulse * ny;
        c.vx += impulse * nx;
        c.vy += impulse * ny;
        // The cue ball's spin acts at every ball-ball contact: its
        // surface velocity at the contact point, ω × (R·n) (horizontal
        // part (-wz·R·ny, wz·R·nx), already tangential since
        // (ω × n) · n = 0), throws the other ball sideways and kicks
        // the cue ball the other way, and the contact costs the cue
        // ball some spin.
        const cueBall = a.n === 0 ? a : c.n === 0 ? c : null;
        if (cueBall !== null) {
          const other = cueBall === a ? c : a;
          const cnx = cueBall === a ? nx : -nx;
          const cny = cueBall === a ? ny : -ny;
          const tsx = -cueBall.wz * POOL_BALL_RADIUS * cny;
          const tsy = cueBall.wz * POOL_BALL_RADIUS * cnx;
          other.vx += POOL_SPIN_THROW * tsx;
          other.vy += POOL_SPIN_THROW * tsy;
          cueBall.vx -= POOL_SPIN_THROW * tsx;
          cueBall.vy -= POOL_SPIN_THROW * tsy;
          cueBall.wx *= POOL_SPIN_KEEP_AFTER_CONTACT;
          cueBall.wy *= POOL_SPIN_KEEP_AFTER_CONTACT;
          cueBall.wz *= POOL_SPIN_KEEP_AFTER_CONTACT;
        }
        // First contact of the cue ball: record it.
        if (cueBall !== null && firstContact === null) {
          firstContact = a.n === 0 ? c.n : a.n;
          firstContactStep = step;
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
    pocketedPockets,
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
/// their whole group before this shot. [opts.calledPocket] is the
/// pocket index the shooter called (into POOL_POCKETS, or null when the
/// client sent none); [opts.callPocketRequired] is true when the shooter
/// is on the 8 or the "Call Pocket on All Shots" event variant is on
/// for this game (the break is exempt — it is false there). Returns:
/// { foul, foulReason, eightPocketed, eightPocketIndex, shooterWins,
///   shooterLoses, endReason, assignedGroup, shooterContinues,
///   pocketed, jumped, firstContact }.
/// Foul codes: 'no-contact' | 'wrong-ball-first' | 'scratch' |
/// 'cue-off-table' | 'jumped' | 'no-rail' | 'wrong-pocket'. End
/// reasons: 'break-eight' | 'eight' | 'early-eight' | 'eight-foul' |
/// 'eight-off-table' | 'wrong-pocket'.
/// CALL-POCKET (server rule — mirrors the client's pool_engine.dart
/// except for the no-call case): potting the 8 in any pocket other than
/// the called one is a LOSS ('wrong-pocket'); potting a ball with no
/// ball of your own in the called pocket is a foul ('wrong-pocket')
/// when the variant is on. A MISSING call is NOT punished: old clients
/// never send one, so no-call keeps the legacy ruling (8 sunk legally =
/// win). A cheating client can dodge adjudication by omitting the call
/// — accepted pre-Blaze; the honest client always sends it, because
/// its UI blocks shooting on the 8 until a pocket is called.
function poolAnalyzeShot(opts) {
  const sim = opts.sim;
  const shooterGroup = opts.shooterGroup || null;
  const isBreak = !!opts.isBreak;
  const shooterOnEight = !!opts.shooterOnEight;
  const pocketed = sim.pocketed;
  const jumped = sim.jumped;
  const eightPocketed = sim.eightPocketed;
  const eightOffTable = sim.eightOffTable;
  const pocketedPockets = Array.isArray(sim.pocketedPockets)
    ? sim.pocketedPockets
    : [];
  // Where the 8 dropped (null when it did not drop).
  let eightPocketIndex = null;
  if (eightPocketed) {
    const i = pocketed.indexOf(8);
    if (i >= 0 && i < pocketedPockets.length) eightPocketIndex = pocketedPockets[i];
  }
  const calledPocket = Number.isInteger(opts.calledPocket)
    ? opts.calledPocket
    : null;
  const callPocketRequired = !!opts.callPocketRequired;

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
  let foul = foulReason !== null;

  // The 8-ball decides the game.
  let shooterWins = false;
  let shooterLoses = false;
  let endReason = null;
  if (eightOffTable) {
    shooterLoses = true;
    endReason = 'eight-off-table';
  } else if (eightPocketed) {
    if (isBreak && !foul) {
      // A LEGAL break that drops the 8 wins (Miniclip variant, kept on
      // purpose). A break that drops the 8 AND fouls is not a win:
      // potting the 8 on a foul shot is a loss, break included — the
      // scratch (or cue off the table, or a jumped ball) decides it.
      shooterWins = true;
      endReason = 'break-eight';
    } else if (isBreak) {
      shooterLoses = true;
      endReason = 'eight-foul';
    } else if (
      callPocketRequired &&
      calledPocket !== null &&
      eightPocketIndex !== null &&
      calledPocket !== eightPocketIndex
    ) {
      // Called a pocket and the 8 went elsewhere: loss. (No call at
      // all is NOT a loss — old clients never send one; see above.)
      shooterLoses = true;
      endReason = 'wrong-pocket';
    } else if (foul || !shooterOnEight) {
      shooterLoses = true;
      endReason = foul ? 'eight-foul' : 'early-eight';
    } else {
      shooterWins = true;
      endReason = 'eight';
    }
  }

  // Call-pocket on a non-8 shot: when a call is required and at least
  // one ball dropped, the called pocket must have received a ball —
  // otherwise it is a foul (turn passes with ball in hand). No call
  // sent = no adjudication (old clients). No pot = no violation.
  //
  // The call is ball-and-pocket, not pocket-only: when the shooter has
  // a group, a ball of THEIR group has to drop in the called pocket.
  // The opponent's ball in the called pocket does not satisfy the call
  // (and must not keep the shooter at the table). On an open table any
  // non-8 ball in the called pocket counts — the call carries only a
  // pocket index, so there is no ball to match against yet.
  if (
    !shooterWins &&
    !shooterLoses &&
    callPocketRequired &&
    pocketed.length &&
    !foulReason
  ) {
    let callMet = false;
    if (calledPocket === null) {
      // No call sent: not adjudicated (old clients never send one).
      callMet = true;
    } else {
      for (let i = 0; i < pocketed.length; i++) {
        const n = pocketed[i];
        if (n === 8) continue;
        const pocket = i < pocketedPockets.length ? pocketedPockets[i] : -1;
        if (pocket !== calledPocket) continue;
        if (shooterGroup === null || poolGroupOfBall(n) === shooterGroup) {
          callMet = true;
          break;
        }
      }
    }
    if (!callMet) foulReason = 'wrong-pocket';
  }
  // Recomputed AFTER the call-pocket check so a wrong-pocket foul on a
  // non-8 shot ends the turn and blocks group assignment.
  foul = foulReason !== null;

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
    } else {
      // Still an open table after a legal pot: that is the break (pots
      // on the break never assign groups), and a legal break pot keeps
      // the breaker at the table. Every other open-table pot assigns a
      // group above, so it does not reach this branch.
      shooterContinues = pocketed.some((n) => n !== 8);
    }
  }

  return {
    foul,
    foulReason,
    eightPocketed,
    eightPocketIndex,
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
  POOL_SPIN_MAX_OFFSET,
  POOL_SPIN_KEEP_AFTER_CONTACT,
  POOL_SPIN_THROW,
  POOL_CUSHION_SPIN,
  POOL_SPIN_DECAY,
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
