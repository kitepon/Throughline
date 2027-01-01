# 自動継続・旧会話入力・OS起動の現行source対応

自動継続、旧会話入力の配送、OS境界の関数所有と状態を、実file/関数へ辿れる形で示す。全体は[アーキテクチャ索引](README.md)から入る。

## 対応host

製品は5 hostを扱う。hook入口は `bin/throughline.mjs`、hook登録は [src/cli/install.mjs](../../src/cli/install.mjs) が持つ。

| host | 入口 / 登録先 | adapter | 自動継続・継続入力 |
| --- | --- | --- | --- |
| Claude Code | `process-turn` / `session-start` / `prompt-submit` / `pre-compact` / `pre-tool-use` / `claude-forward-wait` | [claude](../../src/hosts/claude.mjs) | 自動引継ぎ(下記)と旧会話入力の配送 |
| Codex | `~/.codex/hooks.json`。hookは記録とmonitor状態の更新だけを行い、自動refreshは行わない | [codex](../../src/hosts/codex.mjs) | 自動引継ぎ(下記) |
| Grok | `grok-continue` | [grok](../../src/hosts/grok.mjs) | read-only公開contextから新sessionを起動 |
| Cursor | `~/.cursor/hooks.json` (sessionStart / beforeSubmitPrompt / stop) | [cursor](../../src/hosts/cursor.mjs) | 記録と公開context |
| Antigravity CLI | `antigravity-hook session-start` / `stop`。`~/.gemini/config/hooks.json`の `throughline` group | [antigravity](../../src/hosts/antigravity.mjs) | 記録、`/tl`と新会話への注入、公開context。詳細は[Antigravity capture](antigravity-capture.md) |

## Claude: 停止許可・起動・受領・表示は別の状態

```mermaid
flowchart TD
  Compact[PreCompact auto / payload] --> Check[config / host / subagent / Aiterm席 / projectと元のRC登録を照合]
  Check -->|対象外 / 確定した前回起動失敗| Continue[圧縮又は元の道具を通す]
  Check -->|前回が認証の失敗| Recheck{CLI認証を1回だけ再確認}
  Recheck -->|認証あり: 記録とclaimを取り下げ| Request
  Recheck -->|未認証又は照会失敗: 記録を保持| Continue
  Check --> Request[requestedを私有recordへ保存 / 圧縮をexit2で止める]
  Request -->|道具なしでStop| Withdraw[requestedだけ削除 / 後継を作らない]
  Request --> Tool[PreToolUse / claimを排他的作成]
  Tool --> Stopped[stopped: 道具保留 / worker起動]
  Stopped --> Auth{Unix remote必須: CLI認証確認}
  Auth -->|未認証又は照会失敗| Failed
  Auth -->|認証あり又は対象外| Snapshot[launching: transcriptから依頼・設定・途中作業snapshot]
  Snapshot --> OS{OS}
  OS -->|Unix| BG[claude --bg / 最初の指示にhandoff ID]
  OS -->|Windows| PTY[製品所有の非表示端末 / 明示session ID]
  BG --> Launched[launched / 同じ後継の受領を待つ]
  PTY --> Launched
  Launched --> First[後継の最初のUserPromptSubmit]
  First --> Capture[handoff IDで前任照合 / 途中turn DB capture / merge]
  Capture --> Accept[accepted sidecar / inbox作成]
  Accept --> Context[backfill / 文脈生成 / adapter出力]
  Accept --> Ready{Unix remote必須: API応答と接続登録}
  Ready -->|対象外又は実モデル応答とURLあり| Sent[workerが継続可能性を観測 / sent]
  Ready -->|APIエラー| FailedTarget[failed: 後継と受領を保持 / 再配送なし]
  Ready -->|観測できないまま期限| Unknown
  FailedTarget --> Deny
  Sent --> Deny[元の道具をdeny / continue false]
  Launched -->|起動済みか受領したか不明| Unknown[unknown / 後継・入力を増やさない]
  Unknown --> Deny
  Stopped -->|後継も受領も無い失敗が確定| Failed[failed / 原本保持 / 失敗の表示は1回 / 道具では再試行なし]
  Failed --> Continue
  Context -.-> Host[hostがモデルへ反映 / 業務完了 / 画面表示は別]
  Sent --> Desktop[明示有効時だけ後継StopでDesktop移動を要求]
  Desktop --> Idle[手すき又は終了mark安定を確認 / 起動・停止は別OS境界]
```

