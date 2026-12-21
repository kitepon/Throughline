# observer-check: request内の完了source共有

`throughline observer-check --json` は、複数projectの完了sourceが前回から変わったかを一回の呼出しで判定する。request/resultの形は [observer-check.schema.json](../observer-check.schema.json)（v1）。既存の `observer-read` / `observer-wait` のread・wait・cursor・本文投影は変わらない。consumer側の順序・分割・保存と、runnerの供給はproduct外の責任である。

対応host: Claude Code / Codex / Grok / Cursor / Antigravity CLI（`src/hosts/`、Antigravityは `antigravity-hook stop` と `~/.gemini/config/hooks.json`、詳細は [antigravity-capture.md](antigravity-capture.md)）。完了sourceの確認対象はClaude receiptとCodex rolloutである。

## 構成

| 要素 | 所有する責任 | file |
|---|---|---|
| CLI | argv検証、bounded stdin、取消handler設置、stdout一回write、固定error | `src/cli/observer-check.mjs` |
| core `checkObserverProjects` | request全項目の事前検証、項目境界のyieldと取消確認、確認値の生成と検証 | `src/observer-check.mjs` |
| catalog `createObserverCheckCatalog` | request内の一覧・parse cacheの所有、`read(projectPath)`でproject SHA・全完了対象fingerprint・曖昧判定を返す | `src/observer-turn-feed.mjs` |
| 取消handler | signal・disconnect・親process監視（`observer-wait`と共有） | `src/observer-cancellation.mjs` |
| Codex一覧 `listCodexThreadCandidates` | rolloutの一覧とmetadata（cwd等）。任意の`sessionMetaCache`を受ける | `src/codex-thread-index.mjs` |

catalogは本文DB・consumer cursor・永続stateへ作用しない。Codex project比較はindexの既存normalize/descendant判定を使う。

## CLI契約

- 呼出し: `throughline observer-check --json`。引数は `--json` のみ。
- 入力: 1 MiB以下のUTF-8 JSONをEOFまで読む。超過・不正UTF-8・不正JSONは `E_OBSERVER_CHECK_ARGS`。
- request: `{schema: "throughline.observer_check_request.v1", projects: [{id, projectPath, after}]}`。`projects` は1〜256件、`id` はUTF-8 1〜128 bytesで重複不可、`projectPath` は絶対path・4096 bytes以内、`after` は `null` か1〜512 bytesの確認値。未知keyは拒否。
- result: `{schema: "throughline.observer_check_result.v1", status: "complete", results: [...]}`。resultsはrequestと同じidと順序で1件ずつ。各項目の `status` は次のいずれか。

| status | token | 意味 |
|---|---|---|
| `changed` / `unchanged` | 新しい確認値 | 全完了対象のfingerprintが `after` と違う／同じ |
| `resync_required` | `null` | `after` が不正・旧版・別projectの値 |
| `error`（`code: E_OBSERVER_CHECK_SOURCE`） | `null` | projectの不存在・権限失敗、source失敗、曖昧な完了対象 |

- 確認値: `tloc1.` + canonical base64url、512 ASCII bytes以内。内部version・project SHA・全完了対象fingerprintに束縛され、consumer cursorではない。cursorは変更しない。
- 全体失敗: stdoutは空、stderrへ `{schema, status: "error", code}` とLFを書き、exit 1。codeは `E_OBSERVER_CHECK_ARGS` / `E_OBSERVER_CHECK_INTERNAL` / `E_OBSERVER_CHECK_CANCELLED`。catalogの共通一覧生成失敗（Codex一覧失敗、metadata不明）は全体失敗になる。
- 正常: stdoutは全件完了の一JSON+LF、exit 0。個別のsource失敗は他項目を妨げず complete で返る。本文・path・stack・raw errorは結果に含めない。

