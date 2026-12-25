# 調査・移行メモ（2026-12-26 更新）

## リポジトリとデプロイ

- GitHub repository: `compassmkn/neo-nomura-info`
- Working branch: `fix/event-isolation-and-delete`
- PR #1: Draft / open / unmerged
- 本番サイトの切替は未実施
- Supabase project: `mgjximezlrioufyfrkdi`
- Edge Function `nomura-api`: ACTIVE / version 32 / `verify_jwt=false`（関数内でHMAC署名セッションを検証）

## データ・セキュリティ監査

- events: 5、event_days: 19、participants: 6、route_options: 315、lodging_options: 4、event_responsibles: 4、event_progress: 14、legacy_import_conflicts: 5
- transport / lodging / bath / help の参加者イベント不一致は各0件
- 全16テーブルでRLS有効。anon/authenticatedへの直接テーブル権限付与なし
- 参加者を参照する子テーブルは (participant_id, event_id) の複合外部キーでイベント一致を強制
- 削除バックアップ関数は SECURITY DEFINER。EXECUTE権限は service_role のみ
- 判断保留の旧データ5件は未解決のまま保持

## フロント/API接続の静的監査

`index.html` の Supabase ルーティング一覧と Edge Function のハンドラを照合した。以下はコード上の接続確認であり、ブラウザからの実行成功を意味しない。

- SupabaseルーティングとAPIハンドラの両方を確認：ログイン、イベント一覧/作成/削除、進捗、登録一覧/更新/削除/キャンセル、責任者、宿泊施設・割当、交通候補・提案/適用/検査、日程、ヘルプ予定、変更申請の管理/承認/確認など
- 登録画面はメール入力なしでSupabaseへ登録する構成
- キャンセルはログインセッションを使い、参加者IDとイベントIDを照合する構成
- 変更申請のセルフサービス送信はAPIのルート自体はあるが、現状501で停止中。ログイン方式への移行が必要

## GAS依存を外した機能と残作業

- 表出力：各表の表示内容をCSV（UTF-8 BOM付き）でダウンロードする方式に再構築。Excel / Googleスプレッドシートで開ける。従来の共有用Googleスプレッドシート自動生成とは異なる。旧GAS呼び出しコードも削除。
- 参加者PDF：参加者表を別ウィンドウで印刷し、ブラウザの「PDFとして保存」を使う方式に再構築。旧GAS呼び出しコードも削除。
- 交通PDF：交通表を同じ印刷方式に再構築。後から生成される交通PDFボタンにもイベント委譲で対応。旧GAS呼び出しコードも削除。
- パスワード変更：Supabase Edge FunctionのSecretsを安全に更新する仕組みが未整備のため、GAS呼び出しを使わない案内表示に切り替えた。現状はDashboardで `SITE_PASSWORD` を手動更新する必要があり、画面内変更機能は未移植。

これらはコード上の実装確認であり、実ブラウザでのCSVダウンロード・印刷・PDF保存は未テスト。

なお、`submitChangeRequest` はGASフォールバックではなく、Supabase API側で明示的に501を返す停止中機能。

## 実行テストの状態

- DB読み取りによる整合性・権限監査は実施済み
- Edge Functionの稼働状態とversion 32を再確認済み
- 現地交通テーブルは一時テストデータでINSERT→UPDATE→DELETEをDB内で実行し、正常終了を確認（実データは残していない）
- 風呂予定API（一覧・登録・削除）を追加し、Edge Function version 32としてデプロイ済み。ブラウザ/API実行テストは未実施
- ブラウザ/API実リクエストによるログイン・登録・更新・キャンセル・PDF生成・イベント削除のE2Eテストは未実施
- 実データに対する削除・宿泊自動割当などの変更操作は実行していない

## 2026-12-26 追加実装：風呂予定

- 既存の参加者 `schedule_additions` 文字列への書き込みをやめ、`bath_schedules` にイベント単位で保存するAPIへ移行。
- 一覧・複数参加者への登録・1件削除を実装。参加者IDが同じイベントの有効登録であること、活動日であること、時間・内容をサーバー側で検証。
- 風呂予定表はSupabaseから読み込み、管理者／統括のみ削除操作を表示。
- API version 32としてデプロイ済み。DBの一時データCRUDと実ブラウザからの操作は未検証。

## 2026-12-26 追加実装：現地交通

- 現地交通の入力項目は「移動日・移動手段・出発場所・出発時刻・到着場所・到着時刻」の6項目に簡素化。
- 参加者割当・定員・備考は入力項目から削除。
- `local_transport_schedules.transport_mode` を追加し、APIはイベント単位の一覧・登録・編集・削除に対応。
- 保存時は管理ロール、イベント日付、必須6項目をサーバー側で検証。
- Edge Function version 31としてデプロイ済み。デプロイ状態ACTIVEを確認。
- DB内の一時データによるCRUDテストは成功。APIへのHTTPリクエストと実ブラウザでの表示・保存確認は未実施。

## 本番切替前の必須作業

- 残存4機能の仕様確認と移植
- 変更申請セルフサービスをログインセッション方式に移行
- 風呂・お手伝い・現地交通の各画面/データの読み書き接続を個別に点検
- テスト専用イベントで削除バックアップと復元手順を検証
- ブラウザから主要フローをE2Eテスト
- ログイン試行制限などの追加ハードニング

全機能の移植とテストが完了するまで、PR #1はマージせず、本番切替もしない。
