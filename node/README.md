# wiztree-mcp

MCP server that drives WizTree (CLI export) and indexes the result into SQLite, so an LLM gets both a quick ranked report
and instant follow-up queries (drill-down, search, duplicates, diffs) without rescanning.

Requires WizTree 4.x and Node >= 22.5 (built-in `node:sqlite`).
WizTree is found via `WIZTREE_PATH` (full path to WizTree64.exe), the installer's registry entry, standard folders, then PATH.

## Connect

    node src\index.mjs --config claude        # also: claude-code | cursor | vscode | codex | json

prints a ready-to-merge snippet with the real paths. Or: `claude mcp add wiztree -- node <path>\src\index.mjs`

## Modes

- stdio (default): all tools.
- `--http [--port 57421]`: Streamable HTTP at `http://127.0.0.1:<port>/mcp`. Loopback only, Host/Origin checked,
  **read-only by default** (no delete / elevation / GUI tools); add `--allow-write` to expose them.
- `--read-only` or `WIZTREE_READONLY=1`: omit every tool that changes anything.

## Tools

Scanning: `wiztree_scan` (drive, folder or UNC share; returns totals + ranked report; long scans return a job),
`wiztree_scan_status`, `wiztree_cancel_scan`, `wiztree_scans`.
Querying: `_stats`, `_top`, `_tree`, `_search`, `_extensions`, `_age`, `_duplicates` (SHA-256 verified), `_diff`,
`_cleanup_advisor`, `_treemap`, `_drives`, `_elevation_status`.
Changing things (not in read-only mode): `_forget_scan`, `_open_gui`, `_setup_elevation`, `_delete` (Recycle Bin only,
dry-run by default, protected paths refused).

## Admin scans

Default: `/admin=1`, one UAC prompt per scan. Opt in to silent admin scans with `wiztree_setup_elevation` (one UAC prompt):
installs scheduled task `WizTreeMCP` (Highest privileges) and admin-only-writable files in `C:\ProgramData\wiztree-mcp`.
Re-run it after upgrading this server to refresh the installed runner. `remove=true` uninstalls.

Scans live in `%USERPROFILE%\.wiztree-mcp\scans`. Tests: `node test/smoke.mjs <folder>`, `node test/merge.mjs`.