recordは製品所有の `claude-auto-handoff` 私有file。acceptedは後継hookが別fileへ書き、workerのrecord書換との衝突を避ける。claimは並行PreToolUseからworkerを一つだけ起こすための印。取消APIは無く、requestedの取下げ、有限待ちの期限、外部終了を区別する。

`sent`は後継の最初の入力を受領した意味。acceptedはmerge後、backfill/文脈生成/adapter出力より前に書かれるため、注入完了・業務完了・画面反映とは別の意味を持つ。途中turnのDB確定は後継の最初の入力で行う。起動失敗で元会話が続く時に途中本文を先に凍結しない。

Linuxでremote必須の引継ぎは、後継を立てる前に同じcwdとsuccessorEnvで公開 `claude auth status --json` を最大10秒で照会する。loggedIn=falseはhandoff_authentication_required、照会失敗・不正JSONはhandoff_authentication_check_failedとしてfailedを保存し、後継も受領も作らず元の道具と会話を継続する。認証情報は保存も出力もしない。remote必須の起動が明示拒否され後継IDも受領も無い時は、remote無しで再起動せずhandoff_remote_control_unavailableを保存して元を継続する。認証の失敗（この2つの理由）だけは利用者がサインインで直せるので、次の自動圧縮（PreCompact auto）が同じ照会を1回だけ行う。認証があれば記録とclaimを取り下げ、記録の無い会話として新しいhandoff IDで引き継ぐ。無ければ記録を保ち圧縮を通す。道具（PreToolUse）では照会も再試行もしない。失敗の表示は、workerを待った呼び出しが1回だけ返し、以後の道具には何も返さない。結果不明の再送禁止とmacOSの再試行契約は共通。

Unix remote必須の受領後は、同じ後継のtranscript末尾を最大1MiB読み、isApiErrorMessageを実モデル進捗に数えない。認証APIエラーはhandoff_successor_authentication_failed、その他はhandoff_successor_api_failedとして後継と受領を保持しfailedを記録する。実モデルのassistant応答とremote接続URLの両方を観測した時だけsent、期限内に揃わなければunknown/handoff_successor_readiness_unconfirmed。受領済みで起動応答が不明な場合もunknownとなり、sentへ抜けない。後継がある失敗・unknownでは元の仕事を同時に走らせず、hookへ継続を観測できないと返す。後継なしのfailedだけ元を解放する。

remoteControlWantedは明示off/onを先に守り、次にreadClaudeTerminalRemoteControlで同じnative session IDの実登録を確認する。entrypoint=cliでも元のbridgeSessionIdがあれば後継remote_control.wanted=trueを保存する。他sessionの登録やbridge無しは元の表示接続とみなさない。登録済みremote URLは公開remote_control_urlへ投影し、元会話の案内にも同じ後継のURLを返す。後継がさらに引き継がれた場合は、currentSuccessorの解決結果を使い古いURLへ誘導しない。[ADR0048](../adr/0048-claude-desktop-origin-successor-has-remote-control.md)と同契約。

