# storage

Owns throughline.db: schema, session labels, memory merge, batons and storage pruning.

- Owner: リヴァリン (bot-220e0f1b)
- Public contract: `throughline storage`, `throughline migrate`
- Ports: `p_db`, `p_session_kind`, `p_session_merger`, `p_baton`, `p_pending_handoff`, `p_prune_watermark`, `p_storage_cli`, `p_migrate_cli`
- Diagrams: [module.c4](module.c4)
- State machines: `src/storage-prune.machine.json`, `src/storage-prune-watermark.machine.json`, `src/baton.machine.json`, `src/session-kind.machine.json`
