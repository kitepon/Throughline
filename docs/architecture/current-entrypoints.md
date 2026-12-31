# source読取に対応する現行入口と記録・引継ぎ

[全体索引](README.md)から本詳細を経て実file/関数へ辿る。対応hostはClaude Code、Codex、Grok、Cursor、Antigravity CLIの5つである。

Remote Claude intake は、host別private storeを持つ独立した公開writerである。契約は[remote intake](remote-ingest.md)にある。hookを持たないhostの完了ターンは、core DBへ書く公開writer [`turn-ingest`](turn-ingest.md)が受ける。core DBの初期化は `openDb(path)` を使い、共有の `getDb()` singletonとローカルStop captureの契約は変えない。

Schema v13は `sessions` にfork印を持つ。初回promptの引継ぎとmergeはfork sessionを対象にしない。SessionStart、UserPromptSubmit、Stop、Codex capture、remote intakeは、launcherのmarkerからforkを印付けする。forkはpending handoffを登録せず、batonを書かず、Claude auto handoffを起こさない。詳細は[fork session isolation](fork-session-isolation.md)。

```mermaid
flowchart TD
  Arg[process.argv cmd/rest] --> Trigger[対象hookだけreport trigger best-effort]
  Trigger --> Switch[CLI switch: 公開subcommand名]
  Switch --> CLI[動的import→各run/rest]
  Switch --> Session[src/session-start.mjs run]
  CLI --> Err[例外: hook6種は固定runtime codeとhook log→再throw]
  Session --> Payload[stdin EOF→parseHookPayload・session_id必須]
  Payload --> DB[getDb: singleton / private DB path]
  DB --> Init[busy/first-read・WAL・journal limit・FK・initSchema]
  Init --> Register[sessions INSERT OR IGNORE]
  Register --> Pending[source clear条件→前任凍結→registerPendingHandoff]
  Pending --> Decision[logDecision: phase/session/project]
  Decision --> Host[hostAdapterのSessionStart消費能力]
  Host -->|Cursor foreground| First[executeFirstPromptHandoff→host注入]
  Host -->|その他5host| Exit[exit0]
  First --> Exit
```

monitor taskのprovisioningはgetDb後・sessions登録前に行い、失敗はstderrへ書いて継続する。Cursorの注入が配送されなかった場合もstderrへ書く。run失敗は固定runtime error・hook log・stderr・exit1となる。部分成功を正常な全体完了として扱わない。

状態の正本は製品DB、製品state、hook payloadである。表示先は各host/consumerが持つ。同期DB待ち・stdin EOF待ち・process.exitには公開の取消APIが無く、外部からの中断はcatch/finallyへ到達しない場合がある。

## hostと入口

| host | 識別prefix | 記録入口 | 引継ぎ |
| --- | --- | --- | --- |
| Claude Code | なし（既定） | 共通Stop（`process-turn`）、SessionStart、UserPromptSubmit | SessionStart/初回promptで注入 |
| Codex | `codex:` | 専用 `codex-hook` / `codex-capture`（下節） | 専用経路 |
| Grok | `grok:` | 共通Stop | chat_history書換 |
| Cursor | `cursor:` | 共通Stop | SessionStart foregroundでadditional_context JSON |
| Antigravity CLI | `antigravity:` | `antigravity-hook stop`（[Antigravity capture](antigravity-capture.md)） | `antigravity-hook session-start`のbaton注入と読取専用の `handoff-context` |

## Grok の出来事の取り合い

Grok は自分の hook file と Claude の設定の両方を読むので、1つの出来事で製品の hook が2つ動く。
`session-start`・`prompt-submit`・`process-turn` は `parseHookPayload` の直後、DB などへ書く前に
[hosts/grok](../../src/hosts/grok.mjs):claimGrokHookEvent（adapter の `claimHookEvent`）を呼ぶ（[ADR 0088](../adr/0088-grok-event-claim.md)）。

| 出来事 | 印 | 結果 |
| --- | --- | --- |
| Grok（`GROK_HOOK_EVENT` あり） | 無し | 作って処理する |
| Grok | ある（`EEXIST`） | 終了0、出力も書込も無し |
| Grok | 他の理由で作れない | 処理する |
| session id か timestamp の無い Grok | 作らない | 処理する |
| Claude Code / Cursor / Codex / Antigravity | 作らない | 変わらない |

