<p align="center">
  <img src="https://raw.githubusercontent.com/kitepon/Throughline/main/.github/og.png" alt="Throughline — 環境や境界が変わっても方向と記憶を保って進むクジラの群れ" width="100%">
  <br>
  <sub><em>この画像は、環境や境界が変わっても、関係・方向・記憶を失わずに進み続ける連続性を表しています。</em></sub>
</p>

# Throughline

[![npm version](https://img.shields.io/npm/v/throughline.svg?color=cb3837&logo=npm)](https://www.npmjs.com/package/throughline)
[![license](https://img.shields.io/npm/l/throughline.svg?color=blue)](LICENSE)
[![node](https://img.shields.io/node/v/throughline.svg?color=339933&logo=node.js&logoColor=white)](https://nodejs.org)
[![CI](https://github.com/kitepon/Throughline/actions/workflows/test.yml/badge.svg)](https://github.com/kitepon/Throughline/actions/workflows/test.yml)

[English](README.md) · **日本語**

[30 秒で始める](#30-秒で始める) · [設計判断 (ADR)](docs/adr/) · [セキュリティ](SECURITY.md) · [貢献ガイド](CONTRIBUTING.md) · [変更履歴](CHANGELOG.md) · [リリース](https://github.com/kitepon/Throughline/releases) · [ライセンス](LICENSE) · [BellTeam](https://bellteam.kitepon.dev/)

> **Claude Code・Codex・Grok・Cursor・Antigravity CLI のコンテキスト消費を約 90% 抑えながら、会話の記憶と文脈を引き継ぎます。**
> 会話を **コンテンツの種類** で分離し、人が読む対話テキストはアクティブな文脈に残したまま、ツール入出力はローカル SQLite へ退避します。判断と文脈を保ったまま約 9 割軽量化できます。

[kitepon.dev](https://kitepon.dev/#systems) を運営する [クオ（@QLyun35332）](https://x.com/QLyun35332) が開発・保守しており、[BellTeam](https://bellteam.kitepon.dev/) の継続記憶エンジンとしても稼働しています。

## 30 秒で始める

```bash
npm install -g throughline
throughline install     # hook / Codex skill / VS Code monitor task を登録
```

これだけ。Claude Code のセッションを開けば、以後すべてのターンが
`~/.throughline/throughline.db` に自動で流れていく。VS Code では `/clear` 後の
`SessionStart source='clear'` から自動で再開する。Claude Desktop はその source を
送らないため、`/clear` の前に `/tl` を実行する。新規 chat や再起動でも、前任を
確定的に指名したいときは境界の前に `/tl` を使う。

Grok Desktop も first-class host である。`throughline install` は
`~/.grok/hooks/throughline.json` を書く。Grok では `/tl` は今の窓へ注入せず、
新しい Terminal 席を立てる。

Cursor も first-class host である。`throughline install` は `~/.cursor/hooks.json`
へ sessionStart / beforeSubmitPrompt / stop を upsert し、他ツールの既存 hook は残す。
capture は Cursor の `agent-transcripts` jsonl。注入は sessionStart の
`additional_context`。`/tl` 後継の自動起動はしない。

Antigravity CLI も対応しています。`throughline install` が `~/.gemini/config/hooks.json` に
`SessionStart` と `Stop` の hook を、あわせて `/tl` の skill を置きます。prompt・最終回答・
ツールの入出力を記録し、`/tl` と打ってから同じ project で新しい会話を始めると、記憶が引き継がれます。
Antigravity には圧縮のイベントが無いため、自動継続はありません。launcher からは読み取り専用の
引き継ぎ context も使えます。詳細は [Antigravity の取り込みと引き継ぎ](docs/architecture/antigravity-capture.md)。

<details>
<summary><b>Grok も併用する場合</b> Grok hooks も登録される — クリックで詳細</summary>

global install は `~/.grok/hooks/throughline.json` に絶対 `node` +
installed `bin/throughline.mjs` の SessionStart / UserPromptSubmit / Stop を書く。
bare `throughline` は書かない（Grok Desktop の GUI PATH では見えない）。
Windows の Grok は hook command を PowerShell で実行するため、先頭に呼出し演算子を付ける
（`& "C:\...\node.exe" ...`）。

ターンは `grok:<sessionId>` として保存し、L2 は
`~/.grok/sessions/<encodeURIComponent(cwd)>/<id>/chat_history.jsonl` から回収する。
Grok は UserPromptSubmit stdout や書き換えた `chat_history.jsonl` をライブ
モデル文脈へ入れない。

L2 がある Grok 席で `/tl` を打つと、バトンを書いたあと次を副作用起動する:

```bash
throughline grok-continue --session grok:<id>
```

cwd は源セッションの `project_path` であり、呼び出し元 cwd は使わない。
初手 user 文は前文 + handoff-context 本文 + 続き + 待機。context /
`project_path` が無ければ spawn しない。Claude / Codex の `/tl` と Grok の
`/clear` では起動しない。aiterm / `--rules` / `--from` は使わない。
macOS Terminal のみ。

通常のhandoff-contextは、引き継いだことを最初の応答で一度だけ案内し、後続応答では
繰り返させない。埋込製品は`handoff-context --disclosure silent`で案内を消せる。
project束縛済み補足の`handoffDisclosure: "silent"`も同じ扱いになる。旧版がassistant本文へ
付けた固定宣言は次回引き継ぎから除外し、ユーザーの
引用と実際の応答本文は保持する。

新席は `~/.grok/sessions/<encodeURIComponent(cwd)>/` のトップレベル
ディレクトリ。Desktop の Inactive 畳みは成功条件にしない。L2 が無い源
（`merged_into` チェーンの空席など）では起動しない。新しい chat で 1〜2
往復してから `/tl` する。

</details>

<details>
<summary><b>Codex も併用する場合</b> Codex hooks も登録される — クリックで詳細</summary>

global install は Codex の `UserPromptSubmit` / `PostToolUse` / `Stop` hook
（絶対 node パス登録）と `$throughline` skill も登録する。これらの hook は
rollout capture と monitor state 書き込みだけを行い、**使用量閾値での
`$throughline` 自動注入はしない**（token-monitor は表示専用）。bare
`$throughline` は app-server 経由で新規 Codex thread を開始し、Throughline DB
の handoff memory を developer item として注入する。このとき現在のCodex UI surfaceから
Desktop／VS Code／CLIを選び、対応する`--open-host`を明示する。shellや永続PTYから継承した
環境変数はsurface判定に使わない。`auto`はsurfaceが本当に不明な直接CLI利用時だけの互換経路。
current-thread rollback
診断が要る時だけ明示的に `trim --execute --host codex` を使う。既存の
非 Throughline Codex hook は保持される。

登録後は `throughline doctor --codex` で承認状態も確認する。未承認のフックは
Codexのフック承認画面で利用者が承認する。Throughlineは承認状態を書き換えない。
Windowsの起動条件と、記録が見つからない場合の確認手順は
[Codexの診断と復旧](README.md#codex-windows)を参照。

</details>

## Codex Desktopの自動継続

```bash
throughline auto-handoff enable --project /absolute/project/path
throughline auto-handoff status --json
throughline auto-handoff disable
```

既定では無効です。`enable`は自動継続を有効にし、`PreCompact(auto)`フックの承認と有効状態を公式APIで確認します。このフックは`install`が常に登録し（自動継続の有無にかかわらず同じhook構成。ADR 0074）、無効の間はすぐ戻ります。`--project`を省略すると全projectを対象にします。macOS・Windows・LinuxのCodex Desktopで実機確認済みです（Windowsは0.16.6から、Linuxは0.16.7から）。Codex Desktopに同梱のCodexが0.162以上の時は、0.16.7以上が要ります。VS Code・CLIの自動継続は未検証です。

自動圧縮の開始前に旧ターンを停止し、同じprojectの新しいタスクへ記憶を注入して表示します。新しいタスクには、前任のタスクの題から`<project名>｜<作業の概要>（自動引き継ぎ）`の名前を付けます。後継が作業を続けたのを確かめた後、旧タスクの名前の頭へ`【引き継ぎ済み】`を付けます（0.16.10から。それより前の版が引き継いだ分は`throughline auto-handoff mark-sources`で付け直せます。名前の無い後継にも名前が付きます。`--dry-run`で、付ける名前だけを先に見られます）。一覧で、印の無い1本が今の続きです。元のモデル・推論強度・権限・モードなどが表示後も一致することを確認してから、継続指示を一度だけ送ります。後継でその入力と作業の進捗を観測して完了とします。手動`/compact`は発火対象に含めません。0.16.45以降、停止前の確認で実行中のCodexゴール（`/goal`）を検出した場合は、新しい会話への切替を見送ります。元の会話・ゴールを止めず、Codexの通常処理とThroughlineの記録を続けます。警告の理由は`handoff_active_goal_conditional_resume_unavailable`です。停止済みのゴールは停止したまま後継へ運びます。ゴールの読取に失敗した場合も、停止前に失敗を明示して元の会話を継続します。これは実行中のゴールの自動切替を制限する暫定対応です（[停止前の判断と制約](docs/adr/0070-codex-memory-preparation-before-source-stop.md)）。

記憶は引き継ぎ全体の直近20ターンをL2全文、それより古いターンをL1で渡します。元のユーザー依頼と中断地点を保持し、tool結果とThinkingは注入しません。本文内の`auto-handoff detail`コマンドで、凍結したL2/L3を引き継ぎID・origin・turnから取得できます。A→B→Cの連続引き継ぎでも祖先の詳細を取得できます。

設定不一致、実行中の子agentや既知のnativeコマンドでは固定理由を残して停止します。手動の引き継ぎなど、前任をさかのぼれない記憶を受け取ったタスクは、受け取った記憶をそのまま後継へ渡して引き継ぎます（0.16.13から。それより前の版は、ここで引き継ぎを止めていました）。旧タスクの順番待ちに残っている入力（まだ送られていない物）は、後継が作業を続けた後に、順番を保って後継の順番待ちへ運びます（0.16.12から。それより前の版は、ここで引き継ぎを止めていました）。失敗時はローカルの説明ページを開きます。新タスクだけで容量が尽きる場合も、新タスクを増やし続けません。結果不明の指示は自動で再送しません。

```bash
throughline auto-handoff status --operation <handoff-id> --json
throughline auto-handoff resume --operation <handoff-id> --json
```

あるタスクの今の続きは、次の命令で引けます（読むだけ。ほかの道具が、旧タスクあての連絡を今の続きへ渡す時に使います）。

```bash
throughline auto-handoff successor --thread <codex-thread-id> --json
```

`current_thread_id`が今の続きです（後継が無ければ渡したID自身）。`pending.in_flight`がtrueの間は、引き継ぎの途中です。

原因を解消した後の`resume`は同じ引き継ぎと既知の後継を再利用します。配送後の結果不明は実際の入力・開始を観測した場合だけ回復し、作成結果が不明な後継は再作成しません。従来の手動`$throughline`とcurrent-thread実験の設定は独立しています。

[実測と検証範囲](https://github.com/kitepon/Throughline/blob/main/evidence/2026-10-03-codex-auto-continuation.md)、[Windowsの実測](https://github.com/kitepon/Throughline/blob/main/evidence/2026-10-08-windows-codex-auto-handoff.md)、[Linuxの実測](https://github.com/kitepon/Throughline/blob/main/evidence/2026-10-08-linux-codex-auto-handoff.md)を参照してください。

## Claude Codeの自動継続

```bash
throughline auto-handoff enable --host claude --project /absolute/project/path
throughline auto-handoff status --host claude --json
throughline auto-handoff disable --host claude
```

既定では無効です。`enable`は必要な`PreCompact`・`PreToolUse`・`Stop`のフックを登録し、`disable`が外します。`--project`を省略すると全projectを対象にします。Codexの設定とは別で、互いに影響しません。

自動圧縮を置き換えます。圧縮が走る前に旧い会話を止め、記憶を持った新しい会話で作業を続けます（[ADR 0033](docs/adr/0033-claude-auto-handoff-new-session.md)）。

1. 自動圧縮の直前に、圧縮を止め、元の会話を特定する引き継ぎIDの記録を残します。
2. 旧い会話の次の道具を保留し、後継の起動と受領を待ちます。受領後に旧い応答を止めます。起動失敗なら最初の道具から通し、元の応答を継続します（[ADR 0068](docs/adr/0068-claude-waits-before-stopping-source.md)）。
3. 同じprojectに、継続の指示を最初の指示として付けた新しいClaudeの会話を裏で立てます。Windowsは共有の背景サービスを使わず、非表示の端末で直接起動します。Linux/macOSは`claude --bg`を使います（[ADR 0069](docs/adr/0069-windows-claude-owned-terminal-launch.md)）。会話の名前は、前任の会話の題から`<project名>｜<作業の概要>（自動引き継ぎ）`にします。モデル・推論強度・権限は旧い会話から引き継ぎます。
4. 最初の指示を受け取った時に、止めた時点の依頼、そのターンでここまでにしたこと（発言と道具の呼び出し）、実行されなかった道具、直近の会話の原文を注入します（上限9,500字）。止めたターンの道具の入出力は、後継が`throughline detail`で取り出せます。

続きは裏の会話で動きます。`claude agents`の一覧で確認できます。Windowsではリモートコントロールの接続先を使います。Linux/macOSでは`claude attach <id>`で開けます。Claude Desktopから始まった会話や、CLI起点でも既にRemote Controlで表示中の会話は、後継にも表示接続を引き継ぎます。macOS/Linuxでは実モデル応答と接続登録を確認してから引き継ぎ成功とし、登録済みURLを案内します（[ADR 0048](docs/adr/0048-claude-desktop-origin-successor-has-remote-control.md)）。Desktopへの自動移動は既定で無効です。移動のために背景実行を止めると、リモートコントロールの接続と実行中の命令も切れるためです（[ADR 0051](docs/adr/0051-claude-successor-desktop-move-is-opt-in.md)）。`THROUGHLINE_AUTO_HANDOFF_OPEN=origin`を明示した時だけ、Desktopから始まった後継がターンを終えた後にDesktopへ移ります。`desktop`は出どころに関係なく移し、`off`は移しません。macOSとWindowsだけが対象です（[ADR 0043](docs/adr/0043-claude-successor-opens-in-desktop.md)）。手動`/compact`、subagentの中の圧縮、`claude -p`などscriptから起動した会話は自動継続の対象に含めません。

```bash
throughline auto-handoff status --host claude --operation <handoff-id> --json
```

後継の立ち上げに失敗し、後継も受領も無い時は、失敗を明示して旧い会話の作業と圧縮を通します。同じ失敗で再停止・再起動せず、保存済みの内容と失敗の記録を保持します（[ADR 0067](docs/adr/0067-claude-failed-handoff-releases-source.md)）。後継や受領が存在する時と、配送の結果が不明な時は二重実行を防ぐため旧い会話を止め、指示を再送しません。圧縮を止めた後にモデルが道具を呼ばずにターンを終えた時は、後継を立てず、引き継ぎ要求を取り下げます。そのターンは通常のStopで保存されます。

引き継いだ後の旧い会話へ入力が届いた時は、モデルを動かさずに止めて、後継の会話へ届けます（[ADR 0062](docs/adr/0062-claude-handed-off-conversation-blocks-input.md)、[ADR 0063](docs/adr/0063-claude-handed-off-input-is-forwarded-to-successor.md)）。旧い会話へ打った文と、旧い会話が裏で起こした作業の完了通知が対象です。打った人には「届いた入力は、後継の会話へ渡しました」と後継を開く命令が返ります。手すきの後継はすぐ動き、作業中の後継は次の道具の前に読みます。後継が止まっている時（`claude stop`・Claude Codeの片付け）は、旧い会話へ人が打った文の時だけ、後継を起こしてその文を最初の入力として渡します（[ADR 0064](docs/adr/0064-claude-stopped-successor-is-woken-by-human-input.md)）。止まっていると確かめられない時と、完了通知の時は起こさず、後継を開いて何か入力した時に届きます。後継の画面では、運ばれた入力は利用者の発言の形ではなく、フックからの通知か文脈の形で出ます。届くまでの間、入力の本文は`~/.throughline/claude-auto-handoff/inbox/`に置かれます（本人だけが読める権限。届けたら消します）。

有効にした端末では、Claudeの道具の呼び出しのたびに`PreToolUse`フックが1回、番の終わりのたびに`Stop`フックが1回多く走ります（後継でない会話では、すぐ終わります）。Linux・macOS・Windowsの端末から始めた会話と、macOSのClaude Desktopの画面から始めた会話を実機確認済みです。Desktopでは、移動済みの会話の最初の後継への記憶注入と、最初からフォルダを選んだ会話の連続継承・作業完了を確認しました。[実測と検証範囲](https://github.com/kitepon/Throughline/blob/main/evidence/2026-10-05-claude-auto-handoff.md)を参照してください。

## 所有境界

本repositoryは導入、設定、状態、schemaとmigration、診断、復旧、更新、release判断を
所有します。Throughlineは文書化したCLIだけで単独運用でき、工場の制御装置を必要としません。
[dotagents](https://github.com/kitepon/dotagents)はkitepon.dev開発工場への配線と統合契約を
担当しますが、Throughlineの状態や製品寿命を所有・制御しません。
MarkItDownは別区分の第三者CLIです。

## 他の手段との比較

| | **Throughline** | `/clear` (組み込み) | `/compact` (組み込み) | MemGPT / SummaryBufferMemory |
|---|---|---|---|---|
| **何をする** | ツール I/O を SQLite に退避、本文は残す | ウィンドウを全消去 | ウィンドウ全体を LLM 要約 | 新旧で要約 |
| **圧縮の軸** | コンテンツの **種類** (テキスト vs ツール I/O) | 無し — 全消去 | **新旧** (一律) | **新旧** (一律) |
| **境界後に残る記憶** | ✅ 直近ターン本文そのまま (予算内ターン原子詰め) + それ以前は `recall` で pull + L3 オンデマンド | ❌ ゼロ | △ 一個の要約 (情報欠落) | △ 要約 (情報欠落) |
| **ツール I/O の扱い** | L3 に退避、`/sc-detail HH:MM:SS` で取り戻せる | 消える | 要約に溶けて読めない | 要約に溶ける |
| **コーディング用途への適合** | 高 — ツール I/O こそ重い 80% | 低 — 文脈が切れる | 中 — ただし不可逆 | 中 |
| **誤継承リスク** | 低 (`/tl` は前任を指名、VS Code `/clear` はtranscriptのある候補を凍結) | n/a | n/a | 高 |
| **ランタイム依存** | `aiterm-steer-delivery`、任意の `node-pty`（SQLiteはNode 22.13+組み込み） | n/a | n/a | 多数 |
| **マルチセッション トークン監視** | ✅ 実測 `message.usage` / Codex rollout `token_count` | — | — | — |

**ひとことで**: `/clear` は全部捨てる、`/compact` は全部混ぜる、Throughline は **書いた本文はそのまま残し、ツール出力 (= 80% の重量物) だけ退避** する。

<details>
<summary><b>なぜこれが効くのか — 80% ツール I/O 問題</b></summary>

通常の Claude Code セッションでは、**コンテキストの 80% はツール I/O** です —
ファイル読み込み、Bash 出力、grep 結果。これらは Claude が即座に消費するデータですが、
コンテキスト上には永久に残り、ウィンドウ上限に向かって押し出されていきます。

```mermaid
xychart-beta
    title "コーディング 50 ターン後のコンテキスト (典型例)"
    x-axis ["Throughline 無し", "/clear + Throughline 再開後"]
    y-axis "コンテキスト内トークン数" 0 --> 140000
    bar [125000, 13000]
```

```
Throughline 無し (50 ターン、/clear なし):
  ユーザー / アシスタント本文  ~25,000 tok  ████
  ツール I/O (80%)            ~100,000 tok  ████████████████
                              ≈ 125,000 tok 合計

Throughline 有り (50 ターン → /clear → 再開):
  再開注入                     ~3,000 tok  ▌  (直近 L2 ターン丸ごと、≤9,500 字)
  それ以前の記憶            0〜10,000 tok     (必要な時だけ recall --l2 / --l1 で pull)
  ツール I/O                       0 tok     (SQLite 退避、detail でオンデマンド取得)
                              ≈ 最大 13,000 tok — 90% 軽量
```

MemGPT や LangChain の SummaryBufferMemory が **新旧** で圧縮するのに対し、
Throughline は **コンテンツの種類** で分離します。人間が読むべき会話は残し、
機械が生成した一過性のツール出力は退避する。コーディングアシスタント向けに
特化した設計です。

退避された L3 は失われていません。過去ターンのツール出力が再び必要になれば、
Claude は `throughline detail <時刻>` で取り戻せます。

Throughline は加えて、トランスクリプト JSONL から実測 API 使用量を読む
**マルチセッション トークン監視ツール** も同梱しています (`length / 4` 推定は使いません)。

</details>

---

## 3 層メモリーモデル (schema v9)

```mermaid
flowchart LR
    T["1 ターン<br/>ユーザー · アシスタント · ツール · 思考"]
    T --> H["Stop hook"]
    H --> L2[("L2 · bodies<br/>本文そのまま")]
    H --> L3[("L3 · details<br/>ツール I/O · 思考")]
    H -. "非同期<br/>要約器" .-> L1[("L1 · skeletons<br/>一行要約")]

    L2 -- "直近ターン丸ごと<br/>(9,500 字予算)" --> S["次セッション<br/>初回プロンプト注入"]
    L2 -. "窓の残り<br/>throughline recall --l2" .-> S
    L1 -. "それ以前すべて<br/>throughline recall --l1" .-> S
    L3 -. "オンデマンド · throughline detail" .-> S

    classDef l1 fill:#3aa0ff,stroke:#1a1f2e,color:#fff
    classDef l2 fill:#7c5cff,stroke:#1a1f2e,color:#fff
    classDef l3 fill:#4a5568,stroke:#1a1f2e,color:#fff
    class L1 l1
    class L2 l2
    class L3 l3
```

| 層 | 名称 | 保存先 | 内容 | ターンあたりコスト |
| --- | --- | --- | --- | --- |
| **L1** | スケルトン | `recall --l1` でオンデマンド pull | ターンの一行要約（使っているhostのCLIの最下位モデル。ADR 0084） | 約 10 トークン |
| **L2** | ボディ | 予算内は注入、残りは `recall --l2` | ユーザー本文 + アシスタント返答そのまま | 自然なフルサイズ |
| **L3** | ディテール | SQLite のみ | ツール I/O、システムメッセージ、画像、**拡張思考** (オンデマンド) | 重い、退避済 |

3 層は **互いに補完的かつ排他的** で、重複保存はありません。
取得できたClaudeの拡張思考は L3 (`kind='thinking'`) に保存します。Claudeの予算付き
再開文脈には含めません。現在の `throughline detail <時刻>` はツール・system・画像・
legacyを表示しますが、Thinking行の本文は表示しない制限があります。Codexの手動
引継ぎでは取得済みの最新Thinkingが含まれる場合があり、自動継続では含めません。

次セッションの **初回ユーザープロンプト** 時（二相ハンドオフ、ADR 0014）、
Throughline は SQLite からコンテキストを再構築し、プレーンテキストとして
注入します（push/pull 設計、ADR 0016）:

- **直近ターン** を L2 (`bodies`) のフル本文として注入 — 新しい順に
  ターン丸ごと（user + assistant 原子）、約 9,500 字の予算に入るだけ
- **L1 (`skeletons`) の一行要約は注入しません** — 代わりに、そのまま実行
  できる `throughline recall --l2|--l1` コマンド入りの案内セクションを注入し、
  古い記憶は必要になった時だけ pull します
- L3 は SQLite に残り、`/sc-detail <時刻>` でオンデマンド取得

L1 要約は遅延実行で、20 ターン未満で終わるセッションでは外部要約器を呼ばず、
短いタスクの要約コストはゼロです。要約は **削減割合**（既定 1/5、
`THROUGHLINE_L1_RATIO` で変更可。不正値は明示エラー）を目標にします。
要約は会話したhost自身のCLIを最下位モデル・effort `low`で呼びます（[ADR 0084](docs/adr/0084-harness-parity-l1-l3.md)）:
`claude` `haiku`、`codex` `gpt-6-luna`、`grok` `grok-4.7`、`cursor-agent` `composer-2.5`、`agy` `gemini-helium-low`。
`THROUGHLINE_L1_MODEL_<HOST>` / `THROUGHLINE_L1_EFFORT_<HOST>`（全体は`_<HOST>`なし）で変えられます。
失敗した時はL2全文をL1へ保存します。APIキーは不要です。明示の`codex-summarize`は失敗をエラーにします。

3 層 (L1/L2/L3) の書き込みパスは schema v5 から動作しています。
## 引き継ぎ: `/tl` はbaton、VS Code `/clear` は `source='clear'`

引き継ぎは2経路です。`/tl` のbatonは前任をsession idで確定指名します。
適格なbatonが無い場合だけ、VS Code `/clear` の `SessionStart source='clear'` から
transcriptのある前任を1件凍結します。消費時はbatonを先に確認します。

```mermaid
flowchart LR
    U["ユーザーが入力<br/>/tl"] -->|UserPromptSubmit| W["writeBaton<br/>(session_id + TTL 1h)"]
    W --> B[("handoff_batons<br/>SQLite")]
    M["VS Code<br/>/clear"] -->|SessionStart source='clear'| X["前任を凍結<br/>baton 無し"]
    D["Claude Desktop<br/>/clear"] -->|source='startup'| N["自動引継ぎなし<br/>先に /tl"]
    NS["次の SessionStart<br/>(intent 登録のみ)"] --> FP["初回ユーザープロンプト<br/>(実セッションの証明)"]
    FP --> C{"baton<br/>あり?"}
    B -.-> C
    X -.-> C
    C -->|あり| P1["baton path<br/>(主経路)<br/>指名された前任を merge"]
    C -->|無し / source='clear'| P2["auto path<br/>(補助)<br/>前任は SessionStart 時点で凍結"]
    C -->|無し / source!='clear'| P3["新規セッション<br/>merge 無し"]
    P1 --> INJ["L2 ターン + recall 案内を注入<br/>(予算 ≤ 9,500 字)"]
    P2 --> INJ

    classDef primary fill:#7c5cff,stroke:#1a1f2e,color:#fff
    classDef fallback fill:#3aa0ff,stroke:#1a1f2e,color:#fff
    classDef neutral fill:#4a5568,stroke:#1a1f2e,color:#fff
    class P1 primary
    class P2 fallback
    class P3,INJ neutral
```

### baton path: `/tl`

ユーザーが `/tl` を実行すると、UserPromptSubmit hook が**そのセッションの**
`session_id` を `handoff_batons` に書きます。次の新セッション
は **初回ユーザープロンプト時** に baton を消費し（適格性: セッション誕生が baton
書き込みから TTL 1 時間以内）、その前任を確定的に merge します。
複数ウィンドウでも指名された前任だけを引き継ぎます。

なぜ SessionStart でなく初回プロンプトか: Claude Code は同一 project に数百 ms の
間隔で複数の SessionStart を発火させることがあり、その一部は transcript を一切
作らない**幽霊セッション**になります。SessionStart 時点では実体と幽霊を判別
できないため、baton を SessionStart で消費すると幽霊が記憶を飲み込み、実セッション
が空で始まる事故が起きます。幽霊はプロンプトを発火しないので、消費を初回
プロンプトへ遅延させればこの事故は構造的に起きません（二相ハンドオフ、ADR 0014）。

### auto path: VS Code `source='clear'`

組み込み `/clear` は、実測したどの Claude Code クライアントでも
UserPromptSubmit hook に届きません。VS Code は代わりに SessionStart の
`source='clear'` を送ります。baton が無い場合だけ、同 project の
最新 Claude predecessor を **SessionStart 時点で** 解決・凍結し（transcript の
無い幽霊は候補から除外）、merge + 注入は初回プロンプト時に行います。

`THROUGHLINE_DISABLE_AUTO_HANDOFF=1` はこのauto pathだけをOFFにし、明示 `/tl` の
batonは止めません。

Claude Desktop は組み込み `/clear` をUserPromptSubmitへ渡さず、SessionStartでも
`source='clear'` を送りません。Desktopでは `/clear` の前に `/tl` を実行します。
対照実測とupstream報告はarchiveの
[`docs/12_desktop_clear_handoff_plan.md`](docs/archive/12_desktop_clear_handoff_plan.md)にあります。

```
/tl:      Session A → /tl → (/clear・新chat・再起動) → Session B (Aのbatonを消費)
VS Code:  baton無し + /clear source='clear' → transcriptのある直近前任をmerge
```

### 注入されるもの

両経路で同じ curated memory が注入されます（push/pull 設計、ADR 0016）:

- **「現在地」アンカー** — 最新のユーザー指示と最新の assistant turn を
  ヘッダ直下に再掲（各 600 字で切り詰め）
- **pull 案内セクション**（無条件表示）— そのまま実行できる `throughline recall`
  コマンド。session id・ISO ms 境界・件数は注入時に焼き込み済み
- L2 verbatim — 約 9,500 字の注入予算に入るだけ、新しい turn からターン丸ごと
  詰める（典型 7〜8 turn、軽い会話ならもっと多い）。**L1 サマリーは注入しません**
  — 20 turn 窓の残りは `recall --l2` で全文、それより古い全 turn は `recall --l1`
  で取得（要約済みは L1 行、未要約は `throughline detail` への誘導付きで明示）
- L3 references (`throughline detail <時刻>` で引き出すコマンド、各 L2 行末尾に
  inline 付記。本文は SQLite に残置)

注入は **「中断されたタスクの再開」** として再フレーミングされます。L2 verbatim に
最終 assistant turn (= 次に何をしようとしていたか) が含まれるため、別途 memo /
extended thinking セクションは注入されません。

各マージ行は `origin_session_id` を保持するので、繰り返し引き継ぐと
記憶がチェーン状に蓄積します:

```text
VS Code:
S1 (4 ターン) --/clear--> S2 (S1 を auto-merge + 3 ターン追加) --/clear--> S3 (S2 を auto-merge + 5 ターン追加)
                          origin=S1×4                                    origin=S1×4, S2×3, S3×5
```

---

<details>
<summary><b>Codex trim</b> — operator 向け詳細 (クリックで展開)</summary>

## Codex trim

Throughline の主軸は引き続き **Claude Code** です。Codex 対応は、Claude hooks /
slash command / transcript / baton / resume behavior を置き換えるものではなく、
adapter / projection として追加されます。

現時点で core Throughline が外部モデルを呼ぶのは L2→L1 要約だけです。
要約は会話したhost自身のCLIを使い、失敗した時はL2全文を残します（ADR 0084）。

Codex 側 trim (= same-thread context trim) は、診断・実験として明示した場合だけ
`throughline trim --execute --host codex` で発火します。bare `$throughline` は
`codex-handoff-start` による新スレッド handoff で、current thread をrollbackしません。
Claude 側の `/tl-trim` slash command はありません。current-work framing は
再開注入の Reading Contract / Continuation Instruction で同じ意図を
継承しています。

</details>

---

## マルチセッション トークン監視

実行:

```bash
throughline monitor            # 現プロジェクトのアクティブな全セッション
throughline monitor --all      # 全プロジェクト、全セッション
throughline monitor --session <id-prefix>
```

実機出力例 (1M context Opus セッション稼働中):

```
[Throughline] 1 セッション
▶ Throughline       2ed5039c  ████░░░░░░░░░░░░░░░░  205.1k /  21%  残 794.9k  claude-opus-4-6
```

監視中は Claude transcript / Codex rollout をライブに読み、Stop hook の state
snapshot はライブ usage が取れない場合の控えとして使います。Codex については
`~/.codex/sessions/**/rollout-*.jsonl` も直接 discovery するため、Stop hook が
Throughline state をまだ書いていない現在セッションも表示できます。Codex は open turn
中だけ `input_tokens + output_tokens` を表示し、`task_complete` 後は verified
`input_tokens` のみに戻ります。表示 ID は `codex:01` ではなく、raw thread id の
先頭 8 桁 (`019e085c` など) です。

詳細仕様 (resize 追従、1M context 検出、ステイル隠し、Stop hook の非同期化など) は
[英語版 README](README.md#multi-session-token-monitor) を参照してください。

---

## 環境変数

| 変数 | 働き | 受け付ける値 |
| --- | --- | --- |
| `THROUGHLINE_HOME` | DB・状態・ログの置き場 | 絶対パスのディレクトリ（既定は`~/.throughline`） |
| `CLAUDE_CONFIG_DIR` | `install`・`uninstall`・`doctor`・transcript探索が使うClaude Codeの設定ディレクトリ | ディレクトリ（既定は`~/.claude`） |
| `CODEX_HOME` | `install`・`uninstall`・`doctor`・`harness-entries`・rollout探索が使うCodexのホーム | ディレクトリ（既定は`~/.codex`） |
| `THROUGHLINE_DISABLE_AUTO_HANDOFF` | Claudeの`/clear`自動経路を止める（明示の`/tl`バトンは使えます） | `1`（止める）・`0`（止めない） |
| `THROUGHLINE_AUTO_HANDOFF_OPEN` | Claudeの後継をClaude Desktopで開く | `origin`・`desktop`・`off`（既定は`off`） |
| `THROUGHLINE_AUTO_HANDOFF_REMOTE_CONTROL` | Claudeの後継のリモートコントロールを強制的に入れる／切る | `on`・`off` |
| `THROUGHLINE_AUTO_HANDOFF_WAKE` | 止まったClaudeの後継を起こさない | `off`・`on`（既定は`on`） |
| `THROUGHLINE_L1_MODEL`・`THROUGHLINE_L1_EFFORT`・`THROUGHLINE_L1_RATIO` | L1要約のモデル・推論effort・割合（`0 < r <= 1`）。不正な割合はエラー | [ADR 0015](docs/adr/0015-l1-summarizer-model-effort-ratio.md) |
| `THROUGHLINE_CODEX_CLI_BIN` | L1要約が使うCodex CLI。空なら既定 | パス |

値は前後の空白を無視し、大文字小文字を区別しません。上記以外の値を設定したスイッチは無視され、`<THROUGHLINE_HOME>/logs/hook-failures.log`（既定は`~/.throughline/logs/hook-failures.log`）とstderrに`ENV_SWITCH_INVALID`として残ります。hookがこれで失敗することはありません。

## コマンド早見表

| コマンド | 役割 |
| --- | --- |
| `throughline install` | hook / Codex UserPromptSubmit・PostToolUse・Stop・PreCompact(auto) hook / Codex skill / `~/.grok/hooks/throughline.json` / `~/.cursor/hooks.json` / `~/.gemini/config/hooks.json`（Antigravity CLI）を登録し、VS Code 配下なら現プロジェクトの monitor task も配置 |
| `throughline install --project` | 現リポジトリの `.claude/settings.json` だけに hook を登録 |
| `throughline install --own-files` | slash command と Codex の `$throughline` skill だけを置く。共有の hook ファイルを `throughline harness-entries --json` から自分で書くホスト向け（ADR 0074） |
| `throughline self-update [--json]` | 公式npm package更新、公開PATHがその新CLI・versionを指すことの確認、製品所有連携の再適用、既存DB migration、公開diagnosticsの確認までを一回で実行 |
| `throughline uninstall` | Throughline が登録した hook（Claude・Codex・Grok・Cursor・Antigravity CLI）、slash command、Codex の `$throughline` skill を削除 |
| `throughline monitor` | マルチセッション監視を起動 |
| `throughline monitor --diag` | TTY/columns/env 診断ダンプ (描画バグ切り分け用) |
| `throughline detail [<日付>T]<時刻>` | あるターンの L2 本文と L3 ツール I/O を取得 (Claude が使う)。日付を省くと、今日から遡って、その時刻のターンがある最も新しい日を対象にする。Antigravityの5万字を超える道具の出力は前後だけを出し、`--full` で全部を出す |
| `throughline antigravity-capture --session <id> --json` | 記録済みのAntigravityの会話で欠けているターンと道具の行を、記録から保存する |
| `throughline recall --l2\|--l1 --session <id> --before <ISO> ...` | 注入の案内セクションが指す古い記憶を pull (read-only、正確なコマンドは注入に焼き込み済み) |
| `throughline doctor` | Node バージョン、hook 登録状況、DB、PATH をチェック |
| `throughline doctor --trim --host claude` | trim boundary と手動手順を診断 |
| `throughline doctor --codex` | Codex の主要診断を表示 |
| `throughline observer-check --json` | JSON の標準入力で渡した完了済みの記録元を一括確認（スキーマと上限は後述） |
| `throughline observer-read --project <absolute-directory> [--wire v2] --json` | 完了済みターンの Observer ページを、JSON だけの公開境界で1ページ読む。`--wire v2` は全文・実際の harness・各ターンの開始方法を返す |
| `throughline observer-wait --project <absolute-directory> --after-cursor <opaque> [--timeout-seconds 3600] --json` | 完了済みターンの Observer カーソルが変わるまで最大 3600 秒待つ |
| `throughline factory-diagnostics --json` | データベース schema/migration・接続 hook・代表的な capture/restore/handoff の準備状況を返す、版付きの読み取り専用 JSON。本文・秘密・絶対パス・生の状態は出さない |
| `throughline harness-entries --json` | `install` が各 harness へ書く hook エントリと設定を表示（`bellteam.harness-entries.v1`）。共有の CLI ファイルを自分で書くホスト向け。何も書かない（[ADR 0074](docs/adr/0074-harness-entries-contract.md)） |
| `throughline storage locate --json` | データ・app-state・app-config の置き場所を `throughline.storage_locations.v1` で表示（`THROUGHLINE_HOME` か既定）。何も読まず作らない（[ADR 0073](docs/adr/0073-storage-location-and-export-contract.md)） |
| `throughline storage export --to <dir> --json` | 保存領域全体の一貫したコピーを、存在しない／空の `<dir>` へ `THROUGHLINE_HOME` の形で書き出し、`throughline.storage_export.v1` を表示 |
| `throughline migrate --json` | 既存の Throughline データベースだけを現行 schema へ移行し、版付きの結果を返す。データベースが無ければ作らない。未来の schema と移行失敗は非ゼロで終わる |
| `throughline runtime-errors enable --json` | Throughline所有のruntime error収集を有効化（既定OFF） |
| `throughline runtime-errors disable --json` | Throughline所有のruntime error収集を無効化 |
| `throughline runtime-errors snapshot --json` | boundedなlocal aggregateを読み取る（network I/Oなし） |
| `throughline runtime-errors diagnostics --json` | collection/store状態をpathやraw errorなしで診断 |
| `throughline runtime-errors report-enable --credential-file <path> --json` | credential fileの受け口へaggregateを送る設定を有効化（既定OFF） |
| `throughline runtime-errors report-disable --json` | 送信を無効化 |
| `throughline runtime-errors report --json` | 未受領のaggregate、または未受領の現在版を記録0件で今1回送る。`sent`と`nothing_pending`だけexit 0 |
| `throughline runtime-errors report-status --json` | 最後に試した時刻と結果の固定codeを読む。宛先・credential・pathは出さない |
| `throughline handoff-preview --session <id>` | Codex 向け `throughline_handoff` JSON projection を表示 |
| `throughline handoff-context (--session <id> \| --project <path>) --json` | SessionStartと同じ引き継ぎ文脈を取得。project指定時は会話本文を持つ最新sessionを選び、`--disclosure silent`に対応し、本文がなければ`empty`を返す。`--sessions recent`を付けると、同じprojectの直近の複数sessionから同じ9,500字枠で文脈を作る。session指定時はproject束縛済み補足を同じ9,500字枠へ合成できる |
| `throughline remote-ingest --json` | Receive completed remote Claude JSONL deltas from stdin and atomically ACK the stored byte cursor. See the [wire contract](docs/architecture/remote-ingest.md) |
| `throughline remote-ingest --fork --json` | 読み取り専用の分身 (fork) の席の差分を受け取る。本文に `sessionKind: "fork"`・`parentSessionId`・任意の `forkId` が要る。fork は自動の短期記憶に入らない (0.18.0 から) |
| `throughline turn-ingest --json` | hook を持たない host（BellTeam の `gemini-web`）の完了ターンを保存する。[契約](docs/architecture/turn-ingest.md) |
| `throughline remote-handoff-context --bot <id> --json` | Return this remote Bot's recent short-term memory using the existing silent 9,500-character renderer. Local memory is unchanged |
| `throughline captured --host <antigravity\|codex> --session <id> --json` | 読み取り専用。host自身の記録の中身がすべて保存済みかを答える（[保存の確認](#保存の確認)） |
| `throughline latest-session --project <absolute-path> --json` | 指定した1プロジェクトだけを対象に直近セッションIDを読み取る。既存DBをread-onlyで開き、記録がなければ`empty`を返す |
| `throughline grok-continue --session <id>` | handoff-context を初手 user 文にした対話 Grok 席を立てる。cwd は源の `project_path`。ready でなければ spawn しない。`--rules` なし。macOS Terminal のみ |
| `throughline trim --dry-run --host codex` | Codex same-thread trim の dry-run preview |
| `throughline trim --execute --host codex` | Codex 同 thread の scripted rollback + DB memory inject |
| `throughline doctor --session <id-prefix>` | 特定セッションの state/transcript ズレを診断 |
| `throughline status` | DB 統計表示 (sessions / skeletons / bodies / details) |
| `throughline --version` | インストール済みバージョンを表示 |

導入済みの版に `self-update` コマンドが無い場合は、初回だけ
`npm install --global throughline@latest` を実行し、続けて
`throughline self-update` を実行する。以後の更新は `throughline self-update` だけで完結する。

### 製品所有のruntime error収集

収集は既定OFFです。Throughline自身のCLIで有効化します。

```bash
throughline runtime-errors enable --json
throughline runtime-errors diagnostics --json
```

設定はmacOS/Linuxでは
`$XDG_CONFIG_HOME/throughline/runtime-errors.config.json`
（未設定時`~/.config/throughline/...`）、Windowsでは
`%LOCALAPPDATA%\throughline\runtime-errors.config.json`です。CLIはprivate権限で
`throughline.runtime_error_config.v1`を書きます。Throughlineはdotagents設定を読まず、
工場連携側は公開`runtime-errors ... --json`契約だけを利用します。

### runtime errorを自分の受け口へ送る（明示して有効にした時だけ）

Throughlineは、その端末で有効にしない限り何も送りません。宛先はpackageに入っていません。
自分で運用する受け口へ送る時は、本人だけが読めるcredential file
`{"url": "...", "key_id": "...", "secret": "..."}`を置いてから有効にします。

```bash
throughline runtime-errors report-enable --credential-file /absolute/path/credential.json --json
throughline runtime-errors report --json
throughline runtime-errors report-status --json
```

有効にすると、ClaudeとCodexのhook入口が、多くて1時間に1回、切り離した送信processを起こします。
未受領の記録がある時と、現在の版をまだ受領されていない時に通信します。後者では
記録0件でも版と時刻を送ります。同じ版の受領後は、未受領記録が無ければ通信しません。
hookは送信を待ちません。送るのはsnapshotの公開項目
（固定code・定型文・回数・時刻・版・解決記録）だけです。secretは送らず、本文へ
`HMAC-SHA256(secret, ts + "\n" + SHA-256(本文))`の署名を付けます。redirectは追いません。
受領済みにするのは、受け口が`200`・`accepted: true`・同じ`report_id`・正しい応答署名
`HMAC-SHA256(secret, report_id + "\n" + received_at)`を返した時だけです。送信設定は収集の設定の隣の
`runtime-errors.report.config.json`に持ち、credential fileは写さずその場で読みます。
macOS/Linuxでは、本人所有でgroup/otherに権限が無く、symlinkでないcredential fileだけを読みます。
詳細は[ADR 0025](docs/adr/0025-runtime-error-reporting.md)。

受け口の鍵を端末に置きたくない時は、credential fileを
`{"url": "...", "key_id": "...", "sign_command": ["/絶対path/signer", "arg"], "response_public_key": "<P-256公開鍵 PEMまたはbase64 SPKI>"}`
にできます。`ts + "\n" + SHA-256(本文)`を私有の一時ファイルへ書き、それを標準入力にして
`sign_command`をshellなしで実行し、標準出力のraw r||s（64 bytes）のbase64を署名として使います
（終了0のみ）。ackは、応答が`sig_alg: "ES256"`と、`report_id + "\n" + received_at`への署名を持ち、
`response_public_key`で検証できた時だけです。署名器が失敗した時は送らず記録を残します
（`signer_unavailable`）。[ADR 0076](docs/adr/0076-bughub-es256-report-signing.md)。

### ローカルlauncher向けread-only handoff context

通常handoffを実行せず、同一端末のlauncherからThroughline記憶だけを使う場合は次を呼ぶ:

```bash
throughline handoff-context --session codex:<thread-id> --json
throughline handoff-context --project /absolute/bot/project --json --disclosure silent
throughline handoff-context --project /absolute/bot/project --json --disclosure silent --sessions recent
```

`throughline.handoff_context.v1`は`schema`、`status`、`sessionId`、`context`だけを返す。
`--project`ではそのproject内で会話本文を持つ最新sessionを選び、存在しなければ`empty`を返す。
`--disclosure silent`は長期記憶を追加せずThroughlineの案内を消す。`context`はSessionStartと
同じ予算付き継承文脈である。

`--project`は既定で1つのsessionを読む（`--sessions latest`）。launcherがsessionを合流させず、
起動のたびに新しいsessionができる場合は`--sessions recent`を付ける
（[ADR 0034](docs/adr/0034-project-recent-sessions-context.md)）。最新のsessionは今までと同じ形で
先頭に置き、`sessionId`もそのsessionを指す。そのターンが全部入って予算が余った時だけ、同じprojectの
それより前のsessionを新しい順に、ターン単位で足す。過去の会話は別の節にまとめ、会話ごとに日時・
ターン数・session idを見出しに出し、次のユーザー入力をその会話への返事として扱わないよう案内する。
入らなかったsessionは5件まで、`throughline recall --l2 --session <id> --before <ISO> --last <N>`を
付けた一覧にする。全体は同じ9,500字枠に収める。この時だけJSONに`sessions`が加わり、文脈に載せた
sessionごとに`sessionId`、`role`（`current` / `past`）、`firstTurnAt`、`lastTurnAt`、`turns`、
`includedTurns`（一覧にだけ載せたsessionは0）を返す。`context`は、既定の`context`そのままか、その後ろに
過去の会話の節を足したものになり、最新のsessionの部分が減ることは無い。sessionが1つのprojectでは、
`--sessions recent`の有無で`context`は変わらない。`--sessions`は`--session`と一緒には使えない。

`--session`で使える任意の`--supplement-file <path>`には
`throughline.handoff_supplement.v1`、源sessionと同じ`projectPath`、`title`と`content`からなる
`sections`を指定する。任意の`handoffDisclosure`は`visible`（既定）または`silent`を受け取る。
補足は会話記憶と同じ9,500字枠へ入り、別projectの補足は拒否する。
DB作成・migration・baton消費・session merge・
`sessions.merged_into`変更・L1/L2/L3 rowの所属変更は行わない。AItermは任意の
別harness portable forkでこの境界を使う。Observer feedはcompleted-turn projectionであり代替ではない。

スラッシュコマンド (Claude Code 内でユーザーが叩く):

| コマンド | 役割 |
| --- | --- |
| `/tl` | 前任を確定指名する引き継ぎバトンを書き込む（新規chat・再起動・Claude Desktopの`/clear`前に使う）。Grokではbaton成功後に`grok-continue`も起動する |
| `/sc-detail <時刻>` | 過去ターンの L2 本文と L3 ツール I/O を取得 |

> 組み込み `/clear` は実測したクライアントのUserPromptSubmitには届きません。
> VS Codeは別経路の`source='clear'` auto pathで再開します。Claude Desktopは
> `/clear`前の`/tl`が必要です。`THROUGHLINE_DISABLE_AUTO_HANDOFF=1`はVS Codeの
> auto pathだけを止め、`/tl` batonは止めません。

---

## 保存の確認

`throughline captured --host <antigravity|codex> --session <hostの会話ID> --json` は、host自身の記録の中身がすべてDBに保存されているかを答える。取り込みと同じ解析で記録を読み直し、行ごとに比べる。何も書き込まない。

| `captured` | 意味 |
| --- | --- |
| `yes` | 記録の全部が保存されている（発言と道具の入力は同じ文。道具の出力は端末の制御文字などを除いた形で比べる） |
| `partial` | 終わったターンはすべて保存されているが、取り込みの対象外のターン（発言か道具の呼び出しがある）が残る |
| `no` | 会話がDBに無い、ターンが欠けているか違う、道具の入出力が欠けている |
| `not_applicable` | DBに無く、Throughline自身の要約の実行・subagent・中身の無い会話だと分かる |
| `unknown` | 記録が無い・読めない・確認中に変わった、またはDBが使えない |

出力は件数だけで、会話の文は含まない。どの答えでも終了0、引数が不正なら終了1（stderrに `E_CAPTURED_ARGS`）。記録を削除する側は、削除の直前にもう一度確認する。理由の一覧と出力の形は[英語版のCapture check](README.md#capture-check)を参照。

1回の時間（Linuxサーバー、記録済みのAntigravity 768件・Codex 3,267件）: Antigravityは中央値0.01秒未満、最大の会話（step出力208 MB）で2.0秒。Codexは中央値0.05秒、最大の記録（187 MB）で1.3秒。

## 複数projectのobserver確認

`throughline observer-check --json` はstdinのUTF-8 JSONをEOFまで読み、1回のJSONで完了sourceの変化を返します。[v1 schema](docs/observer-check.schema.json)と[所有・取消契約](docs/architecture/observer-check.md)を参照してください。確認値とobserver-readの消費cursorは独立しています。

requestは `throughline.observer_check_request.v1`、`projects`は順序付き1〜256件の`{id, projectPath, after}`。符号化後1MiB以内、idはUTF-8で1〜128 bytes、一意、絶対pathは1〜4096 bytes、afterはnull又は1〜512 bytesです。未知field/重複id/上限超過はsource処理前に全体拒否します。consumerは件数と符号化bytesの両方で分割し、対象0件なら起動しません。

結果は `throughline.observer_check_result.v1` / `status:complete`、入力と同じid/順序/件数です。changed/unchangedは512 ASCII bytes以内の不透明確認値、resync_required/errorはnull。個別errorは固定`E_OBSERVER_CHECK_SOURCE`を持ち、全件返せればexit0です。全体ARGS/INTERNAL/CANCELLEDはstdout空・固定schema/status/codeのstderr1行・exit1。確認値は消費cursorや本文保存の証拠とは別です。

pendingを先行readして同巡checkから除外し、read全page/回答append/state保存後だけcheck時の確認値を採用します。check resyncでread cursorを消さず、取消/欠損/結果不明なら旧値を保ちます。取消はrequest単位で、前の成功chunkを取り消しません。製品DB作成/移行/書込・vendor/子CLI起動はありません。同期read中の即時取消、強制終了finally、pipe切断時の完全応答は保証しません。

## 動作要件

- **Node.js 22.13 以上** (組み込み `node:sqlite` モジュール使用、ネイティブビルド不要)
- **Claude Code** (`SessionStart`, `Stop`, `UserPromptSubmit` hooks 対応版)
- L1要約には、使っているhostのCLIのログインが必要（無い時はL2全文を残す）。APIキーは不要
- 対応 OS: **Windows / macOS / Linux**
- Windowsでnpm版Codexを起動する場合は **PowerShell 7**（`pwsh.exe`）がPATHに必要。

SQLiteにはNode組み込みの `node:sqlite` を使います。ランタイム依存は、自動継続の配送用
`aiterm-steer-delivery` と、WindowsのClaude端末用の任意依存 `node-pty` です。
必要な版は `package.json` を正本とします。

---

## 設計ドキュメント

- [`docs/01_l1_l2_l3_redesign.md`](docs/01_l1_l2_l3_redesign.md) — L1/L2/L3 差分階層モデルの **設計仕様書** (schema v4 ベース + v5 L3 分類拡張)。記憶階層化ルールの正典
- [`docs/02_clear_auto_handoff_plan.md`](docs/02_clear_auto_handoff_plan.md) — 現行の `/clear` / `/tl` handoff契約
- [`docs/08_codex_dual_support.md`](docs/08_codex_dual_support.md) — Claude 主軸を維持したまま Codex 対応を足すための architecture brief
- [`docs/09_rollback_context_trim_insight.md`](docs/09_rollback_context_trim_insight.md) — rollback / trim 設計 insight。復元 memory を current work として読ませる制約も記録
- [`docs/adr/0021-grok-host-capture.md`](docs/adr/0021-grok-host-capture.md) — Grok first-class host と `/tl` → `grok-continue` の現行契約
- [`docs/adr/0022-cursor-host-capture.md`](docs/adr/0022-cursor-host-capture.md) — Cursor first-class host の現行契約
- [`docs/04_public_release_plan.md`](docs/04_public_release_plan.md) — 公開配布化プラン、§ 0 フォールバック禁止ルール、バージョン別実装ステータス
- [`docs/archive/12_desktop_clear_handoff_plan.md`](docs/archive/12_desktop_clear_handoff_plan.md) — Claude Desktopの対照実測・NO-GO判断・backfill受入の履歴
- [`docs/00_overview.md`](docs/00_overview.md) — current/history/evidenceの地図と文書寿命規則
- [`CHANGELOG.md`](CHANGELOG.md) — リリース履歴
- [`docs/archive/`](docs/archive/) — 完了済み計画と置換済み設計。履歴確認時だけ参照

---

## ライセンス

MIT — [LICENSE](LICENSE) 参照。