| source / 関数 | 責任・入力と作用 | 失敗/不明/cleanup・保持事項 |
| --- | --- | --- |
| [claude-pre-compact](../../src/claude-pre-compact.mjs):run / [claude-pre-tool-use](../../src/claude-pre-tool-use.mjs):run/reportFailure | stdin EOF、hook payload、最小file存在check→必要時だけ本体import。PreCompactはblockをexit2、PreToolUseはdeny又はcontinueをJSON返却 | subagent/対象外を通す。入口例外は固定runtime code＋私有log＋exit1 |
| [claude-auto-handoff](../../src/claude-auto-handoff.mjs):requestClaudeAutoHandoff/isAitermSeatConversation/stopClaudeTurnForHandoff | config/project/host/既存recordを照合、requested→stoppedとclaim、worker起動、受領又は失敗を最大210秒待つ | Aitermはlaunch印だけでなくvendor session ID一致で席を除外。確定失敗で元を通し、unknownで重複起動しない。設定変更だけで進行中の所有を消さない |
| 同:runClaudeAutoHandoffWorker/findClaudeAutoContinuationSource/acceptClaudeAutoContinuation | stopped→launching→launched→sent/failed/unknown。model/effort/permission/projectを運び、後継の初回入力で前任を照合しDB capture/mergeへつなぐ | Windows terminalの起動済み/終了/遅い受領を同じ端末で観測。Unix remote-controlなし再試行は起動無しを確かめた枝だけ。timeoutは再送許可ではない |
| 同:launchClaudeAutoHandoffWorker/launchClaudeDesktopOpen | request/tool/Stop→製品CLI子をdetached起動しpidを返す。Windows workerは既OS所有者へ | session ID検証、private logのfdはfinallyでclose、子はunref。spawn受付は後継受領・画面成功を意味しない |
| 同:claudeContinuationInput | handoff IDと、未実行道具の実行・既完了操作の非重複を指示する固定文 | pure文字列。初回入力はfindClaudeAutoContinuationSourceの照合対象 |
| 同:completeClaudeTurnWithoutHandoff/readClaudeAutoHandoff/listClaudeAutoHandoffs/publicClaudeAutoHandoff/resolveClaudeAutoHandoffSuccessor | requestedだけ取下げ、私有record→公開fieldへ投影、現在の後継/chain/pendingを返す。途中本文/設定は公開statusへ出さない | 24h掃除でも後継が残るrecordを保持。循環/最大200段を止める。cleanupを行う入口と純粋な照会を区別 |
| 同:snapshotInFlight/readInFlightSteps/readRunningBackgroundTasks/captureStoppedTurn | 元依頼・最終本文・実行済み/止めた道具・実行中のbackground作業を私有snapshot化し、途中turnの取得参照を残す | 件数/文字数を制限し、捕捉失敗はlog＋turn=null。途中turnを完了扱いしない |
| 同:requestClaudeDesktopOpen/runClaudeDesktopOpen/readFinishedTurnMark | 明示env有効時だけ後継Stop→別process。idle又はwaitingで終了markが2回安定→stop→Desktop resume | 既定OFF、後続handoff中ならsuperseded。idleを観測できなければ止めず次Stopへ。openの終了値と画面反映は別 |
| [Claude config](../../src/claude-auto-handoff-config.mjs):readClaudeAutoHandoffConfig/writeClaudeAutoHandoffConfig/claudeAutoHandoffEnabledFor | 未存在はdisabled、schemaと絶対projectを検証、private temp→renameで書換 | Codex configとは別schema/file。temp書込/rename失敗時もfinallyで自分のtempを削除する |