## 公開入口の対応

| 実file/関数 | 責務・状態・作用 |
| --- | --- |
| bin/throughline.mjs | 公開CLIのdispatch/help、hook送信triggerと固定error補足、版/内部identity。`<command> --help` は一覧のhelpから該当項だけを出し、handler・hook trigger・file/DBへ触れず終了0。未知のcommandはstderrに名前を出し終了1（hookの終了2はhostを止めるので使わない）。install/uninstall/status/doctor/monitorの未知optionは[arg-guard](../../src/cli/arg-guard.mjs)がhandlerの前に終了2で拒否。`antigravity-hook stop` は[Antigravity host](../../src/hosts/antigravity.mjs)へdispatchする。package.jsonはbinと配布filesを定義 |
| [cli/install](../../src/cli/install.mjs) | 各hostのhook設定の導入/削除。Antigravityは `~/.gemini/config/hooks.json` の `throughline` groupに `antigravity-hook session-start` と `stop` を登録し、`/tl` skillを置き、`harness-entries --json --antigravity` で同じ記述子を出力する |
| [cli/antigravity-capture](../../src/cli/antigravity-capture.mjs):run → [hosts/antigravity](../../src/hosts/antigravity.mjs):recaptureAntigravity | `antigravity-capture --session <id> --json`。DBに記録済みの会話を、Stopと同じ保存の手順で記録から埋める。session・baton・L1・`updated_at` は作らない/変えない。詳細は[Antigravity capture](antigravity-capture.md) |
| src/session-start.mjs:run | stdin EOF、必須session、DB session登録、前任intent、monitor task、log。Cursor foregroundだけ初回handoffと注入まで実行 |
| 同:findLatestClaudePredecessor | project/session条件のDB行を読み、実在transcript又は保存stateで前任を選ぶ。Claude以外はprefix正本で除外 |
| src/db.mjs:getDb/initSchema/applySchemaMigrations | 製品私有DBのsingleton、WAL/timeout/journal limit/FK/schema0..15（v15は `sessions.clone_id`。v14 migrationが `codex_capture_cursor` 表と `bodies`/`details` の `(session_id, id)` indexを作る。hookはDDLを実行しない）。migrationはBEGIN IMMEDIATE取得後にversionを再読し一括transaction、失敗rollback。接続初期化失敗でcloseしthrow |
| 同:openReadOnlyDb/settleFirstRead | readOnly接続と最初のread再試行、失敗close |
| 同:migrateDefaultDb/DatabaseMigrationError | 既存DBだけを移行、未存在はnot_applicable、future schemaは拒否、finally close |

## 初回引継ぎの確定境界

```mermaid
flowchart TD
  Host[host hook payload / stdin EOF] --> Start[session-start.run: session登録とintent]
  Start --> Pending[(pending_handoffs: 製品DB)]
  Pending --> Caller[初回prompt-submit / Cursor foreground sessionStart]
  Caller --> Take[executeFirstPromptHandoff]
  Take --> Consume[consumePendingHandoff: deleteをcommit]
  Consume --> Source[Claude auto source照会 / baton / 凍結前任を選択]
  Source --> Baton[consumeBaton又はdiscardBatonOf: 別の確定]
  Baton --> Resolve[resolveMergeTarget: cycle / depth制限]
  Resolve --> Merge[mergeSpecificPredecessor: project / 時系列を検証]
  Merge --> Rows[L1/L2/L3付替えとmerged_into: 同一transaction]
  Rows --> Accept[auto継続ならaccepted sidecar: 詳細は自動継続図]
  Accept --> Fill[backfillBodies: 別transaction / 失敗log後継続]
  Fill --> Context[resume又はauto continuation文脈生成: 文脈復元詳細へ]
  Context --> Deliver[hostAdapter.deliverHandoffInjection]
  Deliver --> Visible[stdout / Cursor JSON / Grok履歴書換へ返す]
  Visible -.-> UI[hostが利用・画面表示: この返却だけでは保証されない]
  Consume -->|後続が失敗| Partial[pending消費済み / mergeやbatonの確定状況は段階依存]
  Rows -->|後続が失敗| Partial
```

全体を一つのtransactionにはしない。pending消費・baton消費・memory merge・backfillは独立しており、注入に失敗しても先行する確定は巻き戻らない。auto source照合/途中turn捕捉とaccepted sidecarは[自動継続の詳細](current-continuation.md)、文脈生成は[復元詳細](current-projections.md)に接続する。acceptedはbackfill/文脈生成/adapter出力より前であり、注入完了と同義ではない。

