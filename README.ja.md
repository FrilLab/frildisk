# FrilDisk — ブラウザストレージ管理

**発見. 検査. 解放.**

FrilDiskは、ウェブサイトのブラウザストレージをローカルで発見・可視化・検査・安全に管理できる、プライバシー重視のChrome拡張機能です。

- **100%ローカル処理**: アカウント、サブスクリプション、テレメトリ、外部サーバー、リモート実行コードは一切ありません。
- **既定で読み取り専用**: OPFS、IndexedDB、Cache Storage、Local/Session Storage、Service Worker、Storage Buckets、ローカルAIモデルファイル、SQLiteデータベースコピーを安全に検査できます。
- **安全なスコープ指定クリーンアップ**: コア層で保護オリジンを強制し、Cookieは保持されます（ただしCookie保持はログイン維持を保証しません）。
- **スナップショットと自動化**: メタデータJSONスナップショット、SHA-256検証済みZIPフルスナップショット、差分比較、ドライラン選択的復元、重複検出、しきい値通知ルールに対応しています。

> **リリース状態**: `v2.0.0-rc.3`（セキュリティ・整合性強化リリース候補 — 手動Chrome QAおよびストア審査待ち）

## 今後の製品方針

FrilDiskは、ストレージ編集・監視・データライフサイクル分析・ローカル開発とテストのための **Browser Storage Workbench** へ発展します。Popupはランチャー、Side Panelは現在のページの作業、Workspaceタブは独立したデータベースとテスト作業を担当する計画です。これらはRC.3で実装済みの機能ではありません。[ロードマップ](docs/roadmap.md) · [進捗管理 #1](https://github.com/FrilLab/frildisk/issues/1)。

## 主な制約と注意事項

- **計測範囲**: 許可されて計測されたオリジンのみを表示します。ブラウザ全体の物理ディスク使用量ではありません。
- **不明と0の区別**: Opaqueレスポンスや計測不可のデータは「不明」として表示され、`0 B`として扱いません。
- **Cookieとログイン**: FrilDiskはCookieを削除しませんが、Local StorageやIndexedDBにトークンを保存するアプリではログアウトされる場合があります。

## 開発コマンド

```sh
pnpm install --frozen-lockfile
pnpm lint && pnpm typecheck && pnpm test && pnpm build && pnpm zip
pnpm test:browser
```

[English README](README.md) · [한국어 README](README.ko.md) · [プライバシーポリシー](PRIVACY.md) · [セキュリティポリシー](SECURITY.md)
