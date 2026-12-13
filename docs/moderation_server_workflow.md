# Pairchi moderation in the development emulator

The safety callable verifies the current user and token revocation. It accepts
reports under a hash of the authenticated UID and a stable operation ID. The
reports document is immutable. A reportReviews document with the same ID
contains the target, reporter, assignment, state, version and creation time.
Existing auto-ID reports require separate review before migration.

The server checks a profile's UID and discoverability or checks membership
of a two-person match. A message reference must identify a message written by
the target in that match. A match alone establishes contact only. Verification
covers the reference and authorship. It does not establish misconduct. The
server keeps source IDs and capture time without copying chat history or images.

## Local review

Build Functions and run the Auth, Firestore, Storage and Functions emulators
for demo-langmate. Use the development environment and a disposable demo
password in DEMO_ADMIN_PASSWORD. Inside emulators:exec, run
`node scripts/moderation_seed.mjs` once to provision synthetic identities.
Set DEMO_ADMIN_EMAIL to the selected fixture identity. Run
`node scripts/moderation_admin.mjs '{"kind":"list"}'`. Use the returned
cursor as the next request's cursor. Each page has at most 50 records sorted
by creation time and document ID, newest first. Submitted rows await review.
Use a new operationId for each command and retain it for write retries.

| Command | Required context |
| --- | --- |
| view | caseId from list |
| claim | caseId, version |
| assign | supervisor, caseId, version, assignee |
| decide | assignee, caseId, version, generation, reason and action |
| propose | assigned reviewer, caseId, version, generation and reason |
| approve | different supervisor, proposed caseId, version, generation and reason |
| appeals, appealView | supervisor, appeal caseId for detail |
| uphold, overturn | independent supervisor, appeal caseId, version, generation, reason |
| revoke | independent supervisor, original caseId, version, generation, reason |
| audit | auditor |

Use no_action, warn or restrict for decisions. Only a supervisor can decide
suspend, with durationMinutes from 1 to 43200. Ban requires propose and approve.
Reason codes are spam, harassment, inappropriate_content, fake_profile, other,
appeal and error. A decision requires the current account generation from view
and the current review version. Every write requires authentication within five
minutes. Each call checks moderationRoles for an active role and the earliest
permitted authentication time in Unix seconds. No role grant callable exists.

## Enforcement and retention

userModerationStatus stores one current decision per UID. Revocation advances
the generation. Expiry is evaluated on access. Legacy shadow_limit requires
manual reconciliation. The historical userModeration collection is private
and must be inventoried before rollout. The legacy offline fixture is separate
from the emulator tool.

Warn keeps normal access. Restrict, suspend and ban pause discovery, swipes,
profile access, avatar writes, chat, unread and push processing. Other members
retain existing chat history. Self-protection, account deletion and appeal
remain available subject to the deletion lifecycle. The app refreshes status
every 30 seconds. Already downloaded images and handed-off notifications may
remain visible.

usageLimits stores bounded sliding-window timestamps per UID and action.
Connect permits 30 per hour and 100 per day, messages 20 per minute and 200
per hour, reports 5 per hour and 15 per day. Skip consumes no Connect quota.
Use these records to inspect recent bursts and group reports by reportedUid
for concentration review. No count triggers punishment.

moderationAppeals is keyed by UID and generation. moderationAudit records
successful reads and writes with a digest of the operation identity. Firestore
transactions commit changes with their audit entries. Retention, staff access,
recovery and independent audit storage require approval. Deletion reconciliation
records undecided scope. Keep cloud deployment closed until legacy writers
are retired, minimum versions are enforced and an approved migration is tested.

### Development review protocol (PR07 R1)

Use the local CLI with a fresh operation ID per decision. Keep the returned proposalId from propose. Supply it with the exact reason, generation and current case version to approve. Changes to the reviewer role document require cancelProposal (supervisor, caseId, version, proposalId), assign and a new proposal. Legacy proposals without IDs can only be cancelled. Independent supervisors must have no original decision or proposal role.

Use evidenceView with caseId only. The CLI displays at most one referenced message. Do not redirect sensitive output. Missing, mismatched or unavailable evidence requires separate review. Older unversioned references and incomplete decision histories require manual reconciliation. Retention remains unapproved.
