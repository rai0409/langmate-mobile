# Pairchi — Language Exchange Matching App

Pairchi is a mobile-first language exchange matching app. Learners create a
profile with their native and target languages, discover compatible partners
through reciprocal language matching, connect with each other, and practice
together in realtime chat with a lightweight learning-support UI.

This is an original MVP inspired by the general product category of language
exchange apps. No third-party branding, UI, text, or assets are copied.

## Tech stack

- Expo SDK 57 (managed workflow)
- React Native 0.86.3 + React 19.2.3
- TypeScript (strict)
- Firebase Auth (email/password)
- Cloud Firestore (profiles, swipes, matches, messages, blocks, reports)
- React Navigation (native stack + bottom tabs)
- React Context for auth and current-profile state
- React Native StyleSheet for styling (no UI framework)

## Features implemented

- Email/password signup and login with clear error states
- Profile onboarding: display name, native/target language, level, learning
  goal, interests, availability, country, bio, discoverability toggle
- Discover: ranked partner recommendations with a transparent match score and
  "why matched" reasons; Skip / Connect / View Profile
- Reciprocal matching logic (your target language ↔ their native language)
- Connect flow: a match is created only when both users choose Connect
- Matches list with last message preview
- Realtime 1:1 chat (Firestore listeners)
- Learning support bar in chat: Translate / Correct / Suggest Reply
  (mock previews only — no real AI calls)
- Safety: Report and Block actions on user detail
- Preview mode: clearly-labeled mock profiles in Discover when Firebase is not
  configured or no real candidates exist (mock data is never written to
  Firestore)
- Setup screen when the environment selection or development identity is invalid
- Profile shows the current signed-in email/UID and a clear Logout button for
  safer Web QA account switching

## Not implemented yet

- Real AI translation/correction/reply suggestions (buttons show mock previews)
- External Push delivery (disabled)
- Media upload (avatars are initials only)
- Voice messages
- Deployed Firestore security rules (production-oriented rules exist and are
  emulator-validated in `firestore.rules`, but are not yet deployed — see
  **Security rules** below)
- Production moderation tooling
- Production deletion dispatch (disabled)
- Final legally reviewed privacy policy / terms / retention policy
- Video/audio calls
- Payments

## Prompt004 hardening

Local hardening applied on top of the Prompt001 MVP (no Firebase credentials
required for any of it):

- **Block filtering (client-side).** Discover excludes users you blocked and
  users who blocked you; Matches hides matches whose partner is blocked in
  either direction (`listBlocksForUser` / `listenBlocksForUser` in
  `src/repositories/safetyRepository.ts` — two single-field queries merged, no
  composite index needed). If the block list fails to load, the screens stay
  usable and show a non-fatal warning. **This is a UX feature, not a security
  boundary** — production still needs deployed Firestore rules and/or server
  enforcement (see **Security rules** below; `firestore.rules`).
- **Query limits.** Discover profiles: 50 (`listDiscoverableProfiles`).
  Matches: 50 (`listMatchesForUser` / `listenMatchesForUser`). Chat messages:
  most recent 100, still rendered oldest-first (`listenMessages` uses
  `orderBy createdAt asc` + `limitToLast`). All limits are overridable
  parameters.
- **Error handling.** Shared `getErrorMessage` (`src/utils/errorMessage.ts`)
  returns safe human-readable messages and never stringifies arbitrary
  objects; `logDevError` (`src/utils/logging.ts`) logs concise context-tagged
  warnings in development only. Firestore listeners now surface errors to the
UI (Matches/Chat warnings). Invalid development settings show the setup screen.

- **Empty messages** are rejected at the repository level (trimmed before
  writing; empty text throws a friendly error).
- **Firebase E2E remains pending.** Nothing in this hardening pass has been
  verified against a real Firebase project yet; `firestore.rules.example`
  remains example-only and undeployed.

## Local development

Follow the [development runbook](docs/firebase-environments.md) from the repository root. Build Functions, start the four emulators for `demo-langmate`, then run `npm run web` (Metro 8081). Android Emulator and iOS Simulator targets are documented there. Physical-device connectivity remains unverified.

## Push notification delivery

Local message handlers create outbox records. Delivery and receipt tests use the fake provider in the isolated Emulator Suite. External delivery and cloud dispatch are disabled. Run `npm --prefix functions run test:push:unit` and `npm run test:functions:push` for local checks.

## Security rules

Pairchi's production-oriented Firestore security rules live in
**`firestore.rules`** (the canonical, deployable file; `firestore.rules.example`
is now just a pointer to it to avoid drift).

- **Status.** Prompt006 verified the full app E2E against real Firebase, but
  that ran under **permissive E2E rules** (effectively
  `allow read, write: if request.auth != null;`). **Do not use permissive
  rules in production.** Prompt007 introduces strict, per-collection rules and
  validated them locally with the Firebase Emulator.
