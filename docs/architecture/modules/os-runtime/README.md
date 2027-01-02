# os-runtime

Talks to the operating system: paths, private files, processes, terminals, Windows ACL and package update, logs.

- Owner: リヴァリン (bot-220e0f1b)
- Public contract: No CLI; other modules use its ports.
- Ports: `p_storage_roots`, `p_host_homes`, `p_project_path`, `p_private_fs`, `p_process_spawn`, `p_windows_acl`, `p_windows_update`, `p_terminals`, `p_logging`, `p_jsonl_lines`, `p_env_constants`, `p_flat_machine`, `p_terminal_size`, `p_decision_log`, `p_app_paths`, `p_codex_runtime`, `p_open_url`, `p_shell`, `p_powershell_quote`, `p_resolve_program`
- Diagrams: [module.c4](module.c4)
- State machines: `src/os/windows-package-update.machine.json`, `src/os/windows-update-lock.machine.json`
