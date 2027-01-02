# capture

Captures conversation turns from every host, summarises them and stores remote transcripts.

- Owner: リヴァリン (bot-220e0f1b)
- Public contract: `process-turn`, `turn-ingest`, `codex-hook`, `codex-capture`, `codex-summarize`, `l1-worker`
- Ports: `p_transcript`, `p_codex_capture`, `p_codex_threads`, `p_codex_usage`, `p_l1_summary`, `p_l3_summary`, `p_receipts`, `p_turn_processor`, `p_remote_ingest`, `p_body_digest`, `p_token_estimator`, `p_turn_start`, `p_turn_backfill`, `p_recursion_guard`, `p_l1_worker_cli`, `p_codex_hook_cli`, `p_codex_capture_cli`, `p_codex_summarize_cli`, `p_turn_ingest`, `p_spike_writer`
- Diagrams: [module.c4](module.c4)
- State machines: `src/l1-backend-recovery.machine.json`, `src/cli/l1-worker-lock.machine.json`
