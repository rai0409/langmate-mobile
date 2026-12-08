# Pairchi — Language Exchange Matching App

Pairchi is a mobile-first language exchange matching app. Learners create a
profile with their native and target languages, discover compatible partners
through reciprocal language matching, connect with each other, and practice
together in realtime chat with a lightweight learning-support UI.

This is an original commercial product preview inspired by the general product category of language
exchange apps. No third-party branding, UI, text, or assets are copied.

## Tech stack

* Expo SDK 57 (managed workflow)
* React Native 0.86.3 + React 19.2.3
* TypeScript (strict)
* Firebase Auth (email/password)
* Cloud Firestore
* Firebase Storage for profile photos
* Expo Image Picker for selecting profile photos
* React Navigation (native stack + bottom tabs)
* React Context for auth and current-profile state
* React Native StyleSheet for styling (no UI framework)

## Features implemented

* Email/password signup and login with clear error states
* Profile onboarding: display name, native/target language, level, learning
  goal, interests, availability, country, bio, discoverability toggle
* Commercial beta UI polish for onboarding, profile, matches, chat, and user
  detail screens
* Free/premium plan support with optional `entitlements/{uid}` reads
  (missing entitlements default to free; real payments are not implemented)
* Plan badge and premium preview card for demo clarity; payments are still not
  implemented
* Plan-limited language selection: free users can select one native and one
  target language; premium entitlements allow more language selections
* Profile completeness UI to guide users toward a stronger private beta profile
* Profile photo upload:

  * users can select a profile photo from the device/browser
  * the photo is uploaded to Firebase Storage
  * the profile document stores `photoURL`
  * the UI falls back to initials when no photo exists
* Shared `ProfileAvatar` display in profile-related screens
* Discover: ranked partner recommendations with a transparent match score and
  "why matched" reasons; Skip / Connect / View Profile
* Reciprocal matching logic (your target language ↔ their native language)
* Connect flow: clients write their own swipe documents; Firebase Functions
  creates a match only after trusted mutual-connect validation
* Matches list with last message preview
* In-app unread message counts with polished per-match badges and a Matches tab
  badge
* Matches → UserDetail navigation
* Chat → UserDetail navigation from the chat header/avatar
* Realtime 1:1 chat using Firestore listeners
* Stable chat sending:

  * empty/whitespace messages are rejected
  * duplicate sends are prevented while a send is already in progress
  * send failures are shown to the user
* Learning support bar in chat: Translate / Correct / Suggest Reply
  (mock previews only — real AI tools are still not implemented)
* Safety:

  * Report actions with reason selection
  * Block actions with confirmation
  * blocked-state UI in UserDetail/Chat
  * blocked relationships disable chat sending
  * Discover/Matches filter blocked users where supported
* Preview mode: clearly-labeled mock profiles in Discover when Firebase is not
  configured or no real candidates exist (mock data is never written to
  Firestore)
* Setup screen when the environment selection or development identity is invalid
* Profile shows the current signed-in email/UID and a clear Logout button for
  safer Web QA account switching
* Local-only moderation fixture workflow
* Local-only account deletion request fixture workflow
* Server-authority Firebase Functions workspace and backend workflow docs for
  unread counts, notification outbox, account deletion, and moderation

## Not implemented yet

* Real AI translation/correction/reply suggestions (buttons show mock previews)
* Production Expo credential validation on physical devices (the delivery pipeline is implemented, but this repository does not claim production credential verification)
* Voice messages
* Video/audio calls
* Real payments / paid plan purchase flow
* Real push delivery
* Production moderation tooling
* Production deletion dispatch (disabled)
* Admin moderation dashboard
* Final legally reviewed privacy policy / terms / retention policy
* App Store / Google Play release flow

## Push notification delivery

Local message handlers create outbox records. Delivery and receipt tests use the fake provider in the isolated Emulator Suite. External delivery and cloud dispatch are disabled. Run `npm --prefix functions run test:push:unit` and `npm run test:functions:push` for local checks.

