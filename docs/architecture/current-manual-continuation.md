# 手動継続・trim・app-server診断の現行source対応

手動の新スレッド引継ぎ、同一threadのtrim、Codex app-server通信と診断CLIの、実file/関数・状態所有・失敗時の挙動を示す。全体は[アーキテクチャ索引](README.md)、導入・doctorは[製品寿命/運用入口](current-lifecycle.md)、自動継続は[自動継続](current-continuation.md)を参照する。

## 対応host

Throughlineは5つのhostを捕捉する。Claude Code・Codex・Grok・Cursor・Antigravity CLIで、各hostの実装は`src/hosts/`にある。導入は[src/cli/install.mjs](../../src/cli/install.mjs)が行い、Antigravity CLIのhookは`antigravity-hook session-start`と`stop`として`~/.gemini/config/hooks.json`へ登録する（[Antigravity捕捉](antigravity-capture.md)）。

| host | 実装 | 本ファイルの手動継続・trimとの関係 |
| --- | --- | --- |
| Claude Code | [hosts/claude](../../src/hosts/claude.mjs) | trimは`manual-only`。Claude Codeの`/rewind conversation`を利用者が手で行い、自動rollback/injectはしない |
| Codex | [hosts/codex](../../src/hosts/codex.mjs) | 手動新thread引継ぎ・明示trim・app-server診断の対象。Codex hookは捕捉とmonitor状態の更新だけを行い、自動refreshは行わない |
| Grok | [hosts/grok](../../src/hosts/grok.mjs) | 本ファイルの経路の対象外 |
| Cursor | [hosts/cursor](../../src/hosts/cursor.mjs) | 本ファイルの経路の対象外 |
| Antigravity CLI | [hosts/antigravity](../../src/hosts/antigravity.mjs) | 本ファイルの経路の対象外 |

`describeTrimHost`はClaude Codeを`manual-only`、Codexを明示executeで自動rollback/injectが可能、それ以外のhostを自動化不可として返す。

## 手動の新スレッド引継ぎ

```mermaid
flowchart TD
  CLI[codex-handoff-start: argv / 任意memo stdin EOF] --> DB[getDb / 明示session又は同project最新Codex]
  DB --> Record[buildHandoffRecord / renderCodexNewThreadHandoff]
  Record --> Smoke[buildCodexHandoffSmoke: 構造と文字数]
  Smoke -->|not-ready| Reject[not-readyと案内 / exit1 / native作用なし]
  Smoke -->|ready / executeなし| Plan[案内と任意prompt / exit0]
  Smoke -->|ready / executeあり| Runtime[resolveCodexRuntime: 明示実体又は表示host]
  Runtime --> Start[app-server initialize / thread.start]
  Start --> ID[返却thread IDの形を検証]
  ID --> Inject[新threadへdeveloper itemを注入]
  Inject --> Close[finally: 接続子processを閉じる]
  Close --> Open[Desktop又はVSCode URL / macOS Terminal / none / manual]
  Open --> Result[started又はstarted-unverified / JSON又はtext]
  Start -->|応答失敗 / 不明| Unknown[throw / 既作成threadの自動削除・再作成なし]
  Inject -->|応答失敗 / 不明| Unknown
  Unknown --> FailClose[finally close / callerへ例外を返す]
  Result -.-> Human[利用者がモデル開始 / 業務完了 / 表示確認]
```

図の`thread.start`は実protocolの`thread/start`を表す。手動CLIは`delivery=developer-item`で呼び、`turn/start`を送らない。`started`でも`turnStatus=not-started`であり、モデルによる引継ぎ記憶の利用・業務完了を証明しない。`none`は表示を要求しない成功、非macOSのCLIは手動案内、URL handlerの終了0も画面反映の証明とは別である。

