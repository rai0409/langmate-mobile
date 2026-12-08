# Pairchi Firebase Functions

This workspace contains trusted backend scaffolding for commercial product
workflows that should not run in the Expo client.

## Current scope

* Server-authority unread count scaffold for new chat messages
* Expo Push provider abstraction, outbox delivery, retry, and receipt checks
* Account deletion lifecycle, fenced worker, and finalization checks
* Moderation workflow constants and notes with no admin dashboard

## Setup

```bash
cd functions
npm install
npm run build
```

Runtime handlers require the explicitly selected development project and loopback suite. Use a credential-free environment.

## Notification outbox and Expo Push

New message creation enqueues a deterministic `notificationOutbox/{idempotencyKey}`
record. `deliverNotificationOutbox` claims it transactionally with a five-minute
lease, preventing duplicate sends during concurrent invocations. Retryable
provider failures use exponential backoff and stop after five attempts;
permanent failures are terminal. The scheduled worker retries due records and
checks Expo tickets for delivery receipts. Message bodies are never copied to
the outbox or notification body.

The isolated emulator uses the fake provider. Cloud delivery stops before claim or state changes. Production credentials are unnecessary.

## Deployment

The repository staging wrapper checks project registration and refuses unprovisioned environments. Direct Functions deployment is disabled. See [Firebase environments](../docs/firebase-environments.md).
