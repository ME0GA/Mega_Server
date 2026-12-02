// حذف الحسابات النهائي بعد فترة السماح (14 يوم).
// العميل بيكتب deletionRequestedAt و deletionPurgeAfter على users/{uid} بعد ما
// اللاعب يأكد الحذف بالباسوورد وبرابط الإيميل. تسجيل الدخول تاني بيمسحهم.
// هنا بنمسح الحسابات اللي عدى موعدها: حساب Firebase Auth، اسم المستخدم،
// ومستند المستخدم بكل ما تحته. بيشتغل كل ساعة، ولو مفيش FIREBASE_SERVICE_ACCOUNT
// مبيعملش حاجة.

const HOUR_MS = 60 * 60 * 1000;

async function purgeOne(admin, doc) {
  const uid = doc.id;
  const data = doc.data() || {};
  const due = data.deletionPurgeAfter;
  if (!data.deletionRequestedAt || !due || typeof due.toMillis !== 'function') return false;
  if (due.toMillis() > Date.now()) return false;
  const db = admin.firestore();
  try {
    await admin.auth().deleteUser(uid);
  } catch (error) {
    if (!error || error.code !== 'auth/user-not-found') throw error;
  }
  const names = await db.collection('usernames').where('uid', '==', uid).get();
  for (const entry of names.docs) {
    await entry.ref.delete();
  }
  await db.recursiveDelete(doc.ref);
  return true;
}

async function purgeDueAccounts(admin) {
  const db = admin.firestore();
  const now = admin.firestore.Timestamp.now();
  const snap = await db
    .collection('users')
    .where('deletionPurgeAfter', '<=', now)
    .limit(50)
    .get();
  let purged = 0;
  for (const doc of snap.docs) {
    try {
      if (await purgeOne(admin, doc)) purged += 1;
    } catch (error) {
      console.warn('account purge failed for', doc.id, error && error.message);
    }
  }
  return purged;
}

function startAccountPurge(getAdmin) {
  const run = async () => {
    const admin = getAdmin();
    if (!admin) return;
    try {
      const purged = await purgeDueAccounts(admin);
      if (purged > 0) console.log('account purge removed', purged, 'accounts');
    } catch (error) {
      console.warn('account purge run failed:', error && error.message);
    }
  };
  setTimeout(run, 60 * 1000).unref();
  return setInterval(run, HOUR_MS).unref();
}

module.exports = { purgeDueAccounts, purgeOne, startAccountPurge };