| file/関数 | 所有/入力/副作用と返却 | 保持する条件 |
| --- | --- | --- |
| [pending-handoff](../../src/pending-handoff.mjs):registerPendingHandoff/consumePendingHandoff | intentを登録。consumeはBEGIN IMMEDIATE下でselect/delete/commitし、無ければnull。失敗rollback後throw | 幽霊sessionのintentをSessionStartだけでmergeへ進めない |
| [baton](../../src/baton.mjs):writeBaton/consumeBaton/discardBatonOf | project単位upsert、bornAt基準TTL。未来batonを残し、期限超/有効なbatonをconsume時に削除 | 状態所有は製品DB。後続の配送成功は保証しない |
| [handoff-executor](../../src/handoff-executor.mjs):executeFirstPromptHandoff | pendingを消費し、auto source→baton→凍結前任の選択とmerge/backfill/context生成を調停 | backfill失敗は記録して継続する |
| [session-merger](../../src/session-merger.mjs):resolveMergeTarget/mergeSpecificPredecessor | cycle/depth、同project/時系列等を検証。3層rowを新sessionへ移し旧session.merged_into更新 | originは保持。L2 table不在の旧schema互換例外以外はrollback/throw。新側/既merge/自己mergeはno-op |
| [prompt-submit](../../src/prompt-submit.mjs):run/commandTextFromPrompt/isBatonCommand/isClearCommand/maybeRunPromptSpike | payload解析、引継ぎ/forwarded human入力、slash判定、batonとhost後処理。実験spikeのmarker/log/state/注入も同居 | 自動継続/Grok起動先は自動継続詳細へ接続 |
| [host index](../../src/hosts/index.mjs):parseHookPayload/hostAdapterForSessionId | Grok/Cursor envelopeを正規化し、5host adapterへ委譲。identityがprefix正本 | Codex専用hookは下節の別経路。Grok/Cursorのstate表現とClaude識別を同一視しない |
| [Grok注入](../../src/grok-history-inject.mjs):injectGrokHandoffContext | marker既存なら抑止。system_reminder行を最新user_query前へ挿入し履歴を書換 | stdout注入と異なる副作用。書換/書込失敗はcallerへ返る。consumerの可視性は保証しない |

## Stop記録の確定順と部分成功

```mermaid
flowchart TD
  Stop[process-turn / turn-processor.run] --> Parse[stdin EOF / host payload / 再帰guard]
  Parse --> Resolve[製品DB target / origin / project]
  Resolve --> Flush[対応hostだけ完了markerと最新又は前回groupを待つ]
  Flush -->|期限内ready / markerなし旧互換| State[初期state書込 / session更新]
  Flush -->|transcript absent / head lost| Skip[理由を記録してskip / exit0]
  Flush -->|不一致deadline等| Fail[例外へfailureContext付与 / callerへ]
  State --> L2[backfillBodies: 完了pairをDBへtransaction保存]
  L2 --> Empty{完了groupあり}
  Empty -->|なし| End[exit0]
  Empty -->|あり| Receipt[publishCapturedClaudeCompletionReceipts]
  Receipt --> Private[project別private receipt store / lock / atomic置換]
  Private --> L3[新規・現在・L2だけのturnのL3をDB transaction保存]
  L3 --> L1[20turn窓超なら最古の未要約pair→host自身のCLI→DB。失敗はraw L2]
  L1 --> Usage[任意usage snapshot / state更新]
  Usage --> End
  Receipt -->|失敗| Fail
  L1 -->|失敗| Fail
  L3 -->|失敗| Fail
  Private --> Observer[observer projection / 本文freshnessの照合: 投影詳細へ]
  Observer -.-> Consumer[consumer保存や画面反映: 別所有]
```

本文保存、完了receipt、L1、L3、最終stateは同時には確定しない。L1/L3で失敗してもL2と公開済みreceiptは取り消されない。receiptは完了pairのidentity/hashであり、全機能完了・consumer消費・本文freshness・画面反映を意味しない。共通Stopのreceipt laneにはGrok/Cursorも含まれる。Codexの完了chainはrolloutのtask_completeを根拠にし、下節の専用captureで記録する。Antigravityは共通Stopを通らず、専用のStop hookで保存する。投影は[投影詳細](current-projections.md)へ接続する。