| 実file/関数 | 入力・所有・返却と副作用 | 契約・限界 |
| --- | --- | --- |
| [cli/codex-handoff-start](../../src/cli/codex-handoff-start.mjs):parseArgs/findLatestCodexSessionId/buildGuidance/run | getDb経由で製品DBの初期化/移行作用あり。明示session又は同projectのCodexだけ選択し、memoと既rendererを検査。execute時だけnative作用へ進む | 既定・引数制限・exit・JSON・案内を保つ。read-onlyな公開handoff-contextとは接続が異なる |
| 同:resolveOpenHost/isCodexDesktopEnvironment/openStartedCodexThread | autoはDesktop識別をVSCode信号より優先。OS共通URL/Terminal helperへ委譲、requested/resolvedを両方返す | Hostは外部所有。表示失敗で既作成threadや注入を取り消さない。元threadは変更しないが新threadを作る |
| [codex-handoff-smoke](../../src/codex-handoff-smoke.mjs):buildCodexHandoffSmoke/findDetailSuffixes | 純粋な構造検査。既定12000字、header/source/reading contract/開始案内/L2等。記憶やconsumer状態は保存しない | 詳細suffixの出現数は全L3の網羅を意味しない。モデル可視性の検査ではない。短縮手動rendererの制限は自動継続の全文記憶に適用しない |
| [cli/codex-handoff-smoke](../../src/cli/codex-handoff-smoke.mjs):parseArgs/findLatestCodexSessionId/run | DB→record→構造検査をtext/JSONで返し、readyだけexit0 | getDb初期化作用はあるが、prompt検査自体はread-only |
| [codex-handoff-model-smoke](../../src/codex-handoff-model-smoke.mjs):buildCodexHandoffModelSmokePrompt/runCodexHandoffModelSmoke | promptへmarker指示を付け、明示callerからephemeral/read-onlyのCodex execを同期起動。timeout/spawn/nonzeroとstdout marker有無を返す | opt-in gateはhelperでなくCLIが持つ |
| [cli/codex-handoff-model-smoke](../../src/cli/codex-handoff-model-smoke.mjs):parseArgs/run | 非dry-runは実験envの確認をDBより前に行う。構造ready後だけモデルを起動。dry-runは結合prompt/command/proofScopeだけ返す | dry-runでもgetDbが先にある。新thread引継ぎの受付とは別の検証経路 |

手動native経路の進行は呼出processのlocal変数と外部Codexのthread状態にあり、[自動継続](current-continuation.md)のmutation-stage/CAS/再開台帳は使わない。作成後の通信失敗や出力消失を「未作成」「再実行可」とは扱わない。

## 同一threadのtrim

```mermaid
flowchart TD
  Input[trim: argv / host identity / memo stdin EOF] --> Source[getDbと任意Codex rolloutの現在turn集合]
  Source --> Plan[buildTrimPlan: rollback数 / DB記憶 / restore診断]
  Plan -->|dry-run| Preview[planと表示用だけ短縮したpreview]
  Plan --> Action{明示preflight又はexecute}
  Action --> Guard[Codex / thread ID / plan / rollback数を確認]
  Guard -->|executeだけ| Memory[throughline-dbの注入可能記憶を確認]
  Guard -->|preflight| Read[app-server read / resume]
  Memory --> Read
  Read --> Count[turn数の診断 / readとresume一致時だけ差分補正]
  Count -->|preflight| NoMutation[rollback request preview / rollbackとinjectは送らない]
  Count -->|execute| Rollback[thread.rollback]
  Rollback --> Inject[thread.inject_items: developer memory]
  Inject --> Poll[有限thread.read: 注入後turn数の可視性]
  Poll --> Durable[有限rollout再読: 新rollbackと注入記録]
  Durable --> Classify[durable-verified / sent-live-only / unverified]
  Rollback -->|後続失敗 / 応答不明| Partial[既作用は戻さずthrow / 自動再送なし]
  Inject -->|後続失敗 / 応答不明| Partial
  Classify -.-> Model[モデル可視性 / 再接続 / UIは別確認]
```

`thread.rollback`/`thread.inject_items`は実protocolのslash名を短縮表記した。preflightでも`thread/resume`と接続process起動は行うため、無作用ではない。trimは`turn/start`を送らず、Throughline記憶を削除する処理でもない。DB記憶と外部rolloutは所有が異なり、rollout previewがあってもDB記憶無しのexecuteは注入前に拒否する。

| 実file/関数 | 責任・状態所有・返却 | 失敗/取消/保持 |
| --- | --- | --- |
| [trim-model](../../src/trim-model.mjs):buildTrimPlan/resolveDefaultSessionId/countDistinctCapturedTurns/collectMemoryPreview | 製品DB又は明示rolloutのturn数から計画。Codex既定sessionはそのthreadに固定し、同projectの最新Claudeへfallbackしない。元記憶はDB優先 | 同期計画に公開取消なし。query失敗はnull/0を返す。Claude rewindはmanual-only、unknown hostは自動化不可 |
| 同:estimateContextReduction/buildPlannedRollbackRestoreSafety/renderTrimDryRunReport | chars/4の推定削減とcompacted保持の診断。text previewだけ切詰め、JSONのmemoryPreview全文は保持 | restore riskは診断でありexecute gateではない。推定は実tokenizer計測ではない |
| [cli/trim](../../src/cli/trim.mjs):run/validateCodexAction/hasInjectableMemory/runPreflight/runExecute | parse→identity→DB/rollout計画→明示mode。executeだけDB記憶条件を追加。引数エラー/拒否/失敗は既定のexitで返す | dry-run指定時は他modeを拒否。thread identityとmemory sessionの別指定を許す |
| 同:classifyCodexExecutionResult/waitForDurableRolloutEvidence | 30回/100ms間隔の上限でrolloutを再読。turn-count matchに加え新rollbackと注入記録の増加を確認してdurable-verified | 無pathはlive-only、読取失敗又は記録を確認できない場合はunverified。外部作用済みで失敗しても元へ戻らない |

