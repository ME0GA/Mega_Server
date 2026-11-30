// Deletes finished/abandoned Uno rooms from Firestore after their lifetime ends.
// Scope: ONLY the uno_rooms collection and its players subcollection.
// - finished room: deleted 48h after ended_at (the moment the game ended)
// - room without ended_at: deleted once expires_at (idle + 48h) has passed
// Runs hourly while this server process is up, so deletion can land up to
// about an hour after the 48h mark, and not at all while the server is down.
const { getAdmin } = require('./identity');

const ROOMS = 'uno_rooms';
const PLAYERS = 'players';
const LIFETIME_MS = 48 * 60 * 60 * 1000;
const INTERVAL_MS = 60 * 60 * 1000;
const MAX_PER_RUN = 50;

async function deleteRoom(db, ref) {
  const players = await ref.collection(PLAYERS).get();
  for (const p of players.docs) await p.ref.delete();
  await ref.delete();
}

async function sweepOnce(now = Date.now()) {
  const adminApp = getAdmin();
  if (!adminApp) return { skipped: 'no_admin' };
  const db = adminApp.firestore();
  const cutoffEnded = adminApp.firestore.Timestamp.fromMillis(now - LIFETIME_MS);
  const nowTs = adminApp.firestore.Timestamp.fromMillis(now);
  let deleted = 0;
  const seen = new Set();
  const finished = await db.collection(ROOMS).where('ended_at', '<=', cutoffEnded).limit(MAX_PER_RUN).get();
  for (const d of finished.docs) {
    if (deleted >= MAX_PER_RUN) break;
    seen.add(d.id);
    await deleteRoom(db, d.ref);
    deleted += 1;
  }
  const idle = await db.collection(ROOMS).where('expires_at', '<=', nowTs).limit(MAX_PER_RUN).get();
  for (const d of idle.docs) {
    if (deleted >= MAX_PER_RUN || seen.has(d.id)) continue;
    // a finished room is governed by ended_at, never by later idle writes
    if (d.get('ended_at')) continue;
    await deleteRoom(db, d.ref);
    deleted += 1;
  }
  return { deleted };
}

function startUnoRoomSweep() {
  const run = () => sweepOnce().then(
    (r) => { if (r && r.deleted) console.log('uno sweep deleted', r.deleted); },
    (e) => console.warn('uno sweep failed:', e && e.message ? e.message : e),
  );
  const first = setTimeout(run, 60 * 1000);
  if (first.unref) first.unref();
  const t = setInterval(run, INTERVAL_MS);
  if (t.unref) t.unref();
}

module.exports = { startUnoRoomSweep, sweepOnce };