- **What the rules enforce.** Owner-only profile writes + discoverable-or-owner
  reads; swipe `fromUid`/doc-id integrity with both-sides read for the
  mutual-connect check; member-only matches with updates restricted to
  `lastMessage`/`lastSentAt`/`updatedAt` and immutable membership; member-only
  messages with non-empty text and real `fromUid`; blocks readable by both
  blocker and blocked (needed for two-direction filtering); create-only
  reports with no client reads; admin-only moderation collections denied to
  clients; default-deny everywhere else.

### Validate rules locally

```bash
npm run test:rules
```

Runs the Firebase Emulator (no real project, no credentials — uses the
`demo-pairchi-firestore-rules` emulator project) and executes `rules-tests/firestore.test.mjs`.
Requires Java (the Firestore emulator is a JVM process) and the dev
dependencies `firebase-tools` + `@firebase/rules-unit-testing`. Prompt007 run:
**33 passed, 0 failed**.

Cloud deployment remains closed.

## Moderation workflow status

Current client safety behavior:

- Users can create `reports/{autoId}` from View Profile.
- Users can create `blocks/{blockerUid_blockedUid}`.
- Normal clients cannot read, list, update, or delete reports.
- Normal clients cannot access reserved admin collections:
  `reportReviews`, `moderationReviews`, or `userModeration`.

Prompt016 adds a **local-only moderation fixture workflow**:

```bash
npm run moderation:fixture
```

The fixture script reads `scripts/fixtures/moderation_reports_fixture.json`,
validates sample report/review/user-moderation shapes, and prints normalized
review output. It does **not** connect to Firebase, does **not** require Admin
SDK credentials, and does **not** modify real data.

Production moderation still requires a server-side admin path, such as:

- Firebase Admin SDK script with service account credentials kept outside the
  Expo app and repository.
- Cloud Functions guarded by Firebase Auth custom claims.
- An internal admin dashboard backed by server-side Admin SDK access.

Do not expose admin review or moderation writes in the normal client app.
Before public launch, reports need a real admin review/triage/action workflow,
audit trail, and operational policy.

## Account deletion

The client calls `requestAccountDeletion` and `cancelAccountDeletion` with an authenticated, revocation-checked ID token. Owners can read their request. Rules deny direct client writes. Initial submission and reapplication require authentication within the past five minutes. Cancellation checks the token and request generation and can succeed until the first claim commits.

The server sets the grace deadline (default seven days). Reapplication after cancellation starts a fresh UUID generation and grace period. Each worker transaction fences writes by request generation, lease owner, attempt and live lease. The worker reserves Storage and Auth operations before dispatch. An unresolved reservation prevents automatic takeover even after lease expiry.

At first claim the worker removes discoverability. Firestore and Storage Rules restrict normal access during processing and after completion. Owners retain access to their request. Incoming and outgoing blocks, reports and shared information including matches and messages are retained. The formal retention policy awaits approval.

`completed` records worker completion for one generation. Separate server-side reconciliation ends at `verification_blocked` even when its local checks find no residue. Operational promotion to `verified` and erasure-complete notifications are prohibited. Cloud deletion dispatch remains disabled. See the [worker lifecycle and recovery procedure](docs/account_deletion_server_workflow.md).

## Auth logout and Web test-user switching

Prompt019 adds a Web/private-beta auth UX hardening pass. Profile now shows a
clear "Signed in as" section with the Firebase Auth email when available, the
current auth UID, and a Logout button. Logout calls the existing AuthContext
Firebase `signOut` flow; after Firebase reports no current user, the app returns
to the Auth screen. No user data is deleted.

For Web QA, always logout before switching from one test user to another:

1. Open Profile and confirm the signed-in email/UID.
2. Tap Logout and wait for the Auth screen.
3. Sign in as the next test user.
4. Reopen Profile and confirm the email/UID changed.

Do not hardcode or paste test-user passwords into app code, artifacts, or QA
notes. Web session persistence can be checked by signing in, refreshing the
browser tab, confirming the same Profile identity remains visible, logging out,
and refreshing again to confirm the Auth screen is shown.

More detail: `docs/auth_logout_ux_hardening.md`.

## Local QA

Use the [Web QA checklist](docs/web_beta_qa_checklist.md) with synthetic accounts in the development suite. Complete onboarding before the two-account checks below.

### C. Two-account match

6. Sign up a second account (second browser profile or device) and complete its profile
7. Browse Discover on both (real profiles appear, limited to 50; otherwise
   clearly-labeled preview data)
8. Account A connects to B, then B connects to A — a match is created only on
   mutual connect

### D. Chat

9. Open Matches → open the Chat
10. Send a message (appears in realtime for both accounts; empty messages are
    rejected; only the most recent 100 messages are loaded)
11. Tap Translate / Correct / Suggest Reply in the chat support bar (mock
    previews only)

### E. Block / report

12. From View Profile, account A blocks B → A is navigated back, and B
    disappears from A's Discover and Matches
13. Report a profile → confirmation appears; a record lands in `reports/{autoId}`
14. In preview mode (no Firebase), Connect/Report/Block show "Preview only —
    nothing was saved" and write nothing
