# Account deletion worker

The application creates a single request at `accountDeletionRequests/{uid}`. Firestore
Rules allow the owner to request deletion and to cancel while scheduled. The Admin
worker is the only application writer of processing state. This workflow covers the
existing token, outbox, profile photo, profile and Auth cleanup scope.

| Current state | Next state | Condition |
| --- | --- | --- |
| requested | scheduled | The create event still matches the document creation and update timestamps, uid and requested state. Set the due time once from the server creation timestamp plus the grace period (default seven days). |
| scheduled | cancelled | Owner cancellation wins before the claim commits. |
| scheduled / retryable_failed | processing | A committed transaction claims a due request. Respect the server retry deadline and five-attempt limit. A recorded external reservation blocks every automatic claim. |
| processing | processing | After expiry, another worker can claim a known V2 owner only while no external call is reserved. |
| processing | completed | Current owner commits completion and its audit record atomically after Auth deletion (an already absent Auth user is accepted). |
| processing | retryable_failed / permanently_failed | Current owner records failure, backoff and audit atomically. Ambiguous external calls retain their reservation even in a failed state. |

The first claim ends cancellation. Completed, cancelled, unknown and permanent failure
states have no automatic outbound transition. A crash consuming the last attempt
requires review even if the document still says processing.

## Ownership and irreversible work

The document creation timestamp (seconds and nanoseconds) identifies this incarnation
of the request. Scheduler candidates carry that generation into the claim. Each committed
claim writes a fresh random leaseOwner, incremented attemptCount, processingStartedAt
and leaseExpiresAt. The server clock controls eligibility. A lease is live strictly
before its expiry; equality permits recovery of an unreserved claim. Processing
reads the return value of the committed transaction, including null on its last attempt.

Each Firestore page reads the request and updates the affected records in one transaction.
The worker renews its five-minute lease per page and when reserving a service call.
Profile deletion, state changes, and audit writes also verify the live lease, uid,
generation, owner, attempt, state and expected reservation in their transaction.
The scheduler pages expired processing leases and due retries/scheduled requests in
deadline order. A separate scheduledFor query covers older scheduled records missing
nextAttemptAt. The three accountDeletionRequests composite indexes must be ready before
enabling dispatch. A large backlog can still exceed the invocation
time budget; check overdue requests operationally.

Before calling Storage or Auth, the worker commits externalOperation = storage or auth.
Until the reservation is released, the scheduler **cannot** transfer this request, even
after lease expiry. This covers a pause between the ownership read and dispatch and a
lost RPC response. Storage deletes only listed objects under the UID prefix with their
listed object-generation precondition. Renew the reservation before each object delete
and await its result before dispatching the next.
Successful Storage cleanup clears the reservation together with profile deletion.
Successful Auth cleanup clears it together with terminal state and audit. Errors, timeouts,
and crashes can leave the reservation in place. A worker returning after expiry cannot
finish the Firestore transition. Retryable failures outside a reservation can replay
idempotent Firestore cleanup under a new fenced attempt.

## Compatibility, recovery and rollback

- A legacy scheduled request with a valid server due timestamp can acquire its first V2
  generation. When both timestamps exist, respect both. Missing or malformed deadlines
  are held. Requested documents need the matching create event. An operator must reconcile
  a missed event against its original server timestamps.
- Leave legacy processing/failed records without verifiable V2 ownership, uncertain external
  reservations, exhausted attempts and conflicting terminal markers for operator review.
  Inspect the request and audit trail. Stop dispatch, drain workers, confirm any in-flight
  service operation has definitively settled and verify the original account and objects.
  Only then reconcile the outcome and conditionally release the same generation's reservation
  or record completion. If the outcome or identity cannot be established, keep the hold.
  Never clear a reservation based on elapsed time alone.
- Before rollout, stop scheduling and drain **both** old functions and their pending event
  deliveries. V1 does not honor V2 fences. Before rollback, stop dispatch again, drain V2
  invocations and quarantine its requests from the V1 worker. Prefer rolling forward.
  Reverting code cannot restore deleted data.
- Auth deletion is keyed by UID and has no conditional-delete API in this worker.
  Trusted administrators must preserve the request and must not recreate/reuse the UID,
  replace the request, restore an older backup or start another generation while a deletion
  or unresolved reservation exists. Normal clients cannot perform those transitions.
  Future reapplication on the same document must create a new server-managed generation.
- Retain incoming and outgoing blocks even after completion. PR-02 owns their retention period, safe deletion criteria and access control during and after deletion. Blocking client writes during cleanup,
  cancellation/reapplication UX, recent-auth enforcement and policy for shared records are
  separate PR-02 work. Completeness of erasure while a user can still write is not guaranteed.

Scheduler dispatches up to four requests per invocation concurrently. It scans through all pages to avoid starving due requests behind persistent reservations. Reads and runtime grow with backlog. A future hard budget requires durable per-query cursors with fair rotation.