| file/関数 | 所有/入力/副作用と返却 | 保持する条件 |
| --- | --- | --- |
| [turn-processor](../../src/turn-processor.mjs):run/processStop/waitForClaudeStopTranscriptFlush | marker付きStopで2秒/25ms待ち。前回groupは未捕捉の場合だけ。先頭欠落/未存在skipを分類、他の期限失敗はthrow | 本文保存→receipt→L3→L1の順 |
| 同:isLogicalTurnCaptured/countDistinctBodyTurns/pickOldestUnsummarizedTurn | 保存判定はreadStoredTurns（依頼の時刻、ADR 0089）、要約判定はorigin+turn。L2窓20、mergeを跨ぐoriginを保持 | 同じ本文/同turn番号の別originを同一扱いしない |
| [turn-backfill](../../src/turn-backfill.mjs):backfillBodies/captureInFlightTurn | 保存済みは依頼の時刻（無ければ回答の時刻、時刻の無いターンだけ位置）で見る。新しいpairは最後の断片番号、使用中なら1,000,000ずつ足す。判定と番号決定はBEGIN IMMEDIATE内（ADR 0089）。Grok書換は内容比較と世代番号。in-flightは途中本文/L3を別transactionで保存 | 捕捉済み断片は冪等。in-flight保存を完了receiptへ補完しない |
| [transcript-reader](../../src/transcript-reader.mjs):readTranscript/getLogicalTurnGroups/readLatestLogicalTurnCompletions | hostメタと注入を除外し、queued/forwarded入力を結合、最後の非junk assistantを代表にする | 完了群・最新/前回群・L3抽出は別返却 |
| [jsonl-lines](../../src/jsonl-lines.mjs):forEachJsonlLine | Claude transcriptの読み手（transcript-reader、hosts/claudeのrelocated、transcript-usage、doctor、prompt-submitの診断、spike writer）が使う行読み。256 KiBずつ読み、ファイル全体を1つの文字列にしない | V8の文字列上限を超える1行は飛ばし、I/Oエラーは呼び出し元へ伝える。readTranscript/readRawEntriesはapi-request-blobを捨て、usageの1Mヒントはblob行も見る。readRawEntriesはuuidを持つ行だけ画像本体・hostContent・backgroundTaskId以外のtoolUseResultを落とす（uuidの無い行は内容がsource_idになる） |
| 同:readRawEntries/sliceLogicalTurnEntrySpans/sliceInFlightTurnEntries/extractDetailBlocks | tool/thinking/image/attachment（GrokのtoolとreasoningはADR 0084の形）のkind/source_idを作る。idが無い記録は内容から冪等キーを作る。sidechainは除く | source_idとoriginを保持。thinkingはL3であり通常pushへ混ぜない |
| [detail-backfill](../../src/detail-backfill.mjs):buildTurnTuples/backfillDetails | 新規・現在のturnと、L3が1行も無いturnを1 transactionで入れる | 何度読み直しても増えない |
| [receipt](../../src/completed-turn-receipts.mjs):writeCompletedTurnReceipt(s)/readCompletedTurnReceiptSnapshot | project正規化SHA、origin+user/assistant hashで冪等。256件上限・history floor・連続sequence。origin別のpublished-through印（lock DBの`published`表）で、窓から出た既発行pairを再発行しない（ADR 0079）。読取は新規file作成なし | 全入力検証→1projectのlock→temp/ACL→rename。lock60秒、finallyでrollback/close/temp除去。置換後の検証失敗は結果不明の余地を残す |
| [L1 backend](../../src/haiku-summarizer.mjs):summarizeToL1/resolveL1Backend/resolveL1Ratio | hostごとのCLI・model・effort（[ADR 0084](../adr/0084-harness-parity-l1-l3.md)）、再帰guard | 失敗はraw L2。codexの明示要約と自動継続だけ失敗を明示 |
| [state](../../src/state-file.mjs):writeSessionState/readAllSessionStates/snapshotStateMtimes | monitor用私有state。読取で壊れたJSON/24h超を削除、15分でstale。snapshotはmtime取得 | 読取にcleanup副作用がある |

## 取消・停止・不明

