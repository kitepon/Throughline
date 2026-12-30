# ADR 0088: Grok の1つの出来事は、先に取った process だけが処理する

日付: 2026-12-30

## Context

`install` は同じ3つの hook を `~/.claude/settings.json`（`throughline <command>`）と
`~/.grok/hooks/throughline.json`（node と `bin/throughline.mjs` の絶対 path）の両方へ書く。
Grok は Claude の設定も読み（`[compat.claude] hooks`、既定で有効）、命令の文字列が同じ時だけ1つにまとめる。
2つは綴りが違うので両方動き、`/tl` 1回で後継の窓が2つ開いた。

Grok は hook の `async` を受け付けず、起動のたびに読み込みエラーを表示していた。

## Decision

1. Grok の Stop entry から `async` を外す。Grok はもともと前面で実行していた。命令は変えない。
2. `session-start`・`prompt-submit`・`process-turn` は、payload を読んだ直後、何かを書く前に、出来事を取る。
3. 取った印は `dataRoot()/grok-events/`（0700）の空 file（0600）。`wx` で作る。名前は
   `[sessionId, hookEventName, promptId ?? null, timestamp]` の JSON の SHA-256。
   Grok は1回の配送につきこの4つを1度だけ決めるので、両方の entry が同じ名前になる。
4. `session_start` を取った process は、24時間より古い印を消す。

出来事を飛ばせるのは、別の process がその出来事を取った時だけ。登録されている entry があるだけでは飛ばさない。

## 却下した案

- `~/.grok/hooks/throughline.json` に `--host grok` の命令が登録されていれば Claude 側が飛ばす。
  Grok は hook file を session 開始時に読むので、disk の中身は動いている session の登録を表さない。
  更新中に開いていた session は全部の出来事を飛ばして何も保存しなくなる。命令が起動できない時や、
  利用者が `/hooks` でその行を止めた時も同じ。
- 2つの file の命令を同じ文字列にする。Claude の形は `PATH` に依存し、Windows の Grok の形は `& ` が要る。
- `grok-continue` の時間窓 lock。二重実行を隠し、意図した2回目の `/tl` を止め得る。
- 利用者の Grok 設定に `[compat.claude] hooks = false` を書く。利用者の他の Claude hook も止まる。
- `GROK_HOOK_NAME` を読む。`settings:` の接頭辞は公開の契約ではない。

## Consequences

- `timestamp` を名前に入れるので、他の hook が Stop を止めて同じ `promptId` で Stop がもう一度出ても処理する。
- 印を取った process が失敗しても、もう一方は引き継がない。失った Stop は次の Stop が transcript を読み直して
  保存し、失った `/tl` は利用者が打ち直す。
- 2つの entry が違う版の Throughline を起動し、片方がこの変更より古い間は、今まで通り2回動く。戻した後も同じ。
- 印を作れない時（folder に書けない、disk が一杯）は、今まで通り処理する。
- 印は派生物なので `storage export` は写さない。