## Local development

Follow the [development runbook](docs/firebase-environments.md) from the repository root. Build Functions, start the four emulators for `demo-langmate`, then run `npm run web` (Metro 8081). Android Emulator and iOS Simulator targets are documented there. Physical-device connectivity remains unverified.

## Firebase collections

| Collection                            | Document ID                   | Contents                                 |
| ------------------------------------- | ----------------------------- | ---------------------------------------- |
| `profiles/{uid}`                      | auth uid (never auto-ID)      | Profile, including optional `photoURL`   |
| `entitlements/{uid}`                  | auth uid                      | optional plan entitlement                |
| `swipes/{fromUid_toUid}`              | `${fromUid}_${toUid}`         | skip/connect swipe                       |
| `matches/{matchId}`                   | sorted pair `uidA_uidB`       | memberUids, createdAt, updatedAt, lastMessage, lastSentAt |
| `matches/{matchId}/messages/{autoId}` | auto-ID                       | fromUid, text, createdAt                 |
| `matches/{matchId}/memberStates/{uid}` | auth uid                     | unreadCount, lastReadAt, muted           |
| `blocks/{blockerUid_blockedUid}`      | `${blockerUid}_${blockedUid}` | block record                             |
| `reports/{autoId}`                    | auto-ID                       | report record                            |
| `accountDeletionRequests/{uid}`       | auth uid                      | server-managed deletion request |

The deployable Firestore rules for these collections are in
`firestore.rules`.

## Firebase Storage

Profile photos are uploaded to Firebase Storage under a user-owned path:

```text
profilePhotos/{uid}/avatar.jpg
```

After upload, the app stores the download URL on the user's profile document:

```text
profiles/{uid}.photoURL
profiles/{uid}.photoUpdatedAt
```

Existing profiles without `photoURL` remain valid and render with initials.

A Storage rules example is provided in:

```text
storage.rules.example
```

The example assumes:

* authenticated users may read profile photos
* only the signed-in owner may write `profilePhotos/{uid}/avatar.jpg`

Cloud deployment is closed.

## Security rules

Pairchi's production-oriented Firestore security rules live in:

```text
firestore.rules
```

`firestore.rules.example` should only be treated as a pointer/example if it
exists. The canonical deployable Firestore rules file is `firestore.rules`.

### Firestore rules status

The project includes strict, per-collection Firestore rules intended to protect:

* owner-only profile writes
* discoverable-or-owner profile reads
* swipe `fromUid`/document-id integrity
* direct client match creation denied
* member-only match reads
* restricted match updates
* member-only messages
* owner-read member state for in-app unread counts
* non-empty message text
* block records readable by both blocker and blocked
* create-only reports with no client reads
* client denial for reserved admin/moderation collections
* default-deny behavior for unknown paths

Client-side block filtering improves UX, but it is not a complete security
boundary. Production still needs deployed rules and, for stronger guarantees,
server-side enforcement for sensitive workflows.

Match creation uses server authority in the commercial product path. Clients
write only their own `swipes/{fromUid_toUid}` documents, then observe the
deterministic `matches/{matchId}` document created by Firebase Functions after
both users choose Connect. Direct client match creation is denied by Firestore
rules.

Unread counts use server authority in the commercial product path. Firestore
rules deny client-side writes to another user's recipient unread state, while
the client still writes messages and match previews. Firebase Functions/Admin
SDK handles recipient unread increments after
`matches/{matchId}/messages/{messageId}` creation and creates a
`notificationOutbox/{idempotencyKey}` handoff. A local client fallback remains behind
`USE_SERVER_UNREAD_AUTHORITY=false` for environments without deployed
Functions, but it is not the normal deployed path. External Push delivery is disabled.

Local match creation Functions E2E:

```bash
npm run test:functions:match
```

