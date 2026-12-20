# オンライン部屋サーバー（Cloudflare Workers + Durable Objects）

`index.html` の「オンラインで遊ぶ（1人1デバイス）」モードが接続するサーバーです。
1部屋 = 1 Durable Object で、役職配布・投票集計・夜の解決・勝敗判定は
すべてサーバー側で行い、各端末には本人の情報だけを送ります。

- 本番URL: https://werewolf-game.akair7jp.workers.dev
- ゲーム本体: https://akair7jp.github.io/werewolf-game/
- 部屋は作成から24時間で自動失効します。

## API

- `POST /api/rooms` … 部屋作成 `{ hostName, hostPlays }` → `{ code, token, hostPlays }`
- `POST /api/rooms/:code/join` … 参加 `{ name }` → `{ playerId, token, code }`
- `GET /api/rooms/:code/ws` … WebSocket。接続後に `{type:"auth", token}` を送ると
  `{type:"state", view}` が届き、以降は操作メッセージを送る。

## 開発

```sh
node test/test.mjs   # ロジックの自動テスト
npx wrangler deploy  # デプロイ（要 Cloudflare ログイン）
```
