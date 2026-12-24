# 調査メモ（2026-12-24）

- GitHub default branch: main
- GitHub Pages側のファイル: index.html, register.html, schedule.html, README.md
- Apps Scriptサーバーコードはリポジトリ内に存在しない。
- index.htmlはGAS_URLへPOSTするAPI呼び出しと、データ混線を抑えるクライアント側パッチを含む。
- 登録フォームは eventId を送信している。
- 個別スケジュール画面は登録IDを使って getSchedule(id) を呼ぶ。サーバー側で登録IDから所属イベントを特定し、そのイベントのデータだけ参照する必要がある。

## ワークブックから確認したこと
- 1.29-31桂川渓谷がれき撤去: event1
- 3.12-15 3月がいなんよ: eventc0749e77
- 登録シートのイベントIDはO列（15列目）。
- 進捗シートにevent1 / teacherTransport と event1 / lodgingOk の重複行が存在。
- 設定_責任者にイベントID空欄の行がある。これを特定イベントのデータと推測して削除・移動してはいけない。
- 設定_ルートと設定_宿泊先は共通設定であり、イベント削除の対象外。

## 未完了
- GASサーバーの全APIでeventIdを必須化し、読み書きの両方をイベント単位に限定する。
- 既存の管理者認証に接続したイベント削除UIを追加する。
- GASデプロイ後、テストイベントで読み書き・削除・他イベントへの非影響を確認する。
