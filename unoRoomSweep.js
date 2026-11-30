// Deletes finished/abandoned Uno rooms from Firestore after their lifetime ends.
// Scope: ONLY the uno_rooms collection and its players subcollection.
// - finished room: deleted 48h after ended_at (the moment the game ended)
// - room without ended_at: deleted once expires_at (idle + 48h) has passed
// Runs hourly while this server process is up, so deletion can land up to
// about an hour after the 48h mark, and not at all while the server is down.
// Every failure is caught and recorded in `status`; nothing here can throw
// into the game server.
const { getAdmin } = require('./identity');

const ROOMS = 'uno_rooms';
const PLAYERS = 'players';
const LIFETIME_MS = 48 * 60 * 60 * 1000;
const INTERVAL_MS = 60 * 60 * 1000;
const PAGE = 50;
const MAX_PAGES = 20; // up to 1000 rooms per run, rest waits for the next hour

const status = { lastRunAt: null, lastDeleted: 0, totalDeleted: 0, lastError: '', skipped: '', runs: 0, failedRooms: 0 };

async function deleteRoom(ref) {
  // players first, paged, so a large subcollection is never left behind
  for (;;) {
    const players = await ref.collection(PLAYERS).limit(100).get();
    if (players.empty) break;
    for (const p of players.docs) await p.ref.delete();
  }
  await ref.delete();
}

let busy = false;
async function sweepOnce(now = Date.now()) {
  if (busy) return { skipped: 'busy' };
  busy = true;
  try {
  status.lastError = '';
  status.runs += 1;
  status.lastRunAt = new Date(now).toISOString();
  const adminApp = getAdmin();
  if (!adminApp) {
    status.skipped = 'no_admin';
    status.lastDeleted = 0;
    console.warn('uno sweep NOT running: Firebase admin unavailable (service account missing/invalid)');
    return { skipped: 'no_admin' };
  }
  status.skipped = '';
  const db = adminApp.firestore();
  const Ts = adminApp.firestore.Timestamp;
  const queries = [
    () => db.collection(ROOMS).where('ended_at', '<=', Ts.fromMillis(now - LIFETIME_MS)).orderBy('ended_at'),
    () => db.collection(ROOMS).where('expires_at', '<=', Ts.fromMillis(now)).orderBy('expires_at'),
  ];
  let deleted = 0;
  for (let qi = 0; qi < queries.length; qi++) {
    let cursor = null;
    for (let page = 0; page < MAX_PAGES; page++) {
      let snap;
      try {
        let query = queries[qi]().limit(PAGE);
        if (cursor) query = query.startAfter(cursor);
        snap = await query.get();
      } catch (e) {
        status.lastError = String(e && e.message ? e.message : e).slice(0, 200);
        break;
      }
      if (snap.empty) break;
      cursor = snap.docs[snap.docs.length - 1];
      for (const d of snap.docs) {
        // a finished room is governed by ended_at, never by later idle writes
        if (qi === 1 && d.get('ended_at')) continue;
        try {
          await deleteRoom(d.ref);
          deleted += 1;

        } catch (e) {
          status.failedRooms += 1;
          status.lastError = String(e && e.message ? e.message : e).slice(0, 200);
        }
      }
      if (snap.docs.length < PAGE) break;
    }
  }
  status.lastDeleted = deleted;
  status.totalDeleted += deleted;
  if (deleted) console.log('uno sweep deleted', deleted);
  return { deleted };
  } finally { busy = false; }
}

function startUnoRoomSweep() {
  const run = () => sweepOnce().catch((e) => {
    status.lastError = String(e && e.message ? e.message : e).slice(0, 200);
    console.warn('uno sweep failed:', status.lastError);
  });
  const first = setTimeout(run, 60 * 1000);
  if (first.unref) first.unref();
  const t = setInterval(run, INTERVAL_MS);
  if (t.unref) t.unref();
}

// Counters only: no secrets, no room or user data.
function sweepStatus() {
  return { ...status };
}

module.exports = { startUnoRoomSweep, sweepOnce, sweepStatus };
