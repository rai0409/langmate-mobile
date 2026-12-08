# Notification Outbox Design

Pairchi uses a notification outbox as a commercial product backend handoff
between user activity and the delivery worker.

## Collection

```text
notificationOutbox/{idempotencyKey}
```

## Fields

* `type`
* `matchId`
* `messageId`
* `senderUid`
* `recipientUid`
* `status`
* `deliveryProvider`
* `createdAt`
* `processedAt` optional
* `error` optional

## Lifecycle

The client should not create notificationOutbox records directly; Functions
create outbox records after trusted message validation.

* `pending`: record is queued for processing.
* `skipped`: worker intentionally skipped delivery.
* `sent`: worker sent the notification through a configured provider.
* `failed`: worker attempted delivery and recorded a failure.

## Privacy

Do not store full message text by default. The outbox should contain routing
metadata only unless a later product and privacy review approves additional
payload fields.

Only the isolated Emulator Suite with the fake provider can dispatch. Cloud delivery and external Push are disabled.
