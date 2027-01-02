# projections

Reads the stored memory and returns it as handoff records, recall, observer and context answers.

- Owner: リヴァリン (bot-220e0f1b)
- Public contract: `handoff-context`, `handoff-preview`, `latest-session`, `recall`, `detail`, `remote-context`, `auditor-context`, `caveat-context`, `room-context`, `observer-read`, `observer-wait`, `observer-check`
- Ports: `p_handoff_record`, `p_resume_context`, `p_detail`, `p_handoff_context_cli`, `p_handoff_preview_cli`, `p_latest_session_cli`, `p_recall_cli`, `p_remote_context_cli`, `p_auditor_context`, `p_caveat_context`, `p_room_context`, `p_observer_read_cli`, `p_observer_wait_cli`, `p_observer_check_cli`
- Diagrams: [module.c4](module.c4)
- State machines: `src/observer-wait.machine.json`