同期DB/receipt関数にはAbortSignal等の公開取消引数が無い。stdin EOF待ちや外部process killによる中断、同期DB待ち、backend timeout、rename前後の結果不明は区別される。外部process中断時は、既commitを全て戻す保証も、catch/finallyへの到達も無い。後継processの停止/取消/配送unknownは[Claude/Codex自動継続とOS起動](current-continuation.md)に属する。

Windows ACLとOS別pathは[os/windows-acl](../../src/os/windows-acl.mjs)と[os/app-dirs](../../src/os/app-dirs.mjs)に集約する。ACLは15秒guard、private fileは別名でACL検証後にhardlink公開し、finallyでtempを除去する。[portable-spawn](../../src/os/portable-spawn-sync.mjs)はshell=false/Windows shim解決の正本で、補助programの起動は全てここを通る。programは[resolve-program](../../src/os/resolve-program.mjs)で絶対PATH entryまたはWindowsの既知の場所からだけ絶対pathに解き、作業folder・相対/空/`.`のPATH entryは見ない。見つからない名前は既存の「使えない」結果（ENOENTのerror）になり、名前だけの起動はしない（ADR 0081、起動元は`src/spawn-scan.test.mjs`が検査）。PowerShellへ渡す文字列は[powershell-quote](../../src/os/powershell-quote.mjs)で`'`と U+2018/2019/201A/201Bを二重にする。[windows-package-update](../../src/os/windows-package-update.mjs)のself-update lockは、所有pidが死んでいる・owner.json（pid・token・開始時刻）が無いまま1分を超えた・30分を超えたlockを奪い、`promoting`のまま残ったjournalを戻してから更新する。

[runtime-error-context](../../src/runtime-error-context.mjs)は固定enumと発生bindingだけを私有sidecarへ渡し、最新発生だけのmessageに投影する。raw payload/path/errorを公開診断に混ぜない。[送信trigger](../../src/runtime-error-report-trigger.mjs)は既定で通信無効・best-effortで、detached子processを起こすだけであり、受信完了を意味しない。store/report/ack/resolveは[製品寿命/運用入口](current-lifecycle.md)に属する。

## Codex専用capture/hook

Codex hookは記録とmonitor stateの更新だけを行う。自動refreshは行わない。

```mermaid
flowchart TD
  CLI[CLI codex-capture / codex-hook] --> Identity[引数・payload・envの順にthread identityを解決]
  Identity --> Find[thread-index: sessions再帰列挙 / metadata / project照合]
  Find --> Relocated[移動threadだけhandoff-stateの最新turn contextでcwd確認]
  Relocated -->|対象なし| Unavailable[unavailable / hookはskippedへ]
  Relocated -->|対象あり| Parse[rollout-memory: active turn / rollback / detail抽出]
  Parse --> Tx[BEGIN IMMEDIATE: session更新]
  Tx --> Summaries[本文が変わったturnの旧L1だけ削除]
  Summaries --> Bodies[L2を現在active turnへ全置換]
  Bodies --> Details[L3共通prefixを保持 / 相違点以降だけ置換]
  Details --> Commit[COMMIT / captured結果]
  Tx -->|例外| Rollback[ROLLBACK / callerへthrow]
  Commit --> Hook{hook event}
  Hook -->|prompt / tool| State[usage / monitor state: best-effort]
  Hook -->|Stop| StopState[usage / monitor state: best-effort]
  StopState --> L1[最古未要約を最大1turn / codex-primary backend]
  L1 --> Result[JSON又は無出力 / exit]
  State --> Result
  L1 -->|backend失敗| Error[private logを先に保存 / event・stage・session]
  CLI -->|引数・payload・処理例外| Error
  Error --> Observe[固定aggregate / L1は24h復帰しない場合だけ（Stopのraw L2も失敗に数える）]
  Observe --> FailExit[元の例外を返す / exit1]
  CLI -->|pre-compact| Auto[自動継続request: 詳細は自動継続図 / continue true又はfalse]
```

Codex captureは現在のrolloutを正本とし、L2を全置換、L3は共通prefixを保持する。一つのDB transaction内で古くなったL1だけを除き、capture後に要約が失敗しても取り込みは残る。`captured` は進行中turnも含み得る保存結果であり、完了turn receipt・後継の配送・画面反映を意味しない。

