# Pairchi 運用手順（PR-09）

## 環境と調査記録

|用途|現状と可能な操作|未設定・開始前確認|
|---|---|---|
|development 開発・回帰|config/development-firebase.json、firebase.json、Expo SDK 57。EAS development は内部開発クライアント。demo-langmate で下記ローカル操作のみ|端末からの到達性、署名、実機動作は未確認。クラウド値を混在させない|
|staging 合成データ検証用|eas.json の staging / preview は preview 環境、staging チャネル、内部 APK。設定テンプレート、事前確認テストのみ|承認済み登録は空。別プロジェクト・bucket、IAM、短期認証、EAS識別子、Rules連携、費用承認、外部Pushと退会dispatch停止を確認。接続・配備不可|
|production 公開用|production プロファイル・同名環境とチャネルは定義のみ。ローカル設定レビューのみ|実登録、IAM、署名、監視、復旧、配備証跡、責任者承認なし。接続・配備・公開不可|

app.config.js と [環境手順](firebase-environments.md) を参照。.firebaserc.example は仮値。リモート更新は閉鎖。GitHub Actions は ci.yml（main向けPR、main push、手動）の静的品質、Rules、Functions単体・E2E、バンドルと dependency-security.yml。実環境への配備経路として使わない。PR #25 の6件成功は前回分。今回のHosted CIは未実行。

既存 scripts/firebase_deploy_preflight.mjs、staging_registration.mjs、firebase_deploy_staging.mjs は配備前条件用。operations.test.mjs / operations_e2e.mjs は文書同意、集計や運用機能の回帰用。moderation_admin.mjs と各 fixture は操作を伴い得るので稼働確認に使わない。docs/observability_error_logging_baseline.md と各 workflow を維持。既存の退会照合・プロフィール復帰は全サービスのバックアップには使えない。リポジトリに定期バックアップやクラウド復元の実績なし。

## 開発時の確認

Node 22、Java 21。起動は環境手順に従う。Web は npm run web。既存開発データを使うプロセスを停止して試験しない。別のEmulator試験が標準ポートを使う場合は終了を待つ。

- `node scripts/local_operations.mjs health` は同一ホストの127.0.0.1へ1回ずつGET。Hub 4400 /emulators の登録と Auth 9099、Firestore 8080、Storage 9199 (/v0/)、Functions 5001 のHTTP応答を照合。Functionsのルート404は関数名を指定しない場合の通常応答。Web 8081 /status はMetroの応答を確認。正常は待受確認まで。関数実行、認証成功、描画やデータ整合は別途確認。接続拒否は停止、2.5秒超過・権限不足・不整合は取得不能。WSL外からの疎通は別確認。判定はJSONを読む。
- `node scripts/local_operations.mjs sample` は固定合成例のみ。push は notificationOutbox.ts の status 別（total 9、pending 未処理2、processing 処理中1、sent 送信済2、skipped 除外1、retryable_failed 再試行待ち1、delivery_unknown 配信結果不明1、permanently_failed 恒久失敗1）。試行回数や端末数と区別。sent は端末到達保証なし。receiptStatus は別軸で合算しない。
- deletion は accountDeletion.ts、accountDeletionLifecycle.ts、accountDeletionProcessor.ts の要求状態（旧 requested 含む7種）。completed 後の最終照合は別。reports は safety.ts と moderation.ts の reportReviews.state 5種。原通報や異議申立を重複計上しない。各1件。欠損・未知状態は区分全体を null（取得不能）、有効な空配列だけ総数0。状態変更時は定義と試験を一緒に見直す。
- `node --test scripts/local_operations.test.mjs` で集計・判定を再確認。定期実行、実データ検索、再送、再処理なし。

## 障害時の確認順

発生時刻・対象環境・直前変更・影響・匿名化したエラー種別だけを記録。影響範囲不明、データ不整合、費用超過は作業を止め責任者に引き継ぐ。解消後は同じ確認と合成試験を実施し、復旧時刻と未解決点を残す。

|事象|順序と判断|
|---|---|
|Firebase停止|Hub→個別応答→ポート競合とJava→起動ログ。未保存データと所有者を確認。停止済みの空の開発環境だけ手順通り起動。クラウド疑いは管理者がサービス状況を確認|
|Functions失敗|build→関数読み込み→該当時刻のエラーと依存サービス→隔離E2E。外部処理の確定前は再投入しない|
|Push滞留|pushProcessor.ts の push_outbox_processed の attempt、normalizedResult、durationMs → push_outbox_transport_failure / push_worker_error → receipt_query_failed / receipt_processing_failed。既存ログで期限、lease、provider、Schedulerを照合。不明配信と予約は保留。fakeで再現し担当へ。sampleで実滞留は判定できない|
|取得失敗|環境選択→接続→セッション→Rulesとindex、エラー分類。合成アカウントで再現。空一覧として保存しない|
|Web停止|8081とMetroログ→Node・依存→競合確認→停止中なら npm run web → /status と画面確認。8080はFirestore|
|バックアップ失敗|世代・容量→出力先と権限→完了記録とハッシュ。不完全世代を隔離。前回成功分を保持し新規出力先で再試験|
|復旧失敗|切替中止→元環境維持→世代・形式・件数・UID参照確認→別の空環境で再検証。重複送信と退会再実行を防ぐためワーカー停止を維持|
|費用増加|期間と環境→サービス別使用量→再試行、購読再接続、転送、ログ量、CI再実行を比較。新規実行を保留し予算担当に通知。変更は見積と承認後|

