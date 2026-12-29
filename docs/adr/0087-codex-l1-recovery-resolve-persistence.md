# ADR 0087: L1 backend の復帰は、解決を保存できるまで覚えておく

日付: 2026-12-30

## Context

Windows で、要約の backend が復帰しても `L1_SUMMARIZER_BACKEND_UNRECOVERED` が未解決のまま残ることがあった
（CI run 52555681776、windows の1回目）。原因は2つ。

1. `noteL1BackendSuccess` が、解決を保存する前に回復 file を消し、呼び出し元は `store_unavailable` を見ていなかった。
2. 既存の store の更新は `pwsh.exe` を4〜6回順に起動するのに、観測子 process の期限は5秒（context 付き10秒）だった。

## Decision

ADR 0041 の6を、次に置き換える。

1. 数えていた記録の解決は、保存できた（`recorded`）か、収集が無効（`disabled`）の時だけ、回復 file を消す。
   それ以外は `first_failure_at: null`、`reported: true` で残し、次の成功でやり直す。schema 名と4項目は変えない。
2. その間の失敗は、そこから新しい24時間として数える。
3. runtime error store の Windows ACL は、並行の境界が無い操作だけを1回の PowerShell にまとめる。
   `storePath` の検証は、今までどおり `BEGIN IMMEDIATE` の後に行う。
   適用の `Set-Acl` は `-ErrorAction Continue` のままにし、`$acl` を空にしてから読み戻した結果で合否を決める。
   非昇格の account では、保護済みの対象への適用し直しが `SeSecurityPrivilege` の非終了エラーを出すため
   （CI run 52572934855）。
4. Windows の観測子 process の期限は15秒。POSIX は変えない。

## Consequences

- 解決待ちの file は、次に要約が成功するか、収集を無効にした後の成功で消える。解決は、解決済みや記録なしでも成功する。
- context 付きの記録は、全部の temp に ACL を適用してから rename する。ACL の失敗は、前の file を全部残す。
- 他の Windows ACL の呼び出し元は変えない。
