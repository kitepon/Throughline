# 文脈復元・observer・外部文脈の現行source対応

Remote Claude handoff reads the per-Bot intake DB through the existing recent
renderer. See [remote intake](remote-ingest.md) for the public command, completed
source contract, independent state ownership and ACK transaction.

Automatic latest/recent selection and remote handoff read main sessions only;
fork sessions are explicit-read only. See [fork session isolation](fork-session-isolation.md).
Seat clone sessions are excluded from automatic selectors and plain `detail`; they are read with `detail --clone <id>`, and auditor/caveat context also accept the clone's own workspace. See [clone session isolation](clone-session-isolation.md).

対応ホストはClaude Code、Codex、Grok、Cursor、Antigravity CLIの5つで、公開CLIは`bin/throughline.mjs`が振り分ける（Antigravity CLIは`antigravity-hook stop`、設定は`~/.gemini/config/hooks.json`。[Antigravity取り込み](antigravity-capture.md)）。[全体索引](README.md)から本詳細を経て実file/関数へ辿れる。

## 記憶の読取と表現の境界

```mermaid
flowchart TD
  Caller[hook初回引継ぎ / 公開CLI caller] --> Entry{公開入口と目的}
  Entry -->|handoff-context| RO[既存DBだけread-only open / finally close]
  Entry -->|handoff-preview / codex-resume| RW[getDb / schema初期化・移行の作用あり]
  Entry -->|detail| DetailDB[getDb / 日時とprojectでmerge chain照合]
  Entry -->|recall| Pull[明示sessionとbefore境界 / read-only DB]
  RO --> Select[明示session / 同project最新の本文あり / recent集合]
  Select --> Record[buildHandoffRecord: L1/L2/Thinking/L3参照の中間表現]
  RW --> Record
  Record --> Budget[buildBudgetedResumeContext: 9500字 / 現在地 / 案内 / L2]
  Record --> Manual[Codex text / fresh-thread text / developer item / JSON block]
  Budget --> Auto[auto継続では途中依頼・止めた道具を現在地へ]
  Budget --> Recent[recentは現在会話を保ち / 余りだけ過去会話]
  Auto --> Out[文脈text又はversioned JSON / callerへ]
  Recent --> Out
  Manual --> Out
  Budget --> Hints[取得案内へsession / before / last / skipを固定]
  Hints --> Pull
  Pull --> Recall[recall: 固定境界からL2全文又はL1索引を返却]
  Recall -.->|必要時に別CLIを呼ぶ案内| DetailDB
  DetailDB --> Detail[detail: 日時・projectからL2/L3を取得]
  Recall --> Out
  Detail --> Out
  Out -.-> Consumer[callerの注入 / モデルの読取 / 業務完了は別所有]
```

図の`getDb`はprojection自体の書込ではなくCLIの接続初期化の作用。公開`handoff-context`と`recall`はread-onlyを使うが、`handoff-preview`/`codex-resume`/`detail`まで同じread-only接続と補完しない。`detail`はhandoff recordを生成せず、`recall`も内部で`detail`を実行しない。破線は返却文にある別CLIへの取得案内である。hook側のmerge/pending/acceptedは[記録図](current-entrypoints.md)と[自動継続図](current-continuation.md)に正本を置く。