```mermaid
flowchart TD
  Bin[bin dispatch: observer-check --json] --> Signals[共有取消handler: signal/disconnect/親監視]
  Signals --> Input[bounded UTF8 stdin + EOF]
  Input --> Args[core: request全項目を事前検証]
  Args --> Loop[項目境界yield/取消確認]
  Loop --> Project[実在canonical project / 重複計算cache]
  Project --> Token[afterのversion/project束縛を検証]
  Token -->|不正又は失効| Resync[resync_required / null]
  Token -->|初回又は有効| Catalog[catalog: 遅延生成/完了source snapshot]
  Catalog --> Compare[全対象fingerprint比較 / changed又はunchanged]
  Catalog -->|個別source失敗/曖昧| ItemError[error / null / E_OBSERVER_CHECK_SOURCE]
  Project -->|不存在/権限失敗| ItemError
  Compare --> Buffer[request順の全結果を保持]
  Resync --> Buffer
  ItemError --> Buffer
  Buffer --> Loop
  Loop -->|全件完了| Commit[最後のyield/取消確認後にstdout一回write]
  Commit --> Out[complete JSON / exit0]
  Input -->|不正/上限超過/取消| Fail[stdout空・stderrに固定code / exit1]
  Args -->|構造/型/件数不正| Fail
  Catalog -->|共通一覧生成失敗| Fail
  Loop -->|取消観測| Fail
  Commit -->|write前取消| Fail
  Out --> Cleanup[finally: input/取消listenerとtimer/cacheを解放]
  Fail --> Cleanup
```

## 取消と確定点

- write前に観測した取消は全結果を破棄し `E_OBSERVER_CHECK_CANCELLED` で失敗する。
- 同期source読取中の即時取消は保証しない。取消確認はsourceと項目の境界で行う。
- write開始後のpipe断・強制終了による不完全JSONは結果不明として扱われ、転送済みbyteの撤回は保証しない。閉じたstderrへは報告できないが、失敗exitは返す。
- listenerとtimerはerror/closeとwrite callbackで回収する。
- 完了sourceの読取・確認値生成と、consumerの全page・append・state採用は別の確定点。pending先行・同巡除外・分割・前request成功の保持はconsumerが所有し、CLIは分割しない。

## 完了source読取の再利用

Codex rolloutは数千件・数GBになり得るため、request間とread/wait間で派生dataを再利用する。派生dataはすべて `<app-state>` 下のmode 0600のfileで、本文・session id・projectのpathは入らない（rolloutのpathはkey）。読めない・壊れている・別版・形が違う項目は空として作り直す。保存は一時file+renameで行い、失敗は結果に影響しない。同時実行は後勝ちで、失われた項目は次回の全文解析で戻る。

| file | schema | キー → 値 | 再利用条件 | 書込み |
|---|---|---|---|---|
| `codex-session-meta.json` | `throughline.codex_session_meta_cache.v1` | rollout path → `dev/ino/size`とsession_metaのcwd/source/cli_version | `dev/ino`が同じでfileが読んだ時より小さくない（縮んだfileは読み直す）。rolloutを開かない | 先頭行が空又は途中でcwdが取れない時は保存しない。一覧に無いpathは外す |
| `observer-check-rollouts.json` | `throughline.observer_check_rollout_cache.v1` | rollout path → host、thread SHA、history floor、最新完了時刻、source SHA、chain prefix digest、空か | path・thread id・`dev/ino/size/mtimeMs/ctimeMs`・Throughlineの版がすべて一致。全文解析なし | closeの時に新しい要約があれば、現存するrolloutの分だけ書く。`cachePath: null`は保存しない（試験用） |
| `observer-read-rollouts/<project SHA256>.json` | `throughline.observer_read_rollout_cache.v1` | project内の一致rollout → `id`、`dev,ino,size,mtimeMs,ctimeMs`、完了chain（hashとtimestampだけ） | id・stat・Throughlineの版がすべて一致 | 解析の前後でstatが同じ時だけ保存。新項目又は消えたrolloutがある時だけ書く。一致rolloutが無いprojectはfileを読み書きしない |

不一致又は未保存のrolloutは全文解析し、読取前後のfile一致と破損行を確認する。発見後の変化と破損行はcheckでは失敗になる。既read/waitの許容規則は変わらない。再利用しても出力のtoken・status・cursor・chain・page・DB本文投影は全文解析した場合と同じ値になる。

