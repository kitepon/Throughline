# continuation

Carries a conversation into a new session: first prompt handoff and automatic continuation.

- Owner: リヴァリン (bot-220e0f1b)
- Public contract: `session-start`, `prompt-submit`, Claude and Codex hooks, `auto-handoff`, `grok-continue`
- Ports: `p_session_start`, `p_prompt_submit`, `p_handoff_executor`, `p_claude_auto`, `p_claude_auto_config`, `p_claude_pre_compact`, `p_claude_pre_tool_use`, `p_claude_forward`, `p_claude_forward_wait`, `p_codex_auto`, `p_auto_handoff_cli`, `p_grok_continue_cli`, `p_grok_history_inject`
- Diagrams: [module.c4](module.c4)
- State machines: `src/claude-auto-handoff.machine.json`, `src/codex-auto-handoff.machine.json`