| source / 関数 | 入力・返却と状態所有 | 保持契約 |
| --- | --- | --- |
| [handoff-record](../../src/handoff-record.mjs):buildHandoffRecord/formatTime/loadBodies/loadL1Summaries/loadLatestThinking/loadL3References | DBを読み、中間record v1を返す。直近20turnはorigin+turnで選び、古いL1と最新Thinking、L3取得参照を分離。record自体は保存しない | query失敗はnull/空arrayを返す互換動作を保持する |
| [resume-context](../../src/resume-context.mjs):buildResumeContext/buildBudgetedResumeContext/buildResumeSections/renderBudgetedSections/groupL2Turns/buildGuidanceLines | 無制限rendererと予算付きrendererは別export。予算付きは9500字、現在地/案内を予約しL2を新しい順にturn原子で選んで古い順に表示。最新だけ明示切詰め可。現在地(/clear)の最新user/assistant本文はL2に全文で出る行なら「最後の[role]行」への参照に置換し、出ない行(予算で切詰め/窓外)は600字本文を残す(ADR0078、解放分はL2へ回し、成立しない参照は本文に戻して再計算) | L1/Thinkingを通常pushへ注入しない。現在地とL2で同じ本文を二度出さず、本文は失わない。旧memo引数は互換のため受け付けるが作用しない。pull境界はISO ms strict less-thanとして固定し、recall側で窓を再計算しない |
| 同:buildRecentSessionsContext/loadSessionTurnSpans/renderPastBlock/renderPastIndexLine | 現在会話の本文は不変、残予算だけ同project過去会話へ。origin+turnを重複排除、途中で入らないturnより古い本文へ飛ばない | 複数sessionをDBで合流しない。過去会話の依頼を現在の依頼として再開しない説明を保持。索引/recall件数の上限を維持 |
| 同:buildAutoContinuationContext/renderInFlightSteps/truncateInFlight | 途中依頼・実行済み/未実行道具・最終発言・backgroundを現在地へ。捕捉済み途中turnはL2一覧から外す | 途中turnを古い記憶へ二重計上しない。文脈生成はaccepted後に行うため、その失敗で受領済みは取り消されない |
| [cli/handoff-context](../../src/cli/handoff-context.mjs):parseArgs/readHandoffContext/readLatestProjectHandoffContext/readRecentProjectHandoffContext/readSessionProjectPath/renderHandoffSupplement/run | session/project/recentを選択、projectに束縛したsupplementを予算に含める。read-only、DB不存在は新規作成しない、finally close。v1 ready/empty JSON | project emptyはexit0、session unavailableはexit1、構文はexit2。supplement/disclosure/recentの組合せ拒否を保持。本文の所有/消費位置は変更しない |
| [latest-session](../../src/cli/latest-session.mjs):findLatestSession/parseArgs/run | 同projectの更新時刻最新IDをread-onlyで返す | 本文を持つ会話を選ぶhandoff-contextとは異なる意味。該当なしはempty、読取失敗exit1を混同しない |
| [handoff-preview](../../src/cli/handoff-preview.mjs):run / [codex-resume](../../src/cli/codex-resume.mjs):run | getDb→record→既存Codex renderer。Codexはmemo stdin/3formatと制限引数を持つ | JSON/textを生成しただけで配送しない。format/旧引数/export/default session選択は各CLIで独立。manual起動/trimの下流は[手動詳細](current-manual-continuation.md) |
| [recall](../../src/cli/recall.mjs):parseRecallArgs/runRecall/renderRecallL1/renderRecallL2/run | 明示session/before、L2 last、L1 skip/lastでread-only取得。L1未要約を明記、L3は参照suffix。行頭と範囲はYYYY-MM-DDTHH:MM:SS(detailにそのまま渡せる、ADR0078) | DB未存在/引数/接続/queryは明示失敗、finally close。注入時の境界を固定するため、追記後も同じ範囲を読む |
| [sc-detail](../../src/sc-detail.mjs):parseDetailArg/detailRangeOn/run | 明示日時又は最近該当日の同project本文→対応turnのL3をbatch読取。getDb経由、範囲とkind別text表示 | 同時刻の複数turnを保持。Thinkingはdetailでは表示されない（既知kindのためlegacy表示にも振り分けられない。ADR 0084でも現行契約のまま） |

同期rendererとread-only queryに公開AbortSignalは無い。文脈生成失敗はcallerへ戻り、出力後の取消・reader消失で新しい消費位置を製品が保存する経路も無い。DB handleはread-onlyラッパのfinallyでcloseするが、強制終了時のcleanup実行は保証しない。`handoff-record`の空/部分fallbackと外側の明示失敗は別の挙動である。

中間recordから返却表現までの共通責任。

| 実file/関数 | caller/データと返却 | 保持/作用 |
| --- | --- | --- |
| [l3-summary](../../src/l3-summary.mjs):shortenMcpToolName/localizeL3Part/groupL3ByTurn/buildPartsSummary | resume-context/codex-handoff/recall→origin+turn毎の表示suffix。tool_inputだけ件数化、system/tool_outputはsuffixに載せず、Thinking/画像を区別 | 参照labelの省略はDB本文の削除ではない。Map順序を保持し、L1だけincludeBody可。pure表示、state/取消/cleanup無し |
| [body-digest](../../src/body-digest.mjs):normalizeAuditorBody/hashAuditorBody | completed-turn-receipts/observer/auditor/caveat→NFC・改行統一・trimした本文のSHA256。完了証拠と本文投影を照合する共通責任 | hash一致をDB保存/業務完了の証明に単独使用しない。保存本文そのものをこの関数で書き換えない。正規化を変えると既receipt/cursorとの照合へ届く |

[ADR0016](../adr/0016-push-pull-recall-injection.md)は現在地/取得案内とturn原子L2をpushする方針を定める（ADR0014のL1先詰めを置換）。Thinkingはdetailで表示されず、手動Codex rendererには取得済み最新Thinkingが入り得る点が通常Claude push/自動Codex継続と異なる。依存/版変更時の空reportの同期は[運用詳細](current-lifecycle.md)にある。