Codex hookは捕捉とmonitor状態の更新だけを行い、trimや新threadの自動実行は行わない。trimは利用者が明示したCLI実行でだけ動く。

## app-server通信と診断の証明範囲

```mermaid
flowchart TD
  Caller[手動引継ぎ / trim / 明示診断CLI] --> Build[公開request builder: 引数検証]
  Build --> Client[startAppServerClient / portable spawn / stdio]
  Client --> Pending[request IDごとのPromiseとdeadline]
  Pending --> Wire[JSON一行をstdinへwrite]
  Wire --> Parse[stdoutをLFで分解 / parseAppServerLine]
  Parse -->|同じIDのresponse又はerror| Settle[成功resolve又はreject]
  Parse -->|notification| Events[履歴とpredicate waiterへ]
  Parse -->|不正line| Ignore[無視 / deadlineへ]
  Client --> Exit[spawn error / process exit / overall期限のSIGTERM]
  Exit --> Reject[残pendingへreject]
  Settle --> Return[呼出元の結果分類]
  Events --> Return
  Return --> Finally[finally close: SIGTERM / stdin destroy / exit又は1秒待ち]
  Finally -.-> Remote[外部thread状態や実UIの後始末は保証しない]
```

| 実file/関数 | 責任 | 契約・限界 |
| --- | --- | --- |
| [codex-app-server](../../src/codex-app-server.mjs):encodeAppServerMessage/parseAppServerLine/buildInitializeRequest/buildThreadStartRequest/buildThreadReadRequest/buildThreadResumeRequest/buildThreadTurnsListRequest/buildThreadRollbackRequest/buildThreadInjectItemsRequest/buildTurnStartRequest | protocolの形と最低限の引数を検証するexport。実験API初期化、thread/turnとdeveloper/user itemを区別 | parseできるserver requestはtransportで応答処理へ接続されない。通知保存や未改行stdoutのhard上限はない |
| 同:buildInitializedNotification/buildTextInputItem/buildDeveloperMessageItem | 既protocolの通知とtext/developer itemを作る | textは非空を検証。builder自体は子process/remote作用を持たない |
| 同:startAppServerClient/initializeThroughlineAppServerClient/collectAgentText | requestとnotificationの相関、要求/全体期限、stderr返却時4000字へ短縮。finallyは子接続processの終了を要求 | AbortSignal/公開cancel APIなし。closeは1秒後に返り得て、SIGKILLや外部turn取消ではない |
| 同:summarizeAppServerStderr | 同turnのunknown-item警告を集約し既定の文字上限へ短縮 | 表示用返却の制限であり、受信中bufferのhard上限ではない |
| 同:compareTurnCounts/resolveRollbackTurnsForAppServer | match/mismatch/unchecked/unknownとrollback数を返す | expected値を検証し、read/resume一致時だけ差分調整してread数を上限にする。count mismatchは診断でありgateではない |
| 同:runCodexNewThreadHandoff/runCodexDeveloperMemoryInject/runCodexTrimPreflight/runCodexTrimExecution | 上2図のnative作用とfinally closeを所有。各順序の中間確定は外部Codex所有 | 自動継続の永続unknown台帳と同じ契約ではない。通信例外から外部の未作用は断定できない |
| 同:runCodexThreadRestoreSmoke/readCodexThreadWithFreshAppServer/listAllCodexThreadTurns/compareRestoreTurnCounts | fresh processを複数cycle起動しread/resume/turns-listを有限pageで検査。page上限時はcomplete=false | process再起動の範囲の証明だけでrestartSafe=false。一覧打切りは完全読取ではない |
| 同:inspectAppServerRestoreTextMatches/findNeedleLocationsInValue/classifyResponseTextLocation/summarizeAppServerRestoreTextMatches | retained textの位置をdirect本文/replacement_historyと引用tool出力に分ける | 一致探索と位置最大20件は診断であり、モデルの非可視性の証明ではない |
| 同:runCodexModelVisibilitySmoke/runCodexRollbackModelVisiblePrepare/runCodexRollbackModelVisibleVerify | opt-in CLIから注入/モデルターン又はcontrolled rollbackを行いmarkerを観測 | gateはhelperでなくCLIが持つ |
| [cli/codex-restore-smoke](../../src/cli/codex-restore-smoke.mjs):run/buildRestoreTextNeedles | env/ID/rollout/restore riskのguard後だけfresh process検査。明示inspect-riskyでもexit1 | count安定、quoted retained text、blocking riskを区別する |
| [cli/codex-visibility-smoke](../../src/cli/codex-visibility-smoke.mjs):parseArgs/run | env後にDB記憶を作りnative inject/turnを起動、markerのagent deltaを返す | 同project最新検索はSQL lower比較で、他のsameProjectPath検索とは異なる |
| [vscode restore](../../src/codex-vscode-restore-smoke.mjs):inspectCodexVsCodeRestoreSmokeRollout/inspectRolloutRows/makeCodexVsCodeRestoreSmokeMarker/buildCodexVsCodeRestoreSmokeMemory/buildCodexVsCodeRestoreSmokePrompt と [CLI](../../src/cli/codex-vscode-restore-smoke.mjs):prepareSmoke/verifySmoke | prepareはenv必須の注入で、marker非空を検証しmarker無しの質問を作る。verifyはproject束縛rolloutを読み、marker-free prompt/marker-only answer/利用者本文leak無しと再起動申告を照合 | restartは利用者申告で製品は操作しない。marker言及だけでは合格にしない。注入記憶保持とrollback非復活は別の証明 |
| [vscode rollback](../../src/codex-vscode-rollback-smoke.mjs):inspectCodexVsCodeRollbackSmoke と [CLI](../../src/cli/codex-vscode-rollback-smoke.mjs):run | rollback event/除外user本文/後続user/restore ok/再起動申告を読むだけ | 実reloadやUIは操作しない。risk/pending/未申告は成功にしない |
| [cli/codex-rollback-model-visible-smoke](../../src/cli/codex-rollback-model-visible-smoke.mjs):runPrepare/runVerify/readMarkerFile/writeMarkerFile/maybeRedactMarker | env/identity後、mode別の実モデル/rollback。明示marker fileは作用前に0600で保存し、tool結果からmarkerを伏せる | marker/prefixとnot-visibleを区別し採取汚染を防ぐ。fileは診断原本として残り自動削除しない |
| [host primitive audit](../../src/codex-host-primitive-audit.mjs):runCodexHostPrimitiveAudit/classifyCodexHostPrimitiveSchema/extractJsonRpcMethods/buildHostAgnosticRepairContract と [CLI](../../src/cli/codex-host-primitive-audit.mjs):run | 既schema dirを読む又はCodexからschema生成→methodを分類。生成tempは既定finally削除、keep指定時保持 | schema-onlyで、methodがあってもrestartSafePrimitive=false。schema生成はCLIを起動する。同期spawnの取消/期限の保証はない |
| [restore source audit](../../src/codex-restore-source-audit.mjs):runCodexRestoreSourceAudit/inspectSessionIndex/inspectCodexStateDatabase/inspectStorageRoots/inspectSqliteStorageFile/inspectVsCodeExtensionRoots/inspectVsCodeSettingsRoots/inspectVsCodeLogRoots/summarizeAudit/defaultVsCodeStorageRoots/defaultVsCodeExtensionRoots/defaultVsCodeSettingsRoots/defaultVsCodeLogRoots と [CLI](../../src/cli/codex-restore-source-audit.mjs):run | 明示診断入口。Codex/VSCode所有のrollout/index/DB/storage/settings/logをread-onlyで棚卸しし、件数/byte/一致数を制限してtruncatedを返す。DBはfinally close。default*Rootsはenv override又はhome/portableのpath配列を返すだけ | private storeの監査readerであり、通常consumer用の公開変更世代APIではない。観測からHost実装やrestart-safeは断定しない。Hostの修理はしない |
| [trim-model](../../src/trim-model.mjs):findLatestSessionIdForProject/describeTrimHost | dry-run/doctor→同project最新sessionとhost能力/手順 | project比較はsameProjectPath、query失敗はnull。Claude manual-only/Codex明示execute/unknown unresolvedを分ける |
