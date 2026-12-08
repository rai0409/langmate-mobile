# Pairchi Firebase environments

Run from the repository root with Node 22.13+ (22.x), Java 21 and synthetic accounts. Install dependencies with `npm ci` and `npm --prefix functions ci`. For a fresh checkout copy `.env.example` to `.env`. For an existing checkout reconcile local settings with the example. Select development, leave the emulator host override blank for platform defaults, and clear legacy Firebase overrides in both the file and shell.

```bash
npm --prefix functions run build
PAIRCHI_ENV=development GCLOUD_PROJECT=demo-langmate npx --no-install firebase emulators:start --project demo-langmate --only auth,firestore,storage,functions
```

After all four services are ready, use a second terminal for Metro. Auth uses 9099, Firestore 8080, Storage 9199 and Functions 5001.

| Target | Start | Firebase host |
| --- | --- | --- |
| Web browser | `npm run web` (Metro 8081) | `127.0.0.1` |
| Android Emulator | `npm run android` | `10.0.2.2` (host loopback) |
| iOS Simulator on macOS | `npm run ios` | `127.0.0.1` |

Under WSL, a Windows browser or Android Emulator requires working Windows-to-WSL loopback forwarding for all four service ports and Metro 8081. Check reachability from the consuming host. Physical-device operation is unverified. Expo Go LAN discovery and tunnels do not forward the Firebase services. The legacy `web:8080` and `web:8080:host` names now start the same localhost Web server on 8081. Run tests that start their own emulator separately.

Staging and production require separately reviewed project registrations. Their Firebase connections, cloud Functions invocations, deploys and remote updates are currently closed. Staging uses internal distribution and a separate native identity. Production keeps its planned identifier. No environment variable authorizes production deploys. Keep service credentials out of the client and out of Git. CLI users outside repository tooling remain subject to cloud IAM.

Storage Rules consult the default Firestore database for account state. Keep the existing access checks and validate cross-service IAM in isolated staging before enabling any workload. The worker pause preserves leases, reservations and uncertain notification outcomes. Previously deployed workers require a separate operational drain.

Staging provisioning needs independent review of distinct project IDs, bucket, synthetic-only data, short-lived federated identity, least-privilege IAM and isolated EAS identity. The staging wrapper also requires explicit prerequisite and deployment confirmations outside CI, a matching project and bucket, and disabled deletion dispatch and external Push. The approved registration is empty. Runtime enablement requires a separate reviewed change and evidence. Production requires separate ownership, security and release approval with cloud and device evidence. Production deployment and commercial release remain NO-GO.
