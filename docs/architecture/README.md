# Throughline 機能図とsource対応

Throughlineは、5つのhost（Claude Code、Codex、Grok、Cursor、Antigravity CLI）の会話を記録し、後続sessionへ復元する。この文書は全体図と、機能ごとの詳細正本への索引である。各詳細は実file/関数、状態/所有、失敗/停止/取消/unknown/cleanupを表に結ぶ。

## 詳細正本

- [入口と記録・引継ぎ](current-entrypoints.md): CLI dispatch、SessionStart、DB、初回handoff、Stopの保存/receipt/L3/L1、Codex専用capture/hook、host adapter。
- [自動継続・旧会話入力・OS起動](current-continuation.md): Claudeのrecord/accepted/inboxと、Codexの停止準備/不変snapshot/mutation stage/公開配送API。Grok手動継続とOS共通部品。
- [文脈復元・observer・外部文脈](current-projections.md): 予算付きpush/pull、固定page/cursorと本文freshness、wait取消、auditor/caveat/room。
- [手動継続・trim・app-server診断](current-manual-continuation.md): 新threadへの記憶注入とモデル開始、同threadのrollback/injectとdurable診断、通信中断/cleanup。
- [導入・監視・診断・更新・報告](current-lifecycle.md): 製品設定と信用、複数fileの部分確定、readinessと実動作、送信受付/ack/解決。
- [observer-check](observer-check.md): `throughline observer-check` の要求/応答schema、token、キャンセル、派生cache。
- [Antigravity capture](antigravity-capture.md): Antigravity CLIの記録、`/tl`と新会話への注入、読取専用の引継ぎ。
- [remote intake](remote-ingest.md): remote端末の席（Claudeは元の行、ほかのAIは完了ターン）の独立store。
- [storage prune](storage-prune.md): 古いsessionの任意削除と圧縮、再取り込みを防ぐwatermark（ADR 0091）。
- [fork session isolation](fork-session-isolation.md): 読取専用forkの除外規則。
- [clone session isolation](clone-session-isolation.md): BellTeam分身席の記録の分離（schema v15）。
- [turn intake](turn-ingest.md): transcriptを読めないhost（BellTeamのgemini-webとOpenCode）が完了ターンを渡す `turn-ingest`。
- 設計の索引は[docs/00_overview.md](../00_overview.md)、記録/復元の図は[README](../../README.md#three-layer-memory-model)、Codex継続は[docs/05](../05_codex_first_roadmap.md)。

## 対応host

| host | session prefix | 記録の入口 | 引継ぎ |
| --- | --- | --- | --- |
| Claude Code | なし | 共通Stop hook | SessionStart / 初回prompt、自動継続 |
| Codex | `codex:` | 専用capture hook（rolloutのtask_completeを根拠に記録し、monitor stateを更新する。自動refreshは行わない） | 手動new-thread、自動継続 |
| Grok | `grok:` | 共通Stop hook | 手動継続 |
| Cursor | `cursor:` | 共通Stop hook | SessionStart |
| Antigravity CLI | `antigravity:` | `antigravity-hook session-start` / `stop`（[src/hosts/antigravity.mjs](../../src/hosts/antigravity.mjs)）。`~/.gemini/config/hooks.json` の `throughline` groupへ [install](../../src/cli/install.mjs) が登録する | 読取専用の `handoff-context` |

adapterとidentityは[src/hosts/](../../src/hosts/)にある。prefixだけでhostを区別し、prefix無しはClaudeである。

## 全体接続

```mermaid
flowchart TB
  External["5hostのhook / 利用者 / 外部consumer"] --> CLI["bin: 引数dispatch / host payload入口"]
  CLI --> Install["導入・解除 / 製品hookとskillの配置"]
  CLI --> Capture["共通Stop / Codex専用capture / antigravity-hook stop"]
  CLI --> First["SessionStart intent / 初回promptでhandoff"]
  CLI --> Auto["Claude・Codex自動継続 / 旧入力配送"]
  CLI --> Manual["手動新thread / 明示trim / 診断smoke"]
  CLI --> Projection["復元 / recall・detail / 公開context・observer・observer-check"]
  CLI --> Ops["monitor / doctor / factory診断 / migrate・self-update"]
  Transcript[("外部所有transcript / Codex rollout / Antigravity JSONL")] --> Capture
  Transcript --> Auto
  Transcript --> Projection
  Capture --> DB[("製品DB: L1・L2・L3 / session・snapshot・room・pending・baton")]
  Capture --> Summary["L1 backend / L3分類"]
  Summary --> DB
  Capture --> Receipt[("製品receipt / monitor state / 固定error")]
  First --> DB
  First --> Local[("Claude auto record・inbox / 製品設定")]
  Auto --> Local
  Auto --> DB
  DB --> Auto
  DB --> Projection
  Projection -->|roomのみ保存| DB
  Receipt --> Projection
  DB --> Manual
  Ops --> DB
  Ops --> Local
  Receipt --> Ops
  Install --> Config["各hostの設定(~/.claude, ~/.codex, ~/.grok, ~/.cursor, ~/.gemini/config/hooks.json) / 製品配置物 / monitor task"]
  Auto --> Native["公開native配送API / 製品OS helper"]
  Manual --> Native
  First --> Adapter["host adapterの注入返却"]
  Projection --> Result["公開JSON・text / cursor・pending / 呼出元へ"]
  Native --> Host["外部host: 実停止・入力採用・モデル実行・画面"]
  Adapter --> Host
  Config -.-> Host
  Capture --> Error["固定code観測 / private error store"]
  Auto --> Error
  Error --> Report["明示有効時だけ署名report / verified受付後ack"]
  Report --> Receiver["外部中央受け口 / 処置は別所有"]
  Result -.-> Consumer["consumerの消費保存 / 表示・業務完了は別所有"]
```

線は複数fileを一括commitする意味ではなく、破線は外部適用/consumerの証明範囲を分ける。Codex自動継続の台帳はDB、Claude record/inboxはprivate fileに置く。receipt・monitor state・固定errorは別の保存先で、図の一ノードへの併記は同じstateの所有/確定境界を意味しない。

## 共通契約

- **remote intake**: remote端末の席は製品所有の別storeに記録し、既存のrecent-session rendererを再利用する。関数/データフロー/保存境界/CLI接続の正本は[remote intake](remote-ingest.md)。remote recordは共有DB schemaとhost hookを変えない。
- **fork隔離**: 読取専用fork sessionは `sessions`（schema v13）にlabelが付き、自動の主記憶選択・merge・初回promptのhandoffから除外される。明示的な読取ではlabel付きで参照できる。正本は[fork session isolation](fork-session-isolation.md)。
- **保存先**: DB、log、state、receipt、runtime errorとその設定の全pathは `src/storage-roots.mjs` が `THROUGHLINE_HOME` または既定値から決める。hostは `THROUGHLINE_HOME`、`storage locate --json`、`storage export --to <dir> --json` だけを使う。正本は[ADR 0073](../adr/0073-storage-location-and-export-contract.md)。
- **hook設定の生成**: `install` と `harness-entries --json` は `src/cli/install.mjs` の同じbuilder群を使う。共有CLI fileの単独writerであるhostは `install` ではなく `harness-entries` を適用する（Antigravityは `--antigravity`）。正本は[ADR 0074](../adr/0074-harness-entries-contract.md)。
- **外部契約**: CLI名/引数/JSON schema/exit/stdout/stderr、5hostのhost別hook形、記憶/receipt/cursor/baton/後継と設定信用、保存/移行とreport/ackの意味を保つ。

## 責任の分担

| 機能 | 責任と接続 | 詳細 |
| --- | --- | --- |
| CLI dispatch・hook入口 | binは引数/公開名/入口例外、各runはstdin/host返却、固定errorとprivate logは別。hookごとにexit2/deny/continue/skipが異なり、共通catchへまとめない | [入口](current-entrypoints.md) |
| DB/schema・merge・pending/baton | getDb/openReadOnlyDbが接続、各writerがtransactionと保持を所有する。mergeとpending/batonは別々に確定する | [入口](current-entrypoints.md) |
| 5hostの記録・L2/L3・receipt・L1 | host adapter/identity、transcript reader/backfill、Codex capture、Antigravity Stop、receipt、L1 summarizerがそれぞれの規則を所有する。Claudeはappend、Grokは書換世代、Codexはrollback後置換と、host別の契約を保つ | [入口](current-entrypoints.md) |
| 初回handoff | executorがpending→選択→merge→accepted→backfill→contextを調停し、host adapterが注入形を返す | [入口](current-entrypoints.md) |
| Claude auto・forward | private record/accepted/claim/inboxとOS terminalが別所有。workerは作用順を調停する | [継続](current-continuation.md) |
| Codex auto | storeのCAS/snapshot、memoryの描画/要約、host観測、公開配送、orchestratorが別所有。実停止/mutation_stage/continuedと後続goal/queueは別の確定 | [継続](current-continuation.md) |
| 文脈/pull/public projection | HandoffRecordは中間表現で、各rendererが予算/表現を決める。公開CLIがDB接続/JSON/exitを持つ | [投影](current-projections.md) |
| observer・observer-check・auditor・caveat・room | 完了根拠、本文freshness、consumer消費位置、room書込は別所有 | [投影](current-projections.md)、[observer-check](observer-check.md) |
| 手動new-thread・trim・診断smoke | app-serverがtransportと要求相関、明示操作がnative順序、CLIがopt-inと表示を持つ | [手動](current-manual-continuation.md) |
| hook導入/解除・信用検査 | installは設定書込と配布、hook命令は `src/hosts/hook-commands.mjs`、Codex診断は `src/hosts/codex-hook-diagnosis.mjs`、doctorは表示、factoryは公開投影 | [運用](current-lifecycle.md) |
| monitor・VSCode task | state/live usageの合成、表示cacheと端末寿命、task配置は別helper | [運用](current-lifecycle.md) |
| OS/起動・自己更新 | `os/` 配下のquote/PTY/ACL/runtime/package journal、self-updateの順序 | [継続](current-continuation.md)、[運用](current-lifecycle.md) |
| runtime error・送信・回復 | store/context/observer、report/trigger、中央の受付/処置は別所有 | [運用](current-lifecycle.md) |
| config/temp/path helper | host別configのschemaと既定、各writerのACL/lock/cleanup、project比較の意味は各所有者が持ち、統合しない | 各詳細 |

accepted/captured/queued/continued/ready/updated/ackは別の確定点であり、一つのdoneに変換しない。取消APIの無い同期処理に取消はなく、強制終了/通信喪失は段階ごとの確定済み状態とunknownとして扱う。
