# Role-aware subagent tool surface

Codex sends the same connector declarations to a child agent unless the router
removes them before forwarding the turn. That makes the fixed child bootstrap
large even when the task needs only shell, patch, test, and search tools.

The router now applies a content-free tool filter only when request metadata
marks the caller as a subagent. A parent conversation, including Codex Work,
keeps its complete tool surface.

## Default policy

The built-in policy removes these complete namespaces from subagent requests:

- `mcp__codex_apps__gmail`
- `mcp__codex_apps__trello`
- `mcp__codex_apps__sites`

A namespace stays present when the current transcript or forced tool choice
already references one of its tools. This keeps a later turn consistent with
tool calls that were sent before the policy changed.

## Role overrides

Set `CODEX_ROUTER_SUBAGENT_TOOL_DENY_BY_ROLE` in the router service
environment to replace the built-in list for named roles:

```json
{
  "default": [
    "mcp__codex_apps__gmail",
    "mcp__codex_apps__trello",
    "mcp__codex_apps__sites"
  ],
  "email": ["mcp__codex_apps__trello"],
  "research": []
}
```

The role comes from the spawned thread's
`source.subagent.thread_spawn.agent_role`. An unknown role uses the built-in
default list. `*` can supply a fallback environment policy. An explicitly empty
array disables filtering for that role.

Malformed JSON, unsafe role names, and malformed namespace names are ignored.
If no valid entries remain, the built-in default remains active rather than
turning the filter off accidentally.

## Measurement

Filtered requests record `subagentToolFilter` in `usage-events.jsonl`:

```json
{
  "version": 1,
  "role": "default",
  "source": "default",
  "removedDeclarations": 3,
  "removedNamespaces": ["mcp__codex_apps__gmail", "..."],
  "beforeBytes": 221538,
  "afterBytes": 90181,
  "savedBytes": 131357
}
```

Only validated labels and byte counts are persisted. Tool descriptions,
schemas, arguments, request bodies, headers, and credentials are excluded.

The running service loads this setting at startup. After changing code or the
environment, restart it with:

```bash
systemctl --user restart codex-router
```