Codexの引数/payload/通常処理例外は、別processによる固定aggregate記録の前に、端末内hook-failures.logへ保存する。診断には固定event/stageと取得済みsession/transcript参照を添え、payload本文は加えない。ログ保存前の中断、別HOMEへの保存、書込自体の失敗は救済されない。公開snapshot/reportの指紋・件数・語彙は変えない。

| file/関数 | 責任/状態/返却 |
| --- | --- |
| [cli/codex-hook](../../src/cli/codex-hook.mjs):run/captureCodexHookSession/runCodexStopHook/runCodexUserPromptSubmitHook/runCodexPostToolUseHook/codexHookFailureCode | stdin EOFと引数を解析。sidecar guard、identity、capture、monitor、StopだけL1。結果の `autoRefresh` は常に無効を示す。読む呼び出し元はなく、AGENTS.md の戻り値規約と揃えて残している。規約を改めるときに一緒に削除する。pre-compactのcontinue=falseは停止返答でexit0、背景完了とは別 |
| [codex-capture](../../src/codex-capture.mjs):captureCodexRolloutToDb/buildBodyRowsFromActiveTurns/buildDetailRowsFromActiveTurns/syncDetailRows | thread/project対象（payloadのtranscript_pathはCODEX_HOME/sessions内の同thread rolloutだけを採用）、移動contextの確認、DB transaction、bodies/detailsは変わった所から後ろだけ書く、detail source_id冪等/時刻保持。parse結果をusageへ渡し、rolloutを1回だけ読む。有効な[cursor](../../src/codex-capture-cursor.mjs)（`codex_capture_cursor`表、静止点のbyte offset+anchor+DB件数、同じtransactionで更新、ADR 0080）があれば追記分だけ解析・比較し、無効・rollback・cursor無しは全体経路。identityの旧import面を再export |
| [rollout-memory](../../src/codex-rollout-memory.mjs):parseCodexRolloutFile/buildCodexRolloutTrimSource/inspectCodexPlannedRollbackRestoreSafety/compactCodexInternalContext | corrupt行を数えて継続、task/rollback/synthetic group、tool詳細、注入developer文脈の識別、内部goal定型文の圧縮。restore riskは診断として返し、実reloadの安全は保証しない。active turnとcompletedAt、includeInFlightTurnの差を維持 |
| [thread-index](../../src/codex-thread-index.mjs):listCodexThreadCandidates/findCodexThreadCandidate/readSessionIndex | rollout再帰探索、先頭metadata最大64KiB、mtime順・project同一又は子孫のthread。壊れたindex行は無視、file fdはfinally close。一覧後に消えたrollout/日付directory（ENOENT、unlessRemoved）は存在しないものとして飛ばし、他の読取errorは投げる（observer feedの読取も同じ） |
| [thread-identity](../../src/codex-thread-identity.mjs):resolveCodexThreadIdentity | 明示引数→THROUGHLINE_CODEX_THREAD_ID→CODEX_THREAD_ID。hookはpayload識別子をenvより優先する |
| [handoff-state](../../src/hosts/codex-handoff-state.mjs):readCodexHandoffState/normalizeThreadSettings/settingsMatch/resolvePreparedSettings/threadStartSettings/toAppServerSandbox | 改行で確定したrowだけ読む。未確定末尾は除外、途中不正JSONはthrow。元/後続turn、停止/完了/進捗/入力種別、pending tool/native job、継承記憶と設定を観測。通常rolloutのparserとは行の扱いが異なる。unknown/再送判断は自動継続詳細に属する |
| [codex-summarize](../../src/cli/codex-summarize.mjs):summarizeCodexSession/run | 20turn窓、origin+turnで最古L2をCodex backendへ渡しL1挿入。単独CLIのmaxとhookのmax1を区別 |
| [codex-usage](../../src/codex-usage.mjs):readLatestCodexUsage/estimateCodexUsageFromRollout/buildCodexMonitorUsage | host token_countとlive outputを利用。無ければactive rollout文字数から見積り。usageは推定区別付きmonitor state。DB保存完了とhostのcontext圧縮は別 |

CodexのL1 backend一回の失敗はhook logへ残し、復帰しない状態が24時間に達した場合の固定aggregateと分ける。復帰時は、codex-cli sourceの要約が実際に返ったことを確認して記録を解決する。非zero/JSONエラー本文と公開固定診断の境界を保つ。

## host adapterと記録側helper