### Validate Firestore rules locally

```bash
npm run test:rules
```

This runs the Firebase Emulator with the `demo-pairchi-firestore-rules` project and executes:

```text
rules-tests/firestore.test.mjs
```

Requires Java, `firebase-tools`, and `@firebase/rules-unit-testing`.

If the emulator cannot start because port `8080` is already in use, check:

```bash
lsof -i :8080 || true
```

Reserve port 8080 for Firestore and use 8081 for Metro.

## Storage rules

`storage.rules` checks ownership and account state. Run `npm run test:storage-rules` against its dedicated demo emulator.

## Prompt004 hardening

Local hardening applied on top of the initial product preview:

* **Block filtering (client-side).** Discover excludes users you blocked and
  users who blocked you; Matches hides matches whose partner is blocked in
  either direction. This is a UX feature, not a complete security boundary.
* **Query limits.** Discover profiles: 50. Matches: 50. Chat messages: most
  recent 100, rendered oldest-first.
* **Error handling.** Shared safe error handling avoids unsafe stringification
  and surfaces Firestore listener errors in the UI.
* **Preview mode vs real Firebase mode.** Preview mode exists for a
  credential-free demo. Preview data is never written to Firestore.
* **Empty messages** are rejected at the repository level.
* **Firebase config guard.** Invalid environment settings show a Setup Required
  screen instead of crashing.

## UX and safety hardening

Recent product hardening adds:

* Matches screen rows/cards can navigate to the other user's UserDetail screen.
* Chat header/avatar can navigate to the other user's UserDetail screen.
* Chat send is protected against empty messages and duplicate send attempts.
* Report flow includes reason selection:

  * `spam`
  * `harassment`
  * `inappropriate_content`
  * `fake_profile`
  * `other`
* Block flow includes a confirmation and blocked-state UI.
* Chat is disabled when either participant has blocked the other.
* Message repository also rejects blocked-relationship sends.

## Profile photo support

Recent profile-photo support adds:

* `expo-image-picker`
* shared `ProfileAvatar`
* optional `photoURL` / `photoUpdatedAt` profile fields
* Firebase Storage integration
* `profilePhotos/{uid}/avatar.jpg` upload path
* photo display in profile-related UI
* initials fallback for users without profile photos
* `storage.rules.example`

This does not yet include:

* image moderation
* multiple profile photos
* paid photo limits
* server-side image processing
* production Storage rules deployment confirmation

## Moderation workflow status

Current client safety behavior:

* Users can create `reports/{autoId}` from View Profile.
* Users can create `blocks/{blockerUid_blockedUid}`.
* Normal clients cannot read, list, update, or delete reports.
* Normal clients cannot access reserved admin collections such as:
  `reportReviews`, `moderationReviews`, or `userModeration`.

Local-only moderation fixture:

```bash
npm run moderation:fixture
```

The fixture script reads local sample report/review/user-moderation data,
validates shapes, and prints normalized review output. It does not connect to
Firebase, does not require Admin SDK credentials, and does not modify real data.

Production moderation still requires a trusted server-side path, such as:

* Firebase Admin SDK script with service account credentials kept outside the
  Expo app and repository
* Cloud Functions guarded by Firebase Auth custom claims
* an internal admin dashboard backed by server-side Admin SDK access

Do not expose admin review or moderation writes in the normal client app.

## Account deletion

The client calls `requestAccountDeletion` and `cancelAccountDeletion` with an authenticated, revocation-checked ID token. Owners can read their request. Rules deny direct client writes. Initial submission and reapplication require authentication within the past five minutes. Cancellation checks the token and request generation and can succeed until the first claim commits.

The server sets the grace deadline (default seven days). Reapplication after cancellation starts a fresh UUID generation and grace period. Each worker transaction fences writes by request generation, lease owner, attempt and live lease. The worker reserves Storage and Auth operations before dispatch. An unresolved reservation prevents automatic takeover even after lease expiry.

