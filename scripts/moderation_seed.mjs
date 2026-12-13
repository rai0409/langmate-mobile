import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
const r = createRequire(new URL('../functions/package.json', import.meta.url));
if (!r('./lib/config/isolation').localRuntime() || process.env.K_SERVICE)
  throw Error('Requires local demo emulators');
r('firebase-admin/app').initializeApp({ projectId: 'demo-langmate' });
const db = r('firebase-admin/firestore').getFirestore();
const password = process.env.DEMO_ADMIN_PASSWORD;
if (!password || password.length < 12) throw Error('Set a disposable demo password');
for (const role of ['reviewer', 'supervisor', 'auditor']) {
  const email = role + '-' + randomUUID() + '@example.invalid';
  const { uid } = await r('firebase-admin/auth').getAuth().createUser({ email, password });
  await db
    .doc('moderationRoles/' + uid)
    .create({ role, active: true, since: Math.floor(Date.now() / 1000) });
  process.stdout.write(role + ' ' + email + '\n');
}
await db.terminate();
