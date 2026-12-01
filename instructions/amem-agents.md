## Memory

- Project memory and work lists come from the `amem` MCP server (amem_search, amem_work_state_read). Query it before non-trivial work when prior project context may affect the result, and treat what it returns as a lead to verify against the current workspace.
- Permanent and external knowledge comes from the vault under the workspace Vault-First policy. Promote a durable note to the vault with the workspace vault skills, never by writing a memory file.
- Session capture is automatic where the agent has hooks, and `amem ingest <agent>` covers the rest. Do not duplicate it into separate memory files unless explicitly requested.