| 実file/関数・値 | 状態/入力→処理→返却 | 保持・失敗/cleanup |
| --- | --- | --- |
| [hosts/identity](../../src/hosts/identity.mjs):hostOfSessionId/isCodexSessionId/isGrokSessionId/isCursorSessionId/isAntigravitySessionId/buildCodexThroughlineSessionId/codexSessionIdToThreadId/grokBareSessionId/cursorBareSessionId、host/prefix/KNOWN_STATE_HOSTS | prefixだけで5hostを区別（prefix無しはClaude）。adapter選択、capture/observer/記録/投影/monitor/CLIから利用。state上の既知hostはClaude/Codexだけ | Cursorのbc-除去、Grok/Cursorの互換state扱いを保つ。純粋関数、保存/取消/後始末無し |
| [hosts/claude](../../src/hosts/claude.mjs):deriveClaudeTranscriptPath/compactClaudeTaskNotification/compactClaudePeerMessage/readClaudeRelocatedCwd/claudeHostAdapter | 記録/初回注入、transcript/backfill/Claude autoから利用。projectはrelocated行→CLAUDE_PROJECT_DIR→cwd、stdoutへ文脈を返す | JSONの実relocated行を後ろから探す。tool本文の同文字列は移動と解釈せず、読取失敗はnull。通知の出力path/定型末尾だけを落とす。stdout書込はモデル利用/画面反映ではない |
| [hosts/codex](../../src/hosts/codex.mjs):codexHostAdapter | host registryの識別と、Claude互換入口へ流入した時の動作。専用captureは別のcodex-hook | completion project=cwd、flush待ち=true、追記前提、通常SessionStart消費=false、baton後起動無し |
| [hosts/cursor](../../src/hosts/cursor.mjs):isCursorEnvelope/encodeCursorProjectDir/deriveCursorTranscriptPath/normalizeCursorHookPayload/cursorHostAdapter | 既知event又はversionで判定、conversation_id優先、cwd又はworkspace_roots[0]、明示path又はslugからtranscriptを導出。SessionStartで消費しadditional_context JSON返却 | beforeSubmitPromptへ注入を移さない。flush待ち無し。baton後の自動起動は無し。正規化はfile保存せず、出力後の外部取消を巻き戻さない |
| [hosts/grok](../../src/hosts/grok.mjs):isGrokEnvelope/deriveGrokChatHistoryPath/normalizeGrokHookPayload/grokHostAdapter | camel/snake/envをClaude互換形へ。updatesではなくchat_historyを選び、commandは最新user本文でも確認。adapter注入はhistory更新、baton成功後tlだけgrok-continueへ | rewritesTranscript=true/flush待ち無し。history書換のdeliveredはliveモデルの採用を意味しない。後継起動の成否は別CLI |
| [hosts/antigravity](../../src/hosts/antigravity.mjs):captureAntigravityStop/startAntigravityConversation/runAntigravityHook/antigravityHostAdapter。L1の1歩は共有の [l1-step](../../src/l1-step.mjs) | `antigravity-hook stop` がstdinのnative payloadを読み、conversationとworkspaceの対応を検証して、Antigravityが所有するJSONL（`transcriptPath`）の最新のpromptと最終回答を `antigravity:<conversationId>` のL2 pairとして保存する。成功時は `{}` を返しexit0 | 失敗は固定コード `E_ANTIGRAVITY_*`（不明は `E_ANTIGRAVITY_CAPTURE`）をstderrへ書きexit1。会話本文は診断に含めない。取消/失敗turnはpairを足さず、既存記憶を壊さない。同じpromptへの再Stopは冪等。adapterはSessionStart消費・注入・baton後起動・flush待ち・transcript書換を持たず、引継ぎは読取専用の `handoff-context` で行う。詳細は[Antigravity capture](antigravity-capture.md) |
| [cli/codex-capture](../../src/cli/codex-capture.mjs):run、内部parseArgs/renderReport | bin→引数/identity→getDb→captureCodexRolloutToDb→JSON又はtext。成功status capturedだけexit0 | 引数/identity/本体例外はstderr+exit1、DB初期化作用がある。公開取消API無し。保存完了はtask完了ではない |
| [turn-start](../../src/turn-start.mjs):classifyTurnStart/publicTurnStart、TURN_START_* | transcript-readerとobserverがuser行のhost印からprompt/self/unknownを投影。Claude scheduled印もself。Claudeの機械インターフェース（`claude -p`）で標準入力から来た依頼は `origin` を持たず `turnOrigin: "sdk"` で来るのでprompt（[ADR0075](../adr/0075-claude-machine-mode-rows.md)）。Codexの判定は別sourceにある | 旧NULL/未知はunknown、Cursor固定文だけ例外。本文の言い回しからselfを推測しない。pure分類でstateを進めない |
| [constants](../../src/constants.mjs):DETAIL_KIND/DETAIL_KIND_VALUES | transcript-reader/sc-detailがL3保存値/既知kind判定に使用。tool_input/output/system/image/thinking | 値の変更は保存済みDB/reader/testへ届くため、別定義へ分けない |
| [decision-log](../../src/decision-log.mjs):logDecision | SessionStart/prompt-submit/Claude pre hooks→製品private判定logへJSONL追記。phaseで入口を分ける | log失敗はstderrへ出し、元操作へthrowしない。同期APIにcancel無し。生の例外を固定runtime公開schemaへ混ぜない |

