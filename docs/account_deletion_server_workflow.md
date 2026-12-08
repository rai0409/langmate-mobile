# Account deletion worker

## PR-02A の受付

クライアントは asia-northeast1 の `requestAccountDeletion` と `cancelAccountDeletion` を呼ぶ。Callable は Bearer ID トークンを `verifyIdToken(token, true)` で失効検査し、Callable の認証 UID と照合する。任意の入力 uid は画面のアカウント切替検出用で、対象文書は検証済み UID で決まる。Rules は所有者の単一文書 get のみを許可し、list とクライアントからの直接書込みを禁止する。

初回申請と再申請ではトランザクションごとに auth_time を検査する。過去5分以内（境界を含む）が有効で、未来値・欠落は拒否する。画面はパスワードで再認証しトークンを更新する。取消にも失効検査が必要だが5分制限はない。初回申請は scheduled を直接作成し、サーバー時刻と猶予（既定7日）から scheduledFor と nextAttemptAt を設定する。scheduled の取消は期限経過後も最初の claim より先にコミットできれば成立する。

| Current state | Next state | Condition |
| --- | --- | --- |
| requested | scheduled | The create event still matches the document creation and update timestamps, uid and requested state. Set the due time once from the server creation timestamp plus the grace period (default seven days). |
| scheduled | cancelled | Owner cancellation wins before the claim commits. |
| scheduled / retryable_failed | processing | A committed transaction claims a due request. Respect the server retry deadline and five-attempt limit. A recorded external reservation blocks every automatic claim. |
| processing | processing | After expiry, another worker can claim a known V2 owner only while no external call is reserved. |
| processing | completed | Current owner commits completion and its audit record atomically after Auth deletion (an already absent Auth user is accepted). |
| processing | retryable_failed / permanently_failed | Current owner records failure, backoff and audit atomically. Ambiguous external calls retain their reservation even in a failed state. |

A clean cancelled request can be submitted again with the observed generation (legacy requests without a stored generation use legacy-cancelled). The transaction replaces intake fields, records previousGeneration and starts a new grace period. The first claim ends cancellation. Completed, unknown and permanent failure
states have no automatic outbound transition. A crash consuming the last attempt
requires review even if the document still says processing.

## Ownership and irreversible work

New and reapplied requests use lifecycleVersion 2 and a fresh v2: UUID. Records without lifecycleVersion retain the seconds:nanoseconds createTime identity. Unsupported versions and malformed UUID generations cannot be claimed. Scheduler candidates carry that generation into the claim. Each committed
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
  worker lease. The generation remains tied to createTime. Both deadlines must agree when present. Missing scheduledFor or malformed deadlines
  are held. Requested documents need the matching create event. An operator must reconcile
  a missed event against its original server timestamps.
- Leave legacy processing/failed records without verifiable V2 ownership, uncertain external
  reservations, exhausted attempts and conflicting terminal markers for operator review.
  Inspect the request and audit trail. Stop dispatch, drain workers, confirm any in-flight
  service operation has definitively settled and verify the original account and objects.
  Only then reconcile the outcome and conditionally release the same generation's reservation
  or record completion. If the outcome or identity cannot be established, keep the hold.
  Never clear a reservation based on elapsed time alone.
- Auth deletion uses UID without a conditional delete. Preserve account identity and request history while work or reservations are outstanding. Keep incoming and outgoing blocks after completion.
- Dispatch concurrency is four per invocation. Scans page through all due candidates. Monitor backlog and invocation completion.

## 移行・復旧の実施条件（運用手順、未配備）