## Observer

```mermaid
flowchart LR
  N[N102 SelfTurns・保存済み消費cursor] --> R[CLI observer-read run/parseArgs]
  W[CLI observer-wait run/取消controller] --> Wait[waitForObserverTurnChange]
  Wait --> Resolve[resolveObserverTurnFeed]
  R --> Page[readObserverTurnPage]
  Resolve --> Sources[claudeCandidates / codexCandidates]
  Page --> Sources
  Sources --> Receipt[readCompletedTurnReceiptSnapshot]
  Sources --> Index[listCodexThreadCandidates → parseCodexRolloutFile]
  Receipt --> Chain[完了chain・prefix・host/thread選択]
  Index --> Chain
  Chain --> Wire[waitのchanged/timeout/resync/ambiguity]
  Chain --> ReadPage[固定through/pageToken・page投影]
  ReadPage --> DB[readCompletedPairProjection: read-only DB照合]
  DB --> Pending[projection_pending又は本文page]
  Pending --> N
  Wire --> N
```

receiptと本文freshnessは別の証拠であり、待ちはreceipt、本文可否はreadが裁定する。

| source / 関数 | 正常返却と状態の所有 | 失敗・取消・部分成功・保持 |
| --- | --- | --- |
| [feed](../../src/observer-turn-feed.mjs):resolveObserverTurnFeed/claudeCandidates/codexCandidates/codexTurnEntry/selectLatest | Claude互換receipt又はCodex task_completeから完了chainを作り、最新host/threadを選ぶ。本文DBやmtimeを完了証拠にしない | 同時刻cross-hostはambiguous。旧source消失/rollback/prefix不一致はswitchへ補完せずresync。wire v2のresyncは`reason`（cursor_invalid/project_changed/thread_gone/head_evicted/prefix_mismatch/source_gone）を返し、`sinceCompletedAt`（`--since-completed-at`、v2のみ・cursor引数と排他）は全会話のT後の完了turnを古い順に返す（[ADR 0077](../adr/0077-observer-resync-reason-and-since-read.md)）。各pollでsourceを再探索し、rolloutのcwdとproject一致rolloutのchainはapp-stateの派生cacheを再利用する（[observer-check](observer-check.md)）。batch/O(1)供給は提供しない |
| 同:encodeObserverCursor/decodeObserverCursor/validateCursorCandidate/prefixDigest | project SHA/host lane/thread SHA/length/prefixをopaque cursorへ。形はv1を保持 | history_floorは形に残すが位置検証では比較しない（ADR0035）。prefixが一致する既存cursorを不必要に失効させない。cursorは認可鍵やconsumer保存値ではない |
| 同:readObserverTurnPage/logicalDeltaSeries/fixedCandidate/projectReadPage | snapshotは直近limit件・historyTruncated付きでcomplete。deltaは固定throughまでpage分割。limit1..100、既定10 | page tokenはproject/after/through/offset-prefixに束縛。本文pairが一つでも不足なら全pageのturns空、through=null、complete=false/next=null。前の成功pageを製品が保存確定するわけではない |
| 同:decodeObserverPageToken/validatePageTokenBinding/validatePageTokenPrefix/harnessOf | cursorは共通、page tokenはcanonical符号化を検証。v1は既lane/本文制限、v2は全文/実harness/turn_start | Grok/Cursor/Antigravityは互換receipt laneを使う。v2だけ実session prefixからhostを求め、v1はclaude laneのまま。wire切替でcursorを変えない |
| [auditor](../../src/auditor-context.mjs):readCompletedPairProjection/buildCompletedPairs/matchExpectedPairs/fullProjectedPairs | read-only DB v9..current、project同一又は子孫、origin/user/assistant hashの順序付き全pair照合。v2 fullBodiesと旧turn_startのunknown | DB/session/pair不足はpending、schema/project/I/Oはhard error。busy待ちは5秒（`DB_BUSY_TIMEOUT_MS`）で、超えた`SQLITE_BUSY`はpending（`db_busy`）→`projection_pending`（本文・cursor無し。since readはどの照会で起きても全体をpendingにする）。finally close。完了証拠と本文freshnessを二重に混ぜない |
| [wait](../../src/observer-turn-wait.mjs):waitForObserverTurnChange/terminalWire/abortableSleep | timeout1..3600秒（0不可）、monotonic deadline、各wakeで完了cursorを再確認し、最後までunchangedだけtimeout | AbortSignalを開始前/解決後/sleep後に照合。timer/listenerを除去。waitは本文DBを待たず、changed後readでpendingを裁定。同期source走査中の即時中断やSIGKILL cleanupは保証しない |
| [cli/read](../../src/cli/observer-read.mjs):parseArgs/run/mapError / [cli/wait](../../src/cli/observer-wait.mjs):parseArgs/run/installCancellation | 必須JSON/引数/重複/limit/timeout検証、成功stdout1 JSON。waitはSIGINT/SIGTERM/disconnect/親ppid変化/ESRCHを単一controllerへ写す | 既知resync等はexit0、hard error/cancelはstderr固定JSON・exit1。EPERMを親不在にしない。finallyで親watchとlisteners除去、raw例外/path/本文を転記しない。E_OBSERVER_READ_INTERNALの原因だけは端末内の`logs/hook-failures.log`へ残す（stdout/stderrは不変） |