`completed-turn-receipts-test-fixture`と`windows-acl-test-helper`は試験専用fixtureであり、製品公開APIではない。

## 記録helperの補助関数

| 実file/関数 | 入出力/所有 | 保持/失敗 |
| --- | --- | --- |
| [transcript-reader](../../src/transcript-reader.mjs):isCompactSummaryEntry/isClaudeHostWrittenMetaEntry/isClaudeScheduledTaskPromptEntry/isGrokHostWrittenUserEntry/isJunkAssistantText | hostメタ/圧縮要約/定型エラーの分類。ターン途中の入力（claudeMidTurnInputText）は、TUIでは `queued_command` の `origin.kind` がhuman/peerの時、機械インターフェースの行（`entrypoint: sdk-*`）では `origin` の無い `commandMode: prompt` の時に依頼へ足す（[ADR0075](../adr/0075-claude-machine-mode-rows.md)） | scheduled入力を一般メタとして捨てず、圧縮要約を人の依頼へ変換しない。pure判定 |
| 同:readLatestUserGroup/getLastTurn/getLastAssistantTurn/getLastTurnPair | transcriptから最新user群/最終発言/直前pairを選ぶ | 完了判定とは別。本文不在はnull/null pair。receipt生成へ転用しない |
| 同:normalizeTerminalText/normalizeToolResultContent | 端末制御列/CRとtext-image配列の表示用正規化 | CR末尾断片、画像placeholder、非textの空文字を保持。元fileは変更しない |
| [hosts/index](../../src/hosts/index.mjs):normalizeHookPayload | envのGrok印優先、次にGrok/Cursor envelopeをadapterへ、他は元payload | 正規化だけ。DBや注入先を所有せず、無効JSON拒否はparseHookPayloadにある |
| [thread-index](../../src/codex-thread-index.mjs):defaultCodexHome | CODEX_HOME又はhome/.codex | path決定だけで実storeは開かない |
| [receipt](../../src/completed-turn-receipts.mjs):defaultCompletedTurnReceiptStorePath/writeCompletedTurnReceipts | 複数完了pair→同projectの私有storeへ一度のlock/置換 | 全入力を先に検証、空arrayは無作用、cross-projectを拒否、同pair冪等、sequence/256上限。単件writeも同じ所有者を使う |
| [backfill](../../src/turn-backfill.mjs):logBackfill | home/.throughline/logsへ追記 | 書込失敗はstderr、backfill結果は取り消さない。完了receipt/公開診断とは別 |
| [state-file](../../src/state-file.mjs):getStateDir | state保存先のpathを返す | path返却でありfile作成ではない |

## 関連ADR

- [ADR0014](../adr/0014-two-phase-handoff-ghost-baton.md): 二相所有、bornAt基準baton TTL、future baton保持。
- [ADR0065](../adr/0065-claude-scheduled-task-turn-and-stored-receipt-number.md): scheduled self分類と、保存済み群の実番号での受領。後から断片が増えて群の代表番号が動いても、既保存本文を無断置換せず、受領は実在する保存番号へ結ぶ。
- [ADR0056](../adr/0056-grok-rewritten-chat-history-keeps-captured-turns-apart.md): Grok世代と位置+本文照合。Claude/Cursorの位置だけの判定とは別契約。
- [ADR0075](../adr/0075-claude-machine-mode-rows.md): Claude機械インターフェースの行の扱い。