`observer-read-rollouts/` は退役したprojectの分が残る（`shortcut`: 自動では消さない。多数退役したら`observer-read-rollouts/`を消してよい）。

```mermaid
flowchart TD
  Core[check core: 全request検証] --> Catalog[createObserverCheckCatalog: request内の一覧を一度取得]
  Catalog --> Index[listCodexThreadCandidates: 一覧とmetadata / cwdはcodex-session-meta.jsonを再利用]
  Index -->|一覧失敗又はmetadata不明| Error
  Catalog --> Store[app-state observer-check-rollouts.json: 前request要約を読む / 壊れ・別版は空]
  Catalog --> Project[read: 実在canonical projectとpath比較]
  Project --> Receipt[claudeCandidates: private receipt snapshot]
  Project --> Cache[該当rolloutだけ: request内再利用]
  Cache --> Stat[発見時statと現statを照合]
  Stat -->|path/thread id/dev/ino/size/mtime/ctimeが保存要約と一致| Summary[保存要約を再利用: 全文解析なし]
  Stat -->|不一致又は未保存| Guard[全文解析と読取前後のfile一致と破損行確認]
  Guard --> Chain[Codex完了chain組立て -> 要約: host/thread/floor/latest/source/prefix digest]
  Store --> Summary
  Receipt --> Result[全完了対象のfingerprintと曖昧判定]
  Chain --> Result
  Summary --> Result
  Result --> Core
  Project -->|source失敗| Error[callerへthrow: core又はCLIで固定codeへ写す]
  Stat -->|発見後変化| Error
  Guard -->|変化又は破損| Error
  Core --> Cleanup[finally close: 新要約があれば現存rolloutだけ一時file+renameで保存 / 失敗は無視 / cacheと一覧参照を解放]
  Existing[read/wait] --> Legacy[同じ完了chain組立て]
```

catalogは対象の一覧・metadataをrequestごとに1回取得し、同じrolloutの全文解析を高々1回にする。metadataからprojectを特定できない一覧は全体失敗で、未変更として扱わない。`observer-read` / `observer-wait`（`readObserverTurnPage` / `resolveObserverTurnFeed`）は `codexCandidates` を通り、次の経路でrolloutを再利用する。引数なしの `listCodexThreadCandidates` 呼出し（doctor/codex-threads/token-monitor等）は変わらない。

```mermaid
flowchart TD
  Entry[observer-read / observer-wait] --> Cand[codexCandidates: project SHAとapp-state]
  Cand --> MetaStore[app-state codex-session-meta.json: 読む / 壊れ・別形式は空]
  Cand --> List[listCodexThreadCandidates: readdirとstat]
  MetaStore --> Hit{pathのdev/inoが保存と一致しfileが縮んでいない?}
  List --> Hit
  Hit -->|一致| Cwd[保存cwdを使う: rolloutを開かない]
  Hit -->|不一致又は未保存| First[先頭の1行だけ読む]
  First -->|cwdあり| Remember[保存へ追加]
  First -->|先頭行が空又は途中| Retry[保存しない: 次回また読む]
  List --> Prune[一覧に無いpathを保存から外す]
  Cwd --> Match[projectに一致したrolloutだけ]
  First --> Match
  Match --> ChainStore[app-state observer-read-rollouts/project SHA.json: 読む / 壊れ・別版は空]
  Match --> Same{id・dev/ino/size/mtime/ctime・版が保存と一致?}
  ChainStore --> Same
  Same -->|一致| Reuse[保存chainを使う: 全文解析なし]
  Same -->|不一致又は未保存| Parse[parseCodexRolloutFileで全文解析してchain組立て]
  Parse --> Moved{解析の前後でstatが同じ?}
  Moved -->|同じ| Keep[新chainを保存へ追加]
  Moved -->|変わった| Once[その場だけ使い保存しない]
  Reuse --> Out[Codex対象のchain]
  Keep --> Out
  Once --> Out
  Out --> Write[新項目又は消えたrolloutがあれば一時file+renameで保存 / 失敗は無視]
  Out --> Page[cursor・page・DB本文投影: 不変]
```