1. 配備責任者は旧版利用者に停止期間、対応版の取得方法、取消再開と猶予を案内する。Rules の変更前に5分周期の processAccountDeletionRequests の新規起動を停止し、再試行・手動起動・旧リビジョンを含む全経路を閉じる。配備時のジョブ再作成でも停止を維持できることを事前に隔離環境で実証する。
2. 起動済みの全 invocation・並列処理と Storage/Auth RPC の終了を実行履歴と監査で突合する。旧 create トリガーの未配信・再配信も把握し、旧 Rules を閉じた後に最後の旧書込みまで再照合する。lease の満了や一周期の待機だけで排出済みと判定しない。
3. 停止時点と切替後の全要求について世代、状態、両期限、取消・完了印、試行回数、lease、externalOperation、監査結果を突合する。旧 requested は一致する作成イベントでのみ scheduled になる。欠落イベント、Callable の受付フィールド検査に通らない旧要求、不明な所有者、処理途中、storage/auth 予約の未確定結果は個別保留する。外部操作予約を強制解除しない。対象を確実に隔離できない場合は全体停止を維持する。
4. dispatch 停止のまま、直接書込み禁止 Rules と必要な indexes を先に適用し、所有者 get および旧版の作成・取消拒否を確認する。次に互換 worker・create トリガー・両 Callable を切替え、最後に対応クライアントを提供する。旧版は更新が必要。各段階でジョブ停止を再確認する。
5. 隔離環境のテスト利用者で対応版から申請 → 取消 → 再申請を通し、所有者表示、両期限、新旧 UUID、古い世代での取消拒否を確認する。移行対象の旧 scheduled も実際の形に対応する合成文書で取消を確認する。本番再開判定には対応版が対象者に提供済みで、取消経路が利用できる証跡が必要。
6. 停止前から期限超過の未 claim 要求、停止中に期限が来た要求、復旧直後に期限が来る要求を含め、取消不能期間に影響された全 scheduled 世代を照合する。各対象者への案内と利用可能な取消経路の確認後から、設定済みの通常の猶予期間を丸ごと確保する。個別期限延長ツールを前提にせず、最後の対象者の期間満了まで全 dispatch を停止する。新たな取消障害があれば復旧後に起算し直す。通知到達・利用可能性・十分な期間を証明できない要求は保留する。
7. 再開責任者は対象世代の再突合、取消済み除外、残存予約・保留の隔離、全索引 READY、旧起動経路の閉鎖、正常な取消と猶予満了を記録して再開を判断する。一条件でも未達なら再開禁止。再開後は overdue 件数、claim、失敗、予約、監査を監視し、不一致で直ちに再停止する。

旧形式の requestGeneration が保存されている場合、Admin SDK は実際の createTime と照合する。Firestore・Storage Rules とクライアントは形式だけを検査できる。切替前に信頼された管理環境で旧世代の値と createTime を突合し、不一致を隔離する。突合・隔離を完了するまで通常利用を開放しない。

**本番配備阻害事項**　firebase.json は対象を宣言し、staging スクリプトは Rules・索引・Storage・Functions を一括配備する。CI は検証用で、worker 内に dispatch 停止スイッチはない。切替をまたぐ停止保証、排出・再配信確認、個別隔離、利用者への案内・猶予の追跡、段階配備と再開承認はリポジトリだけでは実現できない。運用側で権限・手段・証跡を整え、隔離環境で検証するまで本番配備不可。

**復旧とロールバック**　取消失敗、世代不一致、予期しない起動・予約・監査欠落を検知したら新規 dispatch を閉じ、再度排出・棚卸しする。直接書込み禁止を保ち、対応 Callable とクライアントの修正版で取消を復旧し、猶予を再確保する。旧 worker に戻すには新 worker・保留イベントの排出と、新世代・予約付き・不確定要求の旧 worker からの隔離を証明する。証明不能ならロールバックも再開も禁止。削除済みデータはコードを戻しても復元できない。

## PR-02B のアクセス制御と再開条件

通常操作は要求なし、または受付情報だけを持つ正規の scheduled / cancelled で許可する。claim は推薦表示を同じ transaction で閉じる。旧処理中の公開プロフィールは切替前に個別照合する。本人の要求 get は処理中も許可する。他の利用者のブロック・通報、共有履歴、自分の未読状態は既存権限を維持する。本人の要求・完了記録を削除する TTL、管理処理、UID 再利用を禁止する。不存在から過去の要求の消失を識別できない。

旧 Functions を排出する対象にマッチ・未読・outbox・Push と receipt を含める。既存の URL、稼働中の旧アップロード、外部送信済みの Push は Firestore commit で失効しない。Storage Rules が既定 Firestore を参照する IAM 権限と実転送の終了を隔離環境で確認する。残存セッション・配送履歴・保留要求の照合が完了するまで dispatch 再開禁止。完了記録は worker が観測した世代の処理を示し、後着画像を含む完全消去の証拠として使用しない。PR-02C は最終照合、共有データ・安全記録の保持期限と通知条件を扱う。

## PR-02C の最終照合

退会要求の completed はワーカーの処理完了を示す。Auth、本人のプロフィール・端末文書・所属 match の本人 memberState、Storage の UID prefix、送受信 outbox、契約権利、外部予約を別の内部処理で確認する。accountDeletionFinalizations/{uid} はサーバー管理で、同一世代・要求版・照合実行 ID に対応する観測だけを採用する。記録なしは未確認、実行中断は pending_verification、観測完了は verification_blocked。内部再照合では置換対象の runId を指定する。定期再実行や公開 API はない。

クラウド側のアップロードと配送の排出、孤児データの範囲、正式保持方針と運用証跡は未確認。verified への遷移と消去完了通知は利用できない。アクセス判定には元の要求を維持する。移行・復旧時に要求を削除しない。