N102が消費cursor・pageの消費/保存・pendingの次巡再読を持つ。製品は確認値だけでconsumer保存を進めない。

## Auditor / Caveat / Room

```mermaid
flowchart TD
  Auditor[CLI auditor-context / 明示pair又はhost transcript] --> Expected[freshness expectationを導出]
  Expected --> Read[read-only DB / schema / project / 完了pair照合]
  Read --> Bound[一致したpairまでを文字数予算に制限]
  Bound --> Fresh[fresh等のversioned JSON]
  Caveat[CLI caveat-context] --> Three[read-only DB / 直近完了3pair]
  Three --> Think[任意host照合 / Thinkingだけ追加 / tool本文除外]
  Think --> Ready[ready / incomplete / projection_pending等]
  Room[CLI room-context / stdin EOF JSON] --> Open[製品DB取得 / 入力検証]
  Open --> Tx[BEGIN IMMEDIATE: 同project・room・message ID]
  Tx --> Conflict{既存本文とspeakerが一致するか}
  Conflict -->|不一致| Rollback[ROLLBACK / 固定error / exit1]
  Conflict -->|新規又は同じ| Upsert[既存不変 / 新規insert]
  Upsert --> Select[指定message rowidまでの直近3発言]
  Select --> Commit[COMMIT / ready JSON]
  Fresh -.-> Consumer[外部consumerの判定 / 表示 / 保存は別]
  Ready -.-> Consumer
  Commit -.-> Consumer
```

| source / 関数 | 返却と所有 | 保持 |
| --- | --- | --- |
| [auditor](../../src/auditor-context.mjs):deriveAuditorFreshnessExpectation/readAuditorContext/boundCompletedPairs/isSameProjectOrDescendant | host transcript又は明示pairとDBの両方を照合、boundedな完了文脈を返す。Codexはrollback後ordinalではなくorigin+両hashで照合可。Claudeは最新pairのuser行の時刻をtranscriptの依頼の時刻と比べ、時刻が無い時だけ位置（ADR 0089） | expectation不足/本文違いはstale。schema/session/projectの状態と例外を分け、finally close。通常auditorとobserver projectionでは返却/切詰め順が違う |
| [cli/auditor](../../src/cli/auditor-context.mjs):parseArgs/run/hasFreshnessSource | host+transcriptと明示pairは排他的入力、JSON-only | 曖昧な入力を補完しない。query/parseのraw例外を固定errorへ変換。 |
| [caveat](../../src/caveat-context.mjs):readCaveatContext / [cli/caveat](../../src/cli/caveat-context.mjs):parseArgs/run | 完了3pairが揃った時だけ本文と取得可能なThinking、各上限付き。任意host期待値不一致はpending（Claudeは依頼の時刻で比べる、ADR 0089）。tool本文を含めない | 3pair未満はincomplete、別projectを漏らさない。read-only/1秒busy/finally close。Thinking無しを存在すると補完しない |
| [room](../../src/room-context.mjs):recordRoomTurn / [cli/room](../../src/cli/room-context.mjs):run | project/room/message keyでDB保存、同じmessageの再送は不変。指定messageまで3発言を返す | read-only projectionと異なるwriter。既定dbのgetDb接続作用は入力検証より先に起きる。内容相違はconflict/rollback。COMMIT後の出力失敗は保存取消ではない |

[auditor](../../src/auditor-context.mjs):defaultAuditorContextDbPath と[recall](../../src/cli/recall.mjs):defaultRecallDbPath は、それぞれ`~/.throughline/throughline.db`を返す既定path関数であり、呼ぶだけでDBを作成/移行しない。接続/close/例外は各read-onlyラッパが持つ。path決定は同期で取消/cleanupを持たない。`codex-resume`等のgetDbを使うCLIと統合しない。