Claude record/forwardのtemp writerは、未公開temp→write/rename→finallyで自分のtempだけを削除する。確定済みrecordと未配送inputは保持する。診断JSONLは[有限ログ契約](current-lifecycle.md#診断ログと更新生成物の保持回収)の共通writerへ接続し、workerのappend fdログは24h回収/重複起動防止recordと同じ寿命を持つ。

### Claude: 引き継ぎ記録の状態

```mermaid
stateDiagram-v2
  [*] --> requested: 自動圧縮を止めた
  requested --> [*]: 道具なしのStop / 手動の圧縮 / Aiterm席
  requested --> stopped: 最初の道具がclaimを取った
  stopped --> launching: 認証あり又は対象外
  stopped --> failed: 認証の失敗 / worker起動失敗
  stopped --> unknown: worker起動の結果不明
  launching --> launched: 後継を起動した
  launching --> failed: 起動の拒否
  launching --> unknown: 起動の結果不明
  launched --> sent: 後継の受領と継続を確認
  launched --> failed: 受領前の終了 / 後継のAPIエラー
  launched --> unknown: 期限までに確認できない
  unknown --> sent: Windowsで遅れた受領
  failed --> requested: 認証の失敗だけ。次の自動圧縮で認証を確認でき、新しいhandoff IDになる
  failed --> [*]: Aiterm席の取り下げ
```

### Claude: 認証の確認のデータの流れ

```mermaid
flowchart LR
  Worker[worker: 後継の起動前] --> Check[claudeSignInError]
  Compact[PreCompact auto: 認証の失敗の記録] --> Check
  Check -->|project_path / successorEnv / 10秒| Cli[claude auth status --json]
  Cli -->|loggedInだけを読む| Check
  Check -->|workerへ: 固定の理由| Record[(私有record: failed / error_code)]
  Check -->|PreCompactへ: 認証あり| Withdraw[recordとclaimを削除] --> New[(新しいrecord: requested)]
  Check -->|PreCompactへ: それ以外| Keep[recordを変えず圧縮を通す]
  Record -->|workerを待った呼び出しだけ| Notice[失敗の表示]
```

## Claude: 旧会話入力の配送と結果不明

```mermaid
flowchart TD
  Old[旧会話UserPromptSubmit] --> Kind[利用者 / peer / 通知 / slashを分類]
  Kind --> Current[今の後継を解決]
  Current --> Wake{利用者入力だけ / 停止を確認できるか}
  Wake -->|不可 / 稼働中 / 対象外| Pending[pending fileへenqueue]
  Wake -->|可 / wake claim取得| Hold[claimedとしてhold / 起こす命令]
  Hold -->|同じ後継の起動を確認| Settle[held入力を削除]
  Hold -->|確定失敗 / copy生成| Release[copy停止削除を試す / heldをpendingへ戻す]
  Release --> Pending
  Hold -->|timeout等不明| Keep[claimedを保持 / 再投入しない]
  Pending --> Hook[後継prompt / tool / Stop待つhook]
  Hook --> Claim[renameでclaim / 届いた順にformat]
  Claim --> Emit[context stdout又はStop stderr / exit2]
  Emit --> Done[出力callback後settle / private配送log]
  Claim -->|中断・出力不明| Keep
  Hook -->|さらに引継ぎ済み| Move[残pendingを今の後継へrename移送]
  Hook -->|期限 / orphan / 新waiterに交代| End[受け取らず待機hook終了]
  Done -.-> Model[モデルの読了・依頼採用・応答完了は別]
```

所有は製品のinbox。pending、claimed、長文full、waiter、wakingを別stateとして扱う。claimedは1分より前なら公開unknown件数に数えるが、pendingへ自動復帰しない。context経路は9000字に届く順のprefixだけ、Stopは長文1件60000字超で頭とfull参照へし、full保存失敗時は既存の切詰め動作を持つ。入力は7日、指されない空inboxは24hの保持期限を持つ。

| source / 関数 | 状態/返却/副作用 | 停止/取消/部分失敗/不明 |
| --- | --- | --- |
| [claude-forward](../../src/claude-forward.mjs):claudeForwardKind/enqueueClaudeForward/holdClaudeForward/claimClaudeForwards/settleClaudeForwards/takeClaudeForwardsAsContext | pending→claimedのrename所有、明示settle/release、本文とpeer/通知の区別。出力後のdoneで削除 | 出力前後の強制終了でclaimedが残る。出力callbackはhost読了/モデル採用の証明ではない。全件transactionではなく1件毎にclaimする |
| 同:acquireClaudeWakeClaim/registerClaudeForwardWaiter/currentClaudeForwardWaiter/claudeForwardWaiterAlive/moveClaudeForwards/removeStaleClaudeForwards/readClaudeForwardStatus | wake claim60秒、waiter交代、pending移送、TTL掃除/公開件数 | 交代/orphan/deadlineで待機終了。古いunknownの自動再送なし。移送失敗は個別に残す |
| 同:claudeForwardInboxDir/ensureClaudeForwardInbox/logClaudeForward/hasPendingClaudeForwards/formatClaudeForwards | session束縛inbox、private dir作成、配送ログ、pending有無、種別付き本文 | 不正IDはnull/false。dir/log失敗はbest-effortで、本文の配送をログ成否に束縛しない。pending照会でclaim/settleしない |
| [claude-forward-wait](../../src/claude-forward-wait.mjs):waitForClaudeForwards/run | inboxがある対象だけ最大1日弱poll、claim→stderr書切り→settle→exit2。SDK/subagentは待たない | POSIX SIGTERMは143とlog、Windows強制終了でlogは保証しない。親process存在と新waiterを観測、AbortSignal引数は無い |
| [claude-auto-handoff](../../src/claude-auto-handoff.mjs):redirectClaudeHandedOffPrompt/wakeStoppedClaudeSuccessor/readClaudeSessionStopped/claudeWakeTextAllowed | stopped/doneでpid/statusの無い同じsessionだけwake。利用者入力だけ、12000字/NUL制限、最近書込/desktop/既存handoffを除外 | wake不明は再投入しない。copy生成時のstop/rmの戻り値を完了保証にしない。元会話へはblock理由を返す |
| [記憶側](../../src/claude-forward.mjs):unwrapClaudeForwardedDelivery/claudeForwardCarriesHumanInput / [transcript](../../src/transcript-reader.mjs):readTranscript | 受け渡した人/peer入力を記憶へ含め、通知だけを人の依頼へ補完しない | 記憶への保存、モデルの依頼採用、業務完了は別。mark/section本文のconsumer契約を保持 |

## Codex: 製品DBと外部配送API

```mermaid
flowchart TD
  Hook[PreCompact auto / Codex Desktop payload] --> Guard[config / native ID / project / source turn照合]
  Guard --> Existing[既配送後継 / 進行中又は再開可能な要求を先に探す]
  Existing --> Request[要求をDBへ一意登録 / requested]
  Request --> Prepare[worker: 元turn進捗・native job・子作業照合 / capture / 要約準備]
  Prepare --> Ready[sourceStopGate.ready]
  Ready --> Auth[hook: active goal等確認 / authorizedをDB保存]
  Auth --> StopReply[continue falseでhostへ停止要求]
  StopReply --> Boundary[worker: 元turn実停止を観測 / source_stopped]
  Boundary --> Freeze[不変snapshot凍結 / lineage照合 / memory_ready]
  Freeze --> Stage[mutation_stage create又はinjectを先に保存]
  Stage --> Target[公開receiver APIで後継作成・memory注入・設定照合・open]
  Target --> TargetReady[target_ready / 元境界と後継未入力を再確認]
  TargetReady --> Submit[mutation_stage submitをDB確定 / 公開配送API呼出]
  Submit --> Receipt[queued_submission_id / submitted]
  Receipt --> Progress[delivery textとturnを相関 / 後継のassistant進捗]
  Progress --> Continued[continuedを保存]
  Continued --> Extras[goal / queue移送 / 元の表示名更新]
  Prepare -->|停止許可前の失敗| KeepSource[failed / continue true / 元を止めない]
  Stage -->|作用の結果不明| Unknown[unknown / create・inject再送禁止]
  Submit -->|明示拒否以外の不明| Unknown
  Unknown -->|submitだけ相関turn観測時| Receipt
  Extras -.-> Done[入力の業務完了と画面反映は別]
```

状態所有は製品DBのcodex_handoffs、snapshotとsummary cache。配送・ネイティブ操作は外部製品 `aiterm-steer-delivery` の公開 `withCodexReceiver`、`verifyCodexParent`、`submitCodexParentAnswer` を利用し、相手の内部を編集も私有参照もしない。元の停止許可前はmemory準備だけで、後継作成・画面操作・goal停止・配送を行わない。停止要求を返した事実は元turnの実停止を意味しない。

停止境界の契約は次のとおり。
- 準備timeout、後着worker、準備中の取消・子開始、goal読取失敗では元を継続する。遅れたreadyでauthorizedを復活させない。準備待ちは20秒で、外部AbortSignal APIは無い。
- 許可返却と実停止は別。許可後もsource.stoppedAtを待ち、未停止ならgoal/後継/配送は行わない。後続turnの入力だけ/活動あり/未終了をsourceBoundaryが区別する。
- snapshotは不変で再設定を拒否する。A→B→Cの系譜は直近20turn本文＋古いturnのL1で、L3は注入せず取得参照だけを持つ。元DBの行を消しても凍結済み詳細は読める。
- create応答喪失はunknown/createのまま再作成しない。submit応答喪失はunknown/submitから相関turnを観測してcontinuedへ進み、再配送しない。明示拒否だけがstageを解除し、その他の通信例外から未作用と判断しない。
- pid+started_identityのworker claimで多重実行を防ぐ。continued後の再実行は作成も配送も増やさない。goal/queue/名前の整理はcontinued後に行い、失敗でcontinuedを取り消さない。finallyは自分のworker claimだけをreleaseし、外部thread・元DB・配送済みの内容はrollbackしない。

| source / 関数 | 責任/保持状態/返却 | 失敗・不明・cleanup |
| --- | --- | --- |
| [codex-auto-handoff](../../src/codex-auto-handoff.mjs):requestCodexAutoHandoff/codexHandoffRequestFailureResult/waitForCodexHandoffPreparation/checkAutoHandoffSourceGoal | 対象照合、既要求/既後継優先、一意要求、準備readyとauthorized。例外時はread-only DBで既作用なしを確認できた時だけ元を通す | DB不在と読取不能/未知schemaを区別。内部auto-compactは圧縮だけ停止、未記録会話はskip。別要求を増やさない |
| 同:runAutoHandoffWorker/sourceBoundary/waitForHandoff/createTarget/targetState | PID+開始identityでworker claim。要求→元実停止→snapshot→準備後継→配送受付→相関進捗。各native作用前にmutation_stageを保存 | unknown再開はsubmitの観測だけ。create/injectを再送しない。明示receiver拒否は未作用としてstage解除。finallyで自分のworker claimだけrelease |
| 同:launchAutoHandoffWorker/launchAutoHandoffGoalSettle | hook/CLI→worker/resume又はgoal整理子をdetached起動 | private log fdはfinallyでclose。goalの間隔markerは起動前に書くためspawn失敗でも残り得る。起動受付はgoal整理成功ではない |
| 同:carryAutoHandoffQueue/pauseAutoHandoffSourceGoal/carryAutoHandoffGoal/settleAutoHandoffSourceGoal | 本引継ぎ後の独立作用。queue add前moving保存→成功moved保存→source delete。goal予算残量/active・pausedを維持 | movingが残ったらunknown化し再送せず元queueに残す。明示拒否はleft。page cap等の既制限を持つ |
| 同:findLiveAutoHandoffSuccessor/resolveAutoHandoffSuccessor/autoHandoffTargetName/markAutoHandoffSource/markAutoHandoffSources/nameAutoHandoffTarget | 現在の後継・pending・表示名を照会/投影。人の旧入力と内部goal入力の画面操作を区別 | 既配達の後継を再生成しない。名前の失敗は本引継ぎを失敗にしない。最大深さ/古い多枝は既制限 |
| 同:hookIdentityShape/untrackedInheritedMemory/autoHandoffSourceFallbackTitle | request診断/memory/名前→許可identity形、最大120000 code pointの継承文、前任title | path/本文を公開診断へ無制限に出さない。切詰めはtruncated/元文字数で明示し、元DBは消さない |
| 同:renderAutoHandoffFailure/showAutoHandoffFailure | 固定識別子/codeだけのHTMLとOS handler | HTMLはescape、unknownや未停止許可には再開を案内しない。handler終了0は実画面の証明ではない |
| [store](../../src/codex-auto-handoff-store.mjs):requestAutoHandoff/updateAutoHandoff/failAutoHandoff/claimAutoHandoff/releaseAutoHandoff | source thread/turn一意、mutable field whitelist、snapshot不変、expectedState/CAS、再開元状態 | freezeCodexMemoryは元capture projectと停止境界、後続の入力だけturnを除外。loadFrozenLineageは循環/欠落/各辺projectを検証。個別APIはDB全体transactionではない |
| 同:getAutoHandoff/findAutoHandoffForTarget/findAutoHandoffForTurn/listDeliveredAutoHandoffsForSource/listUndeliveredAutoHandoffsForSource/listContinuedAutoHandoffs/listAutoHandoffs/continuationInput | DB rowのdecodeと順序/絞込、handoff ID＋delivery IDと継続指示の固定文 | deliveredは送ったかもしれないsubmit stageも含み、未配送/continued一覧と区別する。query/JSON decode失敗はthrow、readerはDBを開閉も書込もしない |
| [memory](../../src/codex-auto-handoff-memory.mjs):collectAutoHandoffMemory/ensureAutoHandoffSummaries/renderAutoHandoffMemory/renderFrozenDetail | lineageをorigin/turn/roleで集約、直近20turn全文＋古いL1、不変snapshotのL3取得参照。summaryはsource hashでcache | 制御文を表示から除いてもsnapshotから消さない。継承不能な前史は120000字まで明示切詰め。L1不足はthrow |
| [Codex config](../../src/codex-auto-handoff-config.mjs):readAutoHandoffConfig/writeAutoHandoffConfig/autoHandoffEnabledFor | Codex専用file/schema、openHost desktop限定、未存在disabled | Claude設定を連動変更しない。入力検証/temp→rename契約 |
| [CLI](../../src/cli/auto-handoff.mjs):parseAutoHandoffArgs/enableAutoHandoff/enableClaudeAutoHandoff/publicOperation/run | enable/disable/status/resume/detail/worker/successor等のhost別制約、公開field、JSON/exit。status/detailはread-only DBをclose | Claudeはresumeを供給しない。Codex enableは公開hook登録/信用確認後config保存。install側は[導入詳細](current-lifecycle.md)へ接続 |
| [title](../../src/auto-handoff-title.mjs):composeAutoHandoffTitle/markHandedOffTitle/autoHandoffSummaryOf/autoHandoffProjectName/usableAutoHandoffTitle / [hook log](../../src/hook-failure-log.mjs):logHookFailure | 名前はAIを呼ばず既titleから生成。詳細エラーは端末内log、固定runtime aggregateと分離 | unicode/制御文字/引用/重複印を保持。log本文を公開runtime診断へ流さない |
| [Codex手動projection](../../src/codex-handoff.mjs):renderCodexActiveWorkContext/renderCodexNewThreadHandoff/toCodexDeveloperMessageItem/toThroughlineHandoffBlock | 既handoff recordをtext/developer item/versioned JSONへ投影。自動継続memoryとは別表現で、任意memo/thinking/L1/L2とL3参照を扱う | record生成とCLIは[復元詳細](current-projections.md)、手動起動/trimは[手動詳細](current-manual-continuation.md)。maxDetailRefsは互換検証用で描画では使わない。生成はhostへの配送・読了を意味しない |

[ADR0070](../adr/0070-codex-memory-preparation-before-source-stop.md)はCodexの準備ready/authorize/元実停止と不変snapshot、active goal時の明示継続、worktreeのcapture project束縛を規定する。Claudeの受領前待機とは別契約で、共通stateへ統合しない。[ADR0067](../adr/0067-claude-failed-handoff-releases-source.md)/[0068](../adr/0068-claude-waits-before-stopping-source.md)は[0033](../adr/0033-claude-auto-handoff-new-session.md)の旧retry/事前captureを更新する。

## OS境界と共通部品

| source / 関数 | 製品が所有する範囲 | 保持契約 |
| --- | --- | --- |
| [claude-terminal](../../src/os/claude-terminal.mjs):startClaudeTerminal/readClaudeTerminalRemoteControl/startWindowsClaudeWorker | hidden PTY、明示session、capability query応答、ended観測。WMIはenvをstdinで運びbootstrapへ秘密を埋めない。URLは同sessionの登録だけ | batch-only shimを拒否。WMI不明時はbootstrapと不明結果を保持、明確な未起動だけ片付け。host共有daemon/OSは触らない |
| [windows-terminal-runtime](../../src/os/windows-terminal-runtime.mjs):prepareWindowsTerminalRuntime/loadWindowsTerminalRuntime | package content hashの不変copy。live addonをnpm更新から分離し、copy/hash検証後rename。pending copyはfinally削除 | node-pty実起動はWindows上で行う |
| [windows-package-update](../../src/os/windows-package-update.mjs):packageFiles/packagePathsOverlap/promoteWindowsPackage/updateWindowsPackage | symlink/特殊file/重なり/entrypoint変更拒否、変化fileだけ昇格、package.json最後、journal原本とrollback | rollback失敗ではlock/journal保持。native DLLのrenameを避ける |
| [portable-spawn](../../src/os/portable-spawn-sync.mjs):portableInvocation/spawnPortableSync/spawnPortable / [shell](../../src/os/shell.mjs):shQuote/appleString/nodeCliCommand | OSのargv/quoting/UTF8/shell=falseの正本 | shell/PowerShell/AppleScript境界をここ以外に増やさない。外部process cancelはcaller責任 |
| [pty-run](../../src/os/pty-run.mjs):runWithPty / [codex-runtime](../../src/os/codex-runtime.mjs):resolveCodexRuntime / [open-url](../../src/os/open-url.mjs):openUrlWithOsHandler | OS別のPTY、Windows Desktop実体選択、URL handler呼出。明示override、実体不在/複数を区別 | URL handler終了0は画面反映の証明ではない。PTYはWindowsで出力不可、他OS未対応はnullを返す |
| [macos-terminal](../../src/os/macos-terminal.mjs):appleScriptForTerminalExec/runTerminalScriptDetached/runTerminalDoScript / [grok-continue](../../src/cli/grok-continue.mjs):run/buildContinuePlan/buildGrokContinuePrompt/resolveGrokBin/buildGrokArgv/buildLaunchScript/defaultSpawnLaunch/writeLaunchArtifacts | Grokはread-only公開context→新sessionの最初の指示→macOS Terminal起動。rules不使用、対象外OSは明示失敗。空context拒否、実体不在はnull、quoteはos/shell。生成はpureでdefaultSpawnLaunchだけがOS作用 | detached起動受付とGrokの記憶読了/応答は別 |
| [project-path](../../src/project-path.mjs):normalizeProjectPathForCompare/sameProjectPath / [os/paths](../../src/os/paths.mjs):foldPathCaseForPlatform/isWin32Platform | 実在時realpath、解決不能時lexical、区切り/末尾とOS case。Windowsだけcase fold。config/merge/capture/auto/手動CLI/receiptが利用 | 機能固有の同一/子孫比較やSQL lower比較をこの関数へそろえない。同期path照会は保存せず、公開cancelを持たない |

Grokの起動artifactは、privateな一意dirへprompt/scriptを書き、Terminalへ渡し、shellがpromptを変数へ読んだ後にprompt/script/空dirを削除して同じGrok argvでexecする。write/受付失敗では自分のdirを回収する。次回生成時は24h超かつ製品の形式/所有/通常fileだけの残物を回収し、未知file・symlink・新しいartifactは残す。DB/transcript/後継sessionは削除しない。

## 検査とfixture

`scripts/verify-docs.mjs:verifyDocs`はMarkdownを再帰読取し、リンク実在/top-level分類/archive/stubを検証する。`scripts/verify-pack-markdown-links.mjs`はnpm packのdry-run/ignore-scriptsのfile集合と相対targetを照合し、`scripts/markdown-link-targets.mjs`はremark/unifiedとHTML属性からリンクを抽出する。Mermaid図の構文・見た目は検査しない。これらは配布対象外のため、tarball内のリンクにはしない。

試験専用helperは製品runtimeと分ける。`test-env`はthread環境とdata root環境（THROUGHLINE_HOME・XDG_CONFIG_HOME・XDG_STATE_HOME・CODEX_HOME・CLAUDE_CONFIG_DIR）の除去、Windows fake実行adapter、16MiBの既定bufferを持つ。data root除去により、HOMEだけを差し替える試験が実DBや設定へ届かない。`test-temp-dir`:testTempDirはprefix+生成pid+randomの仮dirを作り、試験process exit時に削除する。次回同prefix生成時は24h超・所有者一致・生成pid不在の新形式dirだけ回収し、現用/未知は保持する。`receipt fixture`:seedCompletedTurnReceiptStoreは仮storeを作り、`ACL test helper`:applyWindowsPrivateAcl/verifyWindowsPrivateAclは試験用のWindows ACL操作をguard付きで呼ぶ。いずれも製品のCLI/consumerからは使わない。
