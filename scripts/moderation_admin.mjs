import { randomUUID } from 'node:crypto';
import { initializeApp } from 'firebase/app';
import { initializeAuth, connectAuthEmulator, signInWithEmailAndPassword } from 'firebase/auth';
import { getFunctions, connectFunctionsEmulator, httpsCallable } from 'firebase/functions';
if (
  process.env.PAIRCHI_ENV !== 'development' ||
  process.env.GCLOUD_PROJECT !== 'demo-langmate' ||
  process.env.GOOGLE_APPLICATION_CREDENTIALS ||
  process.env.K_SERVICE
)
  throw Error('Local demo only');
const app = initializeApp({ apiKey: 'demo', projectId: 'demo-langmate' });
const auth = initializeAuth(app);
connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
const functions = getFunctions(app, 'asia-northeast1');
connectFunctionsEmulator(functions, '127.0.0.1', 5001);
try {
  const input = JSON.parse(process.argv[2]);
  await signInWithEmailAndPassword(
    auth,
    process.env.DEMO_ADMIN_EMAIL,
    process.env.DEMO_ADMIN_PASSWORD,
  );
  const result = await httpsCallable(
    functions,
    'moderate',
  )({ operationId: randomUUID(), ...input });
  process.stdout.write(JSON.stringify(result.data) + '\n');
} catch {
  console.error('Review request failed. Check role, version and authentication.');
  process.exitCode = 1;
}