## バックアップと復旧

事前に責任者が環境、対象時刻、許容損失時間と復旧目標、世代数、保管期限、費用を承認する。世代ごとに日時・対象・形式・版・件数・ダイジェストを保管し、原本を保持。秘密情報と利用者データをGit・レビュー資料に入れない。

|対象|退避と復旧順|限界|
|---|---|---|
|ソース|基準commitと未コミットpatchを別保管。空の作業コピーで適用しtree照合、lockからビルド|未収録ファイル、署名鍵、配備状態は戻らない|
|Firebase設定|firebase.json、Rules、indexesとFunctionsを同じ版で復元しEmulator試験|IAM、実index構築、コンソール設定は別管理|
|環境別設定|app.config.js、eas.json、configとテンプレートを戻し、管理者が承認済み設定台帳と環境別に照合|秘密値・証明書は別の管理元から再設定。仮値で配備しない|
|Auth|隔離環境にアカウント世代を先に復元しUID・属性・参照を照合|パスワード互換、セッション、外部認証、MFAとプロバイダ設定は未検証|
|Firestore|同時点のエクスポートを空DBで復元。コレクション件数、代表文書、Auth参照、退会世代を確認|Rules、index、サービス間の時点一致は別確認|
|Storage|世代別のオブジェクトとメタデータを別bucketへ戻し、パス・件数・内容ハッシュとUID参照を確認|転送費、公開URL、権限、過去世代の欠落に注意|
|運用文書|docs と別保管の承認記録を版指定で復元し、責任者・手順・有効期限を確認|Git外の記録は別途保全が必要|

ローカル演習は空の作業ディレクトリに現行Rulesをコピーし、別ポート（Auth 19099、Firestore 18080、Storage 19199、Hub 14400）を設定。demo-pr09-restore 専用の firebase emulators:exec --only auth,firestore,storage で空を確認し合成データ投入。--export-on-exit で未使用パスへ保存し、終了後に同一構成で --import して件数・内容を照合。Functionsを起動しない。開発用パスや既存プロセスに対して実施しない。

クラウド退避・復旧、有料の世代管理・定期保存は未実施。契約・対応形式・費用の承認後に別途設計する。復旧点以降の退会、削除、同意撤回を照合し、復活や通知重複を防げるまで切替とdispatchを保留。差異があれば旧環境を維持する。

## 月間費用モデル

30日、N人が毎日利用。1人日あたりFirestore読取100・書込20（購読・バックエンド込みの仮定）、画像転送5 MB、通常Functions 10回。1人平均保管20 MB、DB 2 MB。データ量は十進。pushProcessor と accountDeletionProcessor の5分ごとの2ジョブが仮に稼働すれば月17,280回。モデル上1回2読取、1実行あたりログ1 KB、0.5秒・0.25 GiB・1 vCPU。全量4世代を月中保持する仮定でバックアップはDBと画像のみ。

|N|読取 3000N+34560|書込 600N|Storage GB / 転送GB|Functions F=300N+17280|ログGB|退避GB|
|---:|---:|---:|---:|---:|---:|---:|
|100|334560|60000|2 / 15|47280|0.04728|8.8|
|1000|3034560|600000|20 / 150|317280|0.31728|88|
|10000|30034560|6000000|200 / 1500|3017280|3.01728|880|

月額概算は各列の数量×対応単価の和。読書込は1件、保管はGB月、転送・ログはGB、実行は1回。さらにDB保管0.002N GB月、F×0.125 GiB秒、F×0.5 vCPU秒、Scheduler 2ジョブ月、Expo/EAS 4ビルド月、Actions 20回×全ジョブ合計30分=600ランナー分/月を各単価で加える。これらは将来の仮定で、単価は全て変数。実見積では契約の課金単位に換算し、重複課金を避ける。Auth、削除・索引・オブジェクト操作、ログ長期保持、復元・転送、CI成果物、固定プラン、税は別枠。再試行、再購読、画像サイズを増減して再計算。無料枠の保証なし。今回のローカル操作で新規契約・有料処理なし。

## 公開判断

ローカル試験の範囲は提出時TEST_REPORT参照。実環境、端末・署名、実Push、監視当番、クラウド復旧、規約・保持方針と公開窓口は未確認。費用・環境作成・配備・公開は別承認待ち。production-readiness-inventory.md §11 の停止条件と commercial_beta_qa_checklist.md を維持。旧資料のファイル有無は現行treeを優先する。PR-08のFIX-01（交流相手の現行同意・年齢申告）、FIX-02（診断出力への自由記述等の混入防止）は未解決。前回Push E2Eは初回失敗後に再実行成功、原因未確定。退会dispatch、退会完了通知、商用公開は引き続き停止。