At first claim the worker removes discoverability. Firestore and Storage Rules restrict normal access during processing and after completion. Owners retain access to their request. Incoming and outgoing blocks, reports and shared information including matches and messages are retained. The formal retention policy awaits approval.

`completed` records worker completion for one generation. Separate server-side reconciliation ends at `verification_blocked` even when its local checks find no residue. Operational promotion to `verified` and erasure-complete notifications are prohibited. Cloud deletion dispatch remains disabled. See the [worker lifecycle and recovery procedure](docs/account_deletion_server_workflow.md).

## Auth logout and Web test-user switching

Profile shows a clear "Signed in as" section with the Firebase Auth email when
available, the current auth UID, and a Logout button. Logout calls the existing
AuthContext Firebase `signOut` flow; after Firebase reports no current user, the
app returns to the Auth screen. No user data is deleted.

For Web QA, always logout before switching from one test user to another:

1. Open Profile and confirm the signed-in email/UID.
2. Tap Logout and wait for the Auth screen.
3. Sign in as the next test user.
4. Reopen Profile and confirm the email/UID changed.

Do not hardcode or paste test-user passwords into app code, artifacts, or QA
notes.

## Local QA

Use the [Web QA checklist](docs/web_beta_qa_checklist.md) with synthetic accounts in the development suite. Complete onboarding before the two-account checks below.

### C. Two-account match

1. Sign up a second account using another browser profile/device.
2. Complete both profiles.
3. Browse Discover on both accounts.
4. Account A connects to B.
5. Account B connects to A.
6. Confirm a match is created only after mutual Connect.
7. Open Matches.
8. Tap a match row/card and confirm it opens the other user's profile.

### D. Chat

1. Open Matches → Chat.
2. Tap the chat header/avatar and confirm it opens the other user's profile.
3. Send a normal message.
4. Confirm the message appears in realtime for both accounts.
5. Try sending an empty message and confirm it is rejected.
6. Try rapid double-click/tap send and confirm duplicate sends are prevented.
7. Tap Translate / Correct / Suggest Reply and confirm mock previews appear.

### E. Block / report

1. From View Profile, report a user.
2. Confirm the report reason UI appears.
3. Cancel once and confirm nothing is saved.
4. Submit once and confirm a report record is created.
5. Block a user.
6. Confirm block confirmation appears.
7. After blocking, confirm the user is hidden or restricted in supported areas.
8. Confirm Chat input is disabled for the blocked relationship.
9. In preview mode, confirm Connect/Report/Block show "Preview only" behavior
   and write nothing.

### F. Rules and fixtures

Run:

```bash
npm run test:types
npm run test:rules
npm run test:functions:match
npm run moderation:fixture
npm run account-deletion:fixture
```

Rules tests start a dedicated emulator. Run them separately from the development suite to keep port 8080 available.

## Current status summary

Current status:

```text
Commercial product preview: implemented
Email/password auth: implemented
Profile onboarding: implemented
Profile photo upload: implemented
Discover/recommendations: implemented
Mutual match creation: Firebase Functions path implemented locally, deployment not confirmed
Matches list: implemented
Realtime chat: implemented
Chat send hardening: implemented
Matches/Chat → profile navigation: implemented
Report/Block confirmation: implemented
Blocked-state chat restriction: implemented
Firestore rules: implemented locally, deployment not confirmed
Storage rules: implemented locally, deployment not confirmed
Moderation fixture: local-only
Account deletion: authenticated lifecycle and fenced worker implemented locally; cloud dispatch disabled
Push notifications: local fake-provider tests; external delivery disabled
Payments: not implemented
Cloud Functions workspace: local handlers implemented, deployment not confirmed
Server-authority unread path: local Functions implemented, deployment not confirmed
Admin dashboard: not implemented
App Store / Google Play release: not implemented
```

## License

See [LICENSE](./LICENSE).
