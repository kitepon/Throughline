# 導入・監視・診断・更新・エラー報告の現行source対応

製品の現行実装を、実file/関数単位で記す。全体索引は[README](README.md)。各表は「実file/関数 → 入力・所有・作用/返却 → 保持/失敗/cleanup」を表す。製品が設定を書いたことと、hostがそれを信用・ロードしたことは別の事実として扱う。

## 導入・解除と設定信用

図は `diagrams show lifecycle_install` で表示する。

対応hostはClaude Code、Codex、Grok、Cursor、Antigravity CLIの5つ。すべての書込がatomic又は一transactionではない。globalの実行順序はClaude settings/auto→commands→Codex hooks/config→Grok→Cursor→Antigravity→Codex skill→monitor taskである。uninstallはmonitor taskや記憶DBを消さない。

| 実file/関数 | 入力・所有・作用/返却 | 保持/失敗 |
| --- | --- | --- |
| [cli/install](../../src/cli/install.mjs):run/resolveSettingsPath/readSettings/writeSettings/installSlashCommands/uninstallSlashCommands/installCodexSkills/uninstallCodexSkills | project指定はClaudeだけ、globalは5hostと製品skill。Claude/Codexの置き場は[host-homes](../../src/host-homes.mjs)（`CLAUDE_CONFIG_DIR`/`CODEX_HOME`、未設定は`~/.claude`/`~/.codex`）の1か所で決め、install・uninstall・doctor・harness-entries・transcript探索が共有する。既存settingsの製品hookをcommand一致でその場で現行定義へ置換し（無ければ追加）、旧Claude command（inject-context、capture-tool、node src/*）を除去し他toolのhookは保持する。配布内の固定2command/1skillを配置する | 複数fileの途中失敗は先行作用を戻さない。skillは既destを削除後copy。公開cancelは無く、強制終了時に残る状態を成功へ補完しない |
| 同:createCodexHooks/installCodexHooks/ensureCodexHooksFeature/uninstallCodexHooks | 自製hookだけを置換/除去し他hookを保持、hooks featureを有効化し旧codex_hooks行を除く。Stop300秒、prompt/tool30秒、PreCompact30秒。Codex hookは会話の記録とmonitor stateの更新だけを行い、自動refreshは行わない | config/settingsは直接書込。uninstallはfeature全体を無効化しない |
| 同:installClaudeAutoHandoffHooks/removeClaudeAutoHandoffHooks/claudeAutoHandoffHooksRegistered/installCodexAutoHandoffHook | auto enable/disableから使うexport。Claudeは使用端末だけhook、既形は並び維持。Codexはauto PreCompact登録とfeatureを設定 | [自動継続](current-continuation.md)へ接続。一般installと自動有効化は別作用 |
| 同:createGrokHooksFile/installGrokHooks/uninstallGrokHooks/createCursorHookEntries/installCursorHooks/uninstallCursorHooks | Grokは製品専用fileを生成/削除（`async`は書かない。Grokが受け付けない）。Cursorは共存fileから製品entryだけ置換/除去 | 保持契約はhostごとに異なる。Claude uninstallは製品commandを含むgroup単位、Codex/Cursorはentry単位で除去する |
| 同:createAntigravityHooks/updateAntigravityHooks と [hosts/antigravity](../../src/hosts/antigravity.mjs):runAntigravityHook | globalだけ。`~/.gemini/config/hooks.json`の`throughline` group（SessionStart `antigravity-hook session-start`、timeout30秒とStop `antigravity-hook stop`、timeout300秒）を追加/除去し、他のgroupを保持する。`updateAntigravitySkill`は`~/.gemini/config/skills/tl/SKILL.md`を置く/消し、symlinkや印の無いfileは残して警告する（`install --own-files`でも置く）。`bin/throughline.mjs`の`antigravity-hook`が実行入口。記録とhandoffは[Antigravity capture](antigravity-capture.md) | hooks.jsonが対象外の形ならthrow。temp→renameで置換しfinallyでtempを削除。hook実行の失敗は`HOOK_ANTIGRAVITY_FAILED`としてhook-failures.logとruntime error storeへ残し、引数誤りも含めexit 1（exit 2はhostを止める）。`harness-entries --json --antigravity`が同じbuilderのdescriptorを返す |
| [vscode-task](../../src/vscode-task.mjs):ensureMonitorTaskFile/detectJsoncFeatures/findMonitorTaskIndex/isMonitorTaskBroken/buildMonitorTask/atomicWrite | VSCode検知・opt-out・cwd/bin確認後、taskを新規/merge又は壊れた絶対pathだけrepair。user label/presentationを保持、JSONCには案内だけ | temp→renameでtask 1fileを置換。write/rename失敗時もfinallyでtempを削除。案内markerとtaskは一括確定ではない |

hookのSessionStart/prompt-submitからのtask provisionも同じhelperへ接続する。monitorの起動はVSCodeのfolderOpen/利用者操作が所有し、設定を書いた返却だけでは起動を保証しない。

### hook命令とCodex診断の所有

hook命令の生成と実体照合は[hosts/hook-commands](../../src/hosts/hook-commands.mjs)、Codex設定の読取診断は[hosts/codex-hook-diagnosis](../../src/hosts/codex-hook-diagnosis.mjs)が所有する。install/doctor/factoryはこの2moduleへ依存し、2moduleからCLI/DB/外部processへのimportは無い。moduleのimportだけでは診断も書込も実行しない。

図は `diagrams show lifecycle_function` で表示する。

| 実file/関数 | 責任 | 保持 |
| --- | --- | --- |
| hosts/hook-commands: resolveCodexHookNodePath/parseCodexHookCommand/isEquivalentCodexHookCommand/buildNodeHookCommand/buildGrokHookCommand/buildCursorHookCommand/isThroughlineCursorHookCommand と buildCodexStopHookCommand/buildCodexUserPromptSubmitHookCommand/buildCodexPostToolUseHookCommand/buildCodexPreCompactHookCommand/isThroughlineCodexHookCommand/isThroughlineCodexStopCommand/isThroughlineCodexPostToolUseCommand | host hook命令の形と実体照合。同じ実node/scriptをrealpathで照合し、登録済みの命令が同実体なら文字列を保持して信用を不要に失効させない。命令生成とmanaged判定は設定を変更しない | Windowsの`&`、space/quote、PATHと実体の違いを保持。実体照会失敗はfalse/null。信用DBを書換えない。install(re-export)とdoctor/factoryから同じ関数を参照する |
| hosts/codex-hook-diagnosis: readCodexHookDiagnosis と内部helper（trusted state解析、hook列挙、trust集約） | 明示codexHomeのhooks.json/config.tomlを読み、hooksPath/configPath、expected command、readable/exists、feature flag、trustedStateKeys、managed/legacy配列を返す | 同期file読取のみ。TOMLのliteral/basic keyと`trusted_hash`の存在を観測する。hostが最新内容を信用した証明や自然hook発火の証明ではない。config/hook不存在・parse失敗の戻り値と例外経路は呼び手（factoryは`unverified`、doctorは表示）へ返す |

## 自己更新・移行・readiness

図は `diagrams show lifecycle_self_update` で表示する。

Windowsのpackage昇格中のjournal/rollbackは[OS詳細](current-continuation.md)の範囲で、後続install/DB migration/diagnosticの全体を巻き戻さない。Unix npm更新後の検証失敗でも自動downgradeはしない。

| 実file/関数 | 責任と返却 | 保持 |
| --- | --- | --- |
| [cli/self-update](../../src/cli/self-update.mjs):run/finishUpdate/buildSelfUpdateIdentity/validateSelfUpdateIdentity/resolveGlobalCliPath | 更新前後のpackage/公開入口実体を照合し、新CLIにinstall→migrate→診断を委譲。envのphase/expected/beforeで新旧の役割を固定 | PATHの別prefixや旧help exit0を成功にしない。Windowsはpackage updater、Unixはnpm。公開AbortSignal無し。同期外部commandの総期限は保証しない |
| 同:validateMigrationResult/validatePostUpdateDiagnostics/validatePostInstallResult/emitFailure | schema/版/状態と子結果の形を検証し、固定stage/exitと必要な子stderrを返す | shell終了0だけを更新完了にしない。後続失敗後の導入状態はstage依存で、旧版保持は無条件には保証しない |
| [cli/migrate](../../src/cli/migrate.mjs):parseArgs/run/result | `--json`のみ。既DBの製品migration→migrated/already_current/not_applicable又は固定errorと0/1/2 | DB不在を作成しない、future schemaを下げない。[DB関数](current-entrypoints.md)のlock/transaction/closeへ接続。commit後の出力消失は未移行を意味しない |
| [cli/factory-diagnostics](../../src/cli/factory-diagnostics.mjs):inspectFactoryDatabase/hasFactoryDatabaseShape/inspectFactoryHooks/inspectFactoryThread/collectFactoryDiagnostics/run | 既DBをreadOnlyで開きsettleFirstRead、現schema/column/PK/unique indexを検査しfinally close。project束縛thread/rolloutと3eventのhook形を検査。hook検査は`readHooks`注入点を持ち、既定はhosts/codex-hook-diagnosis | 読取不能unverified、既知不適合not_ready、不在not_applicable。DB schema番号だけではreadyにしない。実hook発火や本人復帰の実測は含まない |
| [factory-diagnostics](../../src/factory-diagnostics.mjs):buildFactoryDiagnostics/aggregate/statusOf | 入力から許可fieldだけを公開projectionへ。not_readyを優先し、未実施restore smokeをunverifiedに保つ | Codexのoverallと別connector Claudeを区別。overall readyでも全OS/harness/自然hook/restore smokeの合格ではない。raw path/本文/例外を返さない |
| [cli/doctor](../../src/cli/doctor.mjs):run/runSessionDiagnosis/runTrimDiagnosis/runCodexDiagnosis/readCodexHostPrimitiveDiagnosis/readVsCodeMonitorTaskDiagnosis/buildCodexContextRefreshDiagnosis | 通常環境診断、sessionのstate/transcript、Codex設定信用/monitor/記憶とtrim診断をtext表示。Codex hook読取はhosts/codex-hook-diagnosis | Codex診断はgetDb既定引数による初期化/移行作用があり、primitive診断はschema生成CLIを起動する。pure readではない。`_internal`は旧参照の互換面 |

doctorのcheckは表示結果を返すhelperで、各検査失敗をCLI全体のnonzeroへ一括写像しない。doctor text、factory JSON、self-updateは別契約。

## Monitorと端末表示

図は `diagrams show lifecycle_function` で表示する。

| 実file/関数 | 所有・作用と返却 | 保持/失敗/cleanup |
| --- | --- | --- |
| [token-monitor](../../src/token-monitor.mjs):main/readMonitorStates/discoverCodexSessionStates/mergeCodexDiscoveredStates/withLiveActivity/resolveMonitorUsage/filterStates | 製品stateと外部rolloutの読取を合成。live usage優先、不可時だけ最後のstate。stale15分/同project又は明示sessionを表示 | state読取は壊れ/期限file cleanupを伴う[状態契約](current-entrypoints.md)。discovery上限は既定project30/all又はsession100。source変化をobserver完了cursorに代用しない |
| 同:computeRenderKey/needsRerender/renderFrame/safeRenderFrame/runDiagnostic | stateとlive size/mtimeで描画差分、時間経過/resizeで更新。diagは端末情報とlast-diag.txt保存 | 画面更新はモデル状態や業務完了の証明ではない。frame errorはstderr後次tick、外側callback例外はcrash経路。diagは保存失敗を表示してexit0 |
| 同:cellWidth/codePointWidth/truncateToCells/padCellsEnd/resolveColumns/formatLine/restoreCursor | ANSI/CJK/emojiのセル幅と1行制限、実測幅→TTY→env→既定。module変数に描画cacheを持つ | glyph幅は近似。SIGKILLでcleanupは保証されない |
| 同:formatTimeAgo/shouldForceFullRedraw/setMeasuredColumns | main/resize/formatLine→経過表示/全描画判定/測定幅cache | pure計算とprocess内cacheのみ。値更新を端末やモデルの進捗と解釈しない |
| [terminal-size](../../src/terminal-size.mjs):parseSizeResponse/startSizeQuery | TTY限定raw mode、CSI 18t→stdin分割応答の最後を採用、Ctrl+C callback、buffer制限。stopでlistener解除/raw解除/pause | unsupportedはno-op。stopは元のraw状態ではなくfalseへ戻す。端末の実幅は実機依存 |
| [cli/status](../../src/cli/status.mjs):run | getDb→件数と最近5sessionをtext表示 | getDb初期化/移行作用があり、query全体はread-onlyではない。旧bodies table例外だけ互換0件 |
| [cli/codex-threads](../../src/cli/codex-threads.mjs):parseArgs/run/renderReport | thread-indexの読取結果をlimit/project/allで返す | 返した結果を自動trimの対象には選ばない |
| [transcript-usage](../../src/transcript-usage.mjs):inferContextWindowSize/readLatestUsage/clearUsageCache | Stop/monitor/doctorから利用。Claude assistantの最新API input+cache値とoutput参考値、model/実測又はhint由来windowを返す。path毎cacheはprocess memory | size+mtime一致時再利用、1M判定はprocess内でsticky。無path/不存在null、stat/read失敗はcallerへ、JSON不正行は飛ばす。同期readerにcancel無し |
| [token-estimator](../../src/token-estimator.mjs):estimateTokens | nullは0、それ以外はceil(length/4)の推定 | API実測/モデルtokenizerとは別。stateを保存しない |
| [l1-backend-recovery](../../src/l1-backend-recovery.mjs):l1BackendRecoveryPath/noteL1BackendFailure/noteL1BackendSuccess | Codex Stop→private回復file。最初/最後の失敗時刻とreportedだけを持ち、24時間復帰していない状態を固定runtime診断へ。成功時、reportedならcallerの`resolve`を呼び、recorded/disabledの時だけfile削除。それ以外は`first_failure_at: null`で残し、次の成功でやり直す（下の状態表、ADR 0087） | raw理由は別hook log。読書失敗はstderrのみでhook結果は変えない。temp→renameのfinallyでtempを削除。複数callerの同時更新排他は無い |
| [spike-transcript-writer](../../src/spike-transcript-writer.mjs):spikeInject/generateSpikeTracer/readLastUuid/buildUserLine/buildAssistantLine | prompt-submitの明示spike marker経路から記憶をJSONLへappend/fsync、uuid chainと独立tracerを作る実験機能 | 通常handoff注入とは別の副作用。書込途中は追記が残り得てrollback無し。fdはfinallyでclose |

`l1-backend-recovery.json` の状態（再起動をまたいで残る。ADR 0087）:

状態機械の正本は [l1-backend-recovery.machine.json](../../src/l1-backend-recovery.machine.json)。解決待ちの後の失敗は、そこから新しい24時間（reported=true）として数える。回復fileの書換えの失敗やprocess終了では直前のfileが残り、次の成功でやり直す。

`dataRoot()/grok-events/<sha256>`（Grok の出来事の印。[ADR 0088](../adr/0088-grok-event-claim.md)、`storage export` は写さない）:

状態機械の正本は [grok-event-claim.machine.json](../../src/hosts/grok-event-claim.machine.json)。出来事は`wx`の作成で取り、2つ目は何も書かず終了する。取ったprocessが失敗・終了・再起動しても印は残り、もう一方は引き継がない。24時間を超えた印は、後の `session_start` を取ったprocessが消す。

印を待つ処理は無いので、解放は要らず、何も止まらない。

## Runtime error: 観測・受領・解決・保持

図は `diagrams show runtime_errors_record`、`diagrams show runtime_errors_report` で表示する。

ロック用SQLiteのtransactionはJSON store/context/source-check全fileのrollback機構ではない。store置換後にsidecar失敗やCOMMIT失敗が起これば、先行fileを戻さない。失敗は公開診断に出すbest-effortで、記憶本体の確定とは別。

| 実file/関数 | 責任・状態所有と返却 | 保持/取消/不明/cleanup |
| --- | --- | --- |
| [runtime-error-store](../../src/runtime-error-store.mjs):observeRuntimeError/runtimeErrorFingerprint/readRuntimeErrorSnapshot | 許可code/contextのみ、固定template由来fingerprintで累計。発生版/sequenceを更新、再発でopenへ。snapshotは最大256件、公開field/最新発生bindingだけ投影 | collectionは製品configのみ。raw例外/任意field拒否、schema/順序/uniqueness/権限を検証。context sidecarの部分確定を隠さない。Windowsはdir+lockと、storeとsidecarの適用をそれぞれ1回のPowerShellで行い（全temp適用後にrename）、観測子processの期限は15秒（POSIXは5秒、context付き10秒） |
| 同:resolveRuntimeError/reopenRuntimeError/acknowledgeRuntimeErrors/compactRuntimeErrors | expectedCursor指定時は最新観測と一致した時だけresolve。ackは単調でhigh watermark以下、compactはack済みresolvedかつ30日期限超のみ | ackは業務解決ではない。新発生を古いsnapshotで解決しない。未受領/open/期限内は消さない |
| 同:withStoreLock/writePrivateStateFile/writeRuntimeErrorPrivateConfig/ensurePrivateStoreDirectory | 製品private dir/file、symlink拒否、POSIX owner/mode又はWindows ACL helper。prepared tempをrename、finallyでtemp除去/lock rollback/close | SQLite lock5秒。公開cancel無し、process killで全finallyは保証されない |
| 同:defaultRuntimeErrorConfigPath/defaultRuntimeErrorStorePath/isRuntimeErrorCollectionEnabled/setRuntimeErrorCollectionEnabled/getRuntimeErrorDiagnostics | CLI/observer/report→収集config/保存先、明示boolean保存、bounded診断 | 不正/未存在設定はdisabled。setはprivate writer、diagnosticsは不読をunavailableとして返す。reporting設定を連動させない |
| 同:withRuntimeErrorStoreLock/writeRuntimeErrorPrivateState/readRuntimeErrorPrivateState | reportとstore内部contextのprivate API→store lock/ACL検証済みJSON read/write | exact optionsとdirectory capability、ENOENTだけnull、他読取失敗throw。callback処理の外部fileまで一括rollbackしない |
| [runtime-error-context](../../src/runtime-error-context.mjs):validateRuntimeErrorContext/bindRuntimeErrorContext/validateRuntimeErrorContextState/runtimeErrorMessageWithContext | observer/store→許可enum/厳格key検証、最新発生へのbinding、公開定型文の補足 | 保存指紋/件数/版/時刻の全一致だけ補足。古い/別発生に流用せず原templateへ。不正形はthrow、raw例外や本文を投影しない |
| 同:recordRuntimeErrorBestEffort/resolveRecoveredRuntimeErrorBestEffort と [observer](../../src/runtime-error-observer.mjs)のtop-level入口 | 子process5秒、contextは10秒。固定recorded/disabled/store_unavailableと固定stderrを返す | 親hookの本来の例外を消さない。子期限で記録未作用とは断定できない |
| [runtime-error-report](../../src/runtime-error-report.mjs):reportRuntimeErrors/sendPendingRecords/updateState/setRuntimeErrorReportingEnabled | 製品report設定、backgroundはlock下で間隔claim、明示reportは待たない。通常1時間/設定拒否系24時間、版変化は記録0件でも一回報告。収集/送信が有効で現在版が未受領なら空reportを送り、署名付き受領後は同版・未受領記録無しで通信しない | collectionとreportingは別config。hook triggerの起動受付は送信成功ではない。壊れた送信間隔stateだけ空から再建する |
| 同:readReportCredential/readResponsePublicKey/signAuthorization/runSignCommand/signRuntimeErrorReport/signRuntimeErrorReportResponse/isVerifiedAcceptance/buildRuntimeErrorReport/observedAtMs/readBoundedText | 許可credential(HMAC {url,key_id,secret} または ES256 {url,key_id,sign_command,response_public_key})/file/URL/署名。HMACはexact body bytes、ES256はsign_commandへ `ts\nbody hash`をファイルstdin/stdoutで渡しraw r\|sのbase64だけを受ける([ADR 0076](../adr/0076-bughub-es256-report-signing.md)、shellなし・1KiB・20s、失敗はsigner_unavailableで送らずackしない)。時刻は記録より前へしない。responseは受取後64KiB超を拒否、200と同IDの署名(HMAC、ES256はsig_alg+response_public_key)を検証してからack | body上限は受信中のhard memory上限ではない。timeout/破損/署名違いでackしない。受信済みで応答喪失はあり得る。自動継続のunknown再送禁止とは別方針 |
| 同:getRuntimeErrorReportStatus/normalizeState と [trigger](../../src/runtime-error-report-trigger.mjs):triggerRuntimeErrorReportBestEffort/defaultRuntimeErrorReportConfigPath/defaultRuntimeErrorReportStatePath/isCanonicalRuntimeErrorReportConfig/readRuntimeErrorReportConfig | 最終結果と時刻/版を投影。triggerは次時刻を見てdetached子を起こし、別configと送信state pathのschema/keyを検証 | 中央受領→ack→送信stateは別確定、後段失敗で中央受付を取り消さない。symlink/不正/読取失敗の設定はnullで既定通信OFF。recoveredは同じ固定fingerprintの製品側解決で、本人会話復旧の証明ではない |
| [hook-failure-log](../../src/hook-failure-log.mjs):hookFailureLogPath/logHookFailure | home配下private log path、bounded例外/stack、既知session/transcript、許可enumのCodex event/stage | Codex通常catchはobserver待ちより先に保存。例外自体を変えず、payload本文/任意eventは追加しない |
| [cli/runtime-errors](../../src/cli/runtime-errors.mjs):parseArgs/run/runReport/reportExitCode | JSON必須の固定command/引数、usage2/operation1、明示reportのdisabled3。background結果はstateへ残して通常exit0 | endpoint/credential/本文を公開結果へ出さない |

中央受け口の内部・運用は外部所有。製品側は公開HMAC/JSON契約への接続だけを持つ。署名付き受付を読了/業務解決/本人会話復旧とは扱わない。

## 保存先・ACL・VSCode補助

| 実file/関数 | caller・責任/状態/返却 | 保持/失敗/cleanup |
| --- | --- | --- |
| [app-dirs](../../src/os/app-dirs.mjs):windowsLocalAppData/xdgConfigHome/xdgStateHome | [storage-roots](../../src/storage-roots.mjs)だけが呼ぶ。`THROUGHLINE_HOME`未指定時の保存先基底（[ADR 0073](../adr/0073-storage-location-and-export-contract.md)） | path生成だけ、fileは開かない |
| storage-roots:dataRoot/appStateRoot/appConfigRoot/storageLocations と [cli/storage](../../src/cli/storage.mjs):run/exportStorage | 全保存先のpath決定。`storage locate`/`storage export`の公開口（`storage prune` は[別図](storage-prune.md)） | locateは読まず作らない。exportは空でない先・source内の先を拒否し何も書かない。SQLiteは`VACUUM INTO`、他は1回のopenで複写。失敗時の途中dirは呼び手が消す |
| [windows-acl](../../src/os/windows-acl.mjs):isWindows/applyAndVerifyWindowsAcl/verifyWindowsAcl/createWindowsPrivateFile/runWindowsAclBatch | receipt/runtime private writer→platform判定/PowerShell ACL適用と読戻し/新規公開 | prepared tempへACLを検証してhardlink、EEXISTはfalse、finallyでtemp削除。runtime-error-storeは、間に並行の境界が無い操作だけを1回のPowerShellにまとめる（ADR 0087）。まとめた中の1件の失敗は全体の失敗。適用の Set-Acl の非終了エラーでは落とさず、直後に読み直した ACL で合否を決める。15秒guard |
| vscode-task:detectVsCode/detectIndent/hasMonitorTask/resolveThroughlineBin/buildSetupNotice/shouldRecommendGitignore | ensureMonitorTaskFile→環境/JSON/配布bin存在/案内/ignore推奨を計算 | bin解決失敗null、利用者JSONC/設定保持、案内文生成だけでhostを再読込しない。ignore照会はfileを読むが書き換えない |
| cli/install:resolveThroughlineOnPath | installの案内→PATH/PATHEXTの最初に存在するPATH項目を返す | 存在照会であり実行/版/実体の同一性は保証しない |

## 診断ログと更新生成物の保持・回収

| 機能・実装 | 入力→状態→終了 | 回収と保全 |
| --- | --- | --- |
| `bounded-log:appendBoundedLog` / 各診断writer | JSONL行→同directoryのSQLite transactionでwriter排他→currentへappend→close | currentは最大4MiB、直前世代`.1`は最大4MiB。超過時に完全な行の末尾をarchiveして置換。killはSQLite lockを解放し、次回appendで回収。I/O失敗は各callerのstderr/throw契約を保持。会話・runtime aggregate・未配送fileは削除しない |
| `windows-package-update:updateWindowsPackage` | lock→同target完了journalの掃除→npm stage→before journal→promote/byte検証又はrollback→stage/lock終了 | 成功/rollback成功journalは通常finallyで削除。旧journalは正しいschema/target/UUIDと`promoted`/`rolled_back`だけ削除。rollback失敗はlock/journal保持。実行中/不明/異targetは保持 |
| 設定とtask/L1 recoveryのatomic writer | unique temp→write→rename→finallyで自分のtempだけ削除 | rename/write失敗でも旧設定/旧回復状態を保持。SIGKILL後の残物は自動成功扱いしない |
| monitor state書込 | 通常Stopのstate書込→未公開tempをfinally除去→1時間以上cleanupしていない時だけreadAllSessionStatesの24h回収→時刻marker | monitorが起動されない端末でも回収。memory DB/新しいstateを保持し、cleanup失敗はstderrへ出して次回試行 |
| runtime aggregate | 有効な通常report→compactRuntimeErrorsのack済み/resolved/30日条件→公開snapshot/送信 | open/未受領/期限内を保持。無効なcollection/reportingでは回収しない |
| Codex worker診断 | worker/goal-settle起動→製品dir内のUUID.log/htmlで30日超だけ回収→workerログ起動 | handoff DB・snapshot・配送inbox/設定・不明形式のfileは保持 |
| Windows terminal runtime | 内容hashで再利用→管理marker/現pid lease→旧管理対象の生存lease確認→利用者の無い旧hashだけ回収 | marker無しの旧版は保持。生存/権限不明pidのruntimeは保持し、終了後の次回準備でpid不在を確認してlease解除。準備中dirは24h超・生成pid不在だけ次回回収 |

有限ログは端末内診断の直近保持であり、会話記憶や復旧元の保持を短縮しない。旧logの回転も末尾だけを読み、巨大fileを全量メモリへ読まない。

## 配布・CIと保守script

開発script/workflowはpackage外なので、実path/関数で記す。

| 実path/関数 | 責任と作用 | 保持 |
| --- | --- | --- |
| `scripts/repair-merge-cycles.mjs:detectCycles/findLiveTarget/main` | one-off。getDb→cycle検出、live target選択、各cycleをBEGIN IMMEDIATEで3層row/merged_intoを移動、失敗rollback | dry-runでもgetDb初期化はある。公開CLI非登録、配布外 |
| `scripts/product-ci-plan.mjs:classifyPaths/selectTestFiles/relativeDependencies/createPlan/verifyResults` | 固定base/HEAD/ancestorを照合、変更pathから環境と逆依存のtestを選ぶ。依存不明/対象test無し/混在変更は広い検査へ。`verifyResults`は計画環境がすべてsuccess、計画外がskipped（文書だけの変更は3環境ともskipped）以外を拒否し、環境一覧の欠落/不正/空も拒否 | Markdownのみをdocs扱いしJSON/SVGを自動除外しない |
| `scripts/run-product-ci-tests.mjs` | 計画のall又はselectedを検証し、test-envでNode testを起動する。darwinの対象は`PRODUCT_CI_MAC_SCOPE_JSON`（受付結果。無ければ`.testgate-mac.json`）が正本。`PRODUCT_CI_MACOS_FULL=1`又は受付の`override-full`でなければallを`MACOS_TESTS`の13 file、selectedを`MACOS_TESTS`との積へ絞り、積が空なら起動せず成功終了。Linux/Windowsは絞らない | 絞り込み前に無効scopeと空/不正な`PRODUCT_CI_TEST_FILES`を拒否 |
| `.github/workflows/test.yml`と`product-full-ci.yml` | 固定SHAの外部action、比較base、依存/文書又は選択試験。`classify`が固定SHAの`testgate check-mac-scope`で`.testgate-mac.json`を受付けてから`linux`/`windows`/`macos`の分割jobを起動し、`macos`は`linux`成功後だけ（macos-native単独の手動実行は例外）。`ownership`は同じ道具の`--workflows-only`で受付の除去を拒否。最後に`gate`が環境ごとに計画と結果を照合。`workflow_dispatch`の`macos_full`(既定false)を`PRODUCT_CI_MACOS_FULL`へ渡し、macOSも全件にする | 3環境はlinux-workstation/macos-native/windows-native |
| `.github/workflows/publish.yml`と`scripts/verify-release-commit.mjs:verifyReleaseCommit` | tag版一致→依存→全試験(OIDCの無いtest job)→publish job(依存なし、`npm publish --ignore-scripts`)。test jobでdefault branch祖先/clean payloadと試験を確認し、公開HEADのcommit messageにGitHubのpush起動を止める固定指示（skip-checks:trueを含む）があれば拒否する。packageのbin/files/scriptsが公開入口 | GitHub/Host設定を変更しない。公開前に検出し、不要なtag/配布物の再生成を防ぐ。過去tagは書換えない |
| `codex/skills/throughline/agents/openai.yaml`と`.gitignore` | 配布skillの表示/implicit invocation、端末settings/task/secret marker等の追跡除外 | ignoreは秘密/状態の不存在を証明しない |

installが配布する製品artifactは[Codex SKILL](../../codex/skills/throughline/SKILL.md)・[metadata](../../codex/skills/throughline/agents/openai.yaml)・[tl](../../.claude/commands/tl.md)・[sc-detail](../../.claude/commands/sc-detail.md)。Claudeのpushは9500字のturn原子L2と取得案内で、L1/Thinkingはpushしない。手動新thread rendererは既定8本文行/各1600字で、自動継続の20turn全文とは別契約。Thinkingはdetail queryに含まれるが既知kindの表示枝は無い。
