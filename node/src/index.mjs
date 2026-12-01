#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { fmtSize, parseSize, normPath, SCANS_DIR } from './util.mjs';
import { listScans, resolveScan, openScan, deleteScan } from './store.mjs';
import { scanAndIndex, findWizTree, isElevated, taskInstalled, setupElevation, removeElevation } from './wiztree.mjs';
import * as Q from './queries.mjs';

const SELF = fileURLToPath(import.meta.url);
const json = (o) => ({ content: [{ type: 'text', text: JSON.stringify(o, null, 2) }] });
const fail = (e) => ({ isError: true, content: [{ type: 'text', text: `Error: ${e?.message || e}` }] });
const wrap = (fn) => async (args) => { try { return await fn(args); } catch (e) { return fail(e); } };

const size = z.union([z.number(), z.string()]).optional();
const scanId = z.string().optional().describe('Scan id from wiztree_scans. Defaults to the newest scan covering `path` (or the newest scan).');
const pathArg = z.string().optional().describe('Restrict to this folder (subtree). Defaults to the whole scan.');
const RO = { readOnlyHint: true, openWorldHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
const useScan = (id, p) => resolveScan(id, p);

// ---------- scan jobs (module level: shared by every server instance, e.g. per HTTP request) ----------
const jobs = new Map();

/** The quick answer to "what's using space here": ranked top files, largest immediate subfolders, file types. */
function rankedReport(h, rankBy = 'allocated', limit = 10) {
  const sort_by = rankBy === 'size' ? 'size' : 'allocated';
  return {
    ranked_by: sort_by,
    largest_files: Q.top(h, { kind: 'files', limit, sort_by }),
    largest_subfolders: Q.top(h, { kind: 'folders', limit, sort_by, min_depth: 1, max_depth: 1 }),
    file_types: Q.extensions(h, { limit }),
  };
}

async function reportJob(job, waitSeconds = 45) {
  if (job.state === 'running') await Promise.race([job.promise, new Promise((r) => setTimeout(r, Math.max(0, waitSeconds) * 1000))]);
  const elapsed = Math.round((Date.now() - job.started) / 1000);
  if (job.state === 'running') return json({ status: 'running', job: job.id, path: job.path, elapsed_seconds: elapsed, next: 'Call wiztree_scan_status with this job id to keep waiting (or wiztree_cancel_scan). If the scan is waiting on a UAC prompt, the user must approve it.' });
  if (job.state === 'cancelled') return json({ status: 'cancelled', job: job.id, path: job.path });
  if (job.state === 'failed') return fail(new Error(job.error));
  const r = job.result, h = openScan(r.id);
  return json({ status: 'done', scan_id: r.id, entries_indexed: r.rows, wiztree_mode: r.mode, seconds: +r.seconds.toFixed(1), summary: Q.stats(h), report: rankedReport(h, job.rankBy, job.limit) });
}

function listDrives() {
  const types = { 0: 'unknown', 1: 'no root', 2: 'removable', 3: 'fixed', 4: 'network', 5: 'optical', 6: 'ram disk' };
  const info = new Map();
  const r = spawnSync('powershell', ['-NoProfile', '-Command', 'Get-CimInstance Win32_LogicalDisk | Select-Object DeviceID,DriveType,VolumeName,FileSystem,ProviderName | ConvertTo-Json -Compress'], { encoding: 'utf8' });
  try { const v = JSON.parse(r.stdout); for (const d of Array.isArray(v) ? v : [v]) info.set(d.DeviceID, d); } catch { /* fall back to statfs only */ }
  const out = [];
  for (let c = 65; c <= 90; c++) {
    const letter = String.fromCharCode(c) + ':', root = letter + '\\';
    const meta = info.get(letter);
    const entry = { drive: root, type: types[meta?.DriveType] ?? 'unknown', ...(meta?.VolumeName ? { label: meta.VolumeName } : {}), ...(meta?.FileSystem ? { filesystem: meta.FileSystem } : {}), ...(meta?.ProviderName ? { share: meta.ProviderName } : {}) };
    try { const s = fs.statfsSync(root); const total = s.blocks * s.bsize, free = s.bavail * s.bsize; Object.assign(entry, { total: fmtSize(total), used: fmtSize(total - free), free: fmtSize(free), pct_used: +(100 * (total - free) / total).toFixed(1) }); out.push(entry); } catch { if (meta) out.push({ ...entry, note: 'not accessible' }); }
  }
  return out;
}

const PROTECTED = [/^[A-Za-z]:\\?$/, /^[A-Za-z]:\\Windows(\\|$)/i, /^[A-Za-z]:\\Program Files( \(x86\))?(\\|$)/i, /^[A-Za-z]:\\ProgramData$/i,
  /^[A-Za-z]:\\Users$/i, /^[A-Za-z]:\\Users\\[^\\]+$/i, /^[A-Za-z]:\\\$Recycle\.Bin/i, /^[A-Za-z]:\\System Volume Information/i, /^[A-Za-z]:\\Recovery/i, /^[A-Za-z]:\\Boot/i,
  /^\\\\[^\\]+\\[^\\]+$/];

export function buildServer({ readOnly = false } = {}) {
  const server = new McpServer({ name: 'wiztree', version: '1.1.0' });

  // ---------- scanning ----------
  server.registerTool('wiztree_scan', {
    title: 'Scan a drive, folder or UNC share with WizTree',
    description: 'Runs WizTree on a drive, folder or accessible UNC share and indexes the full result (every file and folder, sizes, allocated sizes, timestamps, attributes) into a local database, then returns totals plus a ranked report (largest files, largest immediate subfolders, file types). The other wiztree_* tools query that index instantly, so drilling down needs no rescan. Admin mode reads the NTFS MFT directly (seconds for a whole drive). By default it asks for admin: if wiztree_setup_elevation was run it is silent, otherwise Windows shows ONE UAC prompt per scan that the user must approve. Long scans return a job id; poll with wiztree_scan_status.',
    inputSchema: {
      path: z.string().describe('Drive ("C:"), absolute folder path, or UNC share'),
      admin: z.boolean().default(true).describe('Use admin/MFT scanning. false = slower normal scan, no UAC.'),
      rank_by: z.enum(['allocated', 'size']).default('allocated').describe('"allocated" = disk space used, "size" = logical file length'),
      limit: z.number().min(1).max(100).default(10).describe('Results per ranking in the report'),
      treemap: z.boolean().default(true).describe('Also render a treemap PNG (see wiztree_treemap)'),
      reuse_if_newer_than_minutes: z.number().default(0).describe('If a scan of the same path exists that is newer than this, return it instead of rescanning'),
      timeout_minutes: z.number().default(60),
      wait_seconds: z.number().min(0).max(300).default(45).describe('How long to wait before returning a job id for a long-running scan'),
    },
    annotations: WRITE,
  }, wrap(async (a) => {
    const p = normPath(a.path);
    if (a.reuse_if_newer_than_minutes > 0) {
      const hit = listScans().find((s) => s.root?.toLowerCase() === p.toLowerCase() && Date.now() - Date.parse(s.created) < a.reuse_if_newer_than_minutes * 60000);
      if (hit) { const h = openScan(hit.id); return json({ reused: true, scan_id: hit.id, summary: Q.stats(h), report: rankedReport(h, a.rank_by, a.limit) }); }
    }
    // Repeating an active scan of the same path/metric/limit joins it instead of starting another.
    const active = [...jobs.values()].find((j) => j.state === 'running' && j.path.toLowerCase() === p.toLowerCase() && j.rankBy === a.rank_by && j.limit === a.limit && j.admin === a.admin);
    if (active) return reportJob(active, a.wait_seconds);
    const ctl = { cancelled: false };
    const job = { id: 'j' + Date.now().toString(36), path: p, started: Date.now(), state: 'running', rankBy: a.rank_by, limit: a.limit, admin: a.admin, ctl };
    job.promise = scanAndIndex({ scanPath: p, mode: a.admin ? 'auto' : 'nonadmin', treemap: a.treemap, timeoutMs: a.timeout_minutes * 60000, ctl })
      .then((r) => { job.state = 'done'; job.result = r; }, (e) => { job.state = ctl.cancelled ? 'cancelled' : 'failed'; job.error = e.message; });
    jobs.set(job.id, job);
    while (jobs.size > 16) { const old = [...jobs.values()].find((j) => j.state !== 'running'); if (!old) break; jobs.delete(old.id); }
    return reportJob(job, a.wait_seconds);
  }));

  server.registerTool('wiztree_scan_status', {
    title: 'Check/await a running scan',
    description: 'Waits up to wait_seconds for a scan started by wiztree_scan and returns its result when finished.',
    inputSchema: { job: z.string(), wait_seconds: z.number().min(0).max(300).default(45) }, annotations: RO,
  }, wrap(async ({ job, wait_seconds }) => {
    const j = jobs.get(job);
    if (!j) throw new Error(`Unknown job ${job}. Known jobs: ${[...jobs.keys()].join(', ') || 'none'}`);
    return reportJob(j, wait_seconds);
  }));

  server.registerTool('wiztree_cancel_scan', {
    title: 'Cancel a running scan',
    description: 'Stops a running scan started by wiztree_scan. (A scan already launched through a UAC prompt cannot be killed from here, but its result is discarded.)',
    inputSchema: { job: z.string() }, annotations: WRITE,
  }, wrap(async ({ job }) => {
    const j = jobs.get(job);
    if (!j) throw new Error(`Unknown job ${job}`);
    if (j.state !== 'running') return json({ job, status: j.state, note: 'Nothing to cancel.' });
    j.ctl.cancelled = true; j.ctl.kill?.();
    await Promise.race([j.promise, new Promise((r) => setTimeout(r, 5000))]);
    return json({ job, status: j.state });
  }));

  server.registerTool('wiztree_scans', { title: 'List stored scans', description: 'Lists scans held in the local index, newest first.', inputSchema: {}, annotations: RO },
    wrap(async () => json(listScans())));

  server.registerTool('wiztree_stats', {
    title: 'Scan overview', description: 'Totals, allocated-vs-size, link/hidden counts, date range and largest file for a scan.',
    inputSchema: { scan: scanId }, annotations: RO,
  }, wrap(async ({ scan }) => json(Q.stats(useScan(scan)))));

  server.registerTool('wiztree_top', {
    title: 'Largest files/folders', description: 'Top-N largest files and/or folders, with filters (subtree, extension, size, modified date, depth). min_depth/max_depth are relative to `path`; use min_depth=1,max_depth=1 to list only direct children rather than every nested ancestor.',
    inputSchema: {
      scan: scanId, path: pathArg, kind: z.enum(['files', 'folders', 'both']).default('files'),
      limit: z.number().default(25), min_size: size, max_size: size, ext: z.array(z.string()).optional(),
      modified_before: z.string().optional().describe('ISO date/time'), modified_after: z.string().optional(),
      min_depth: z.number().optional(), max_depth: z.number().optional(),
      sort_by: z.enum(['size', 'allocated', 'modified', 'files']).default('size'), ascending: z.boolean().default(false),
    }, annotations: RO,
  }, wrap(async (a) => json(Q.top(useScan(a.scan, a.path), { ...a, min_size: parseSize(a.min_size), max_size: parseSize(a.max_size) }))));

  server.registerTool('wiztree_tree', {
    title: 'Drill into a folder', description: 'Folder tree view: children of a folder sorted by size with % of parent, expandable up to 5 levels. This is the "where did the space go" drill-down.',
    inputSchema: { scan: scanId, path: pathArg, depth: z.number().default(1).describe('Levels to expand (1-5)'), limit_per_level: z.number().default(15) },
    annotations: RO,
  }, wrap(async (a) => json(Q.tree(useScan(a.scan, a.path), a))));

  server.registerTool('wiztree_search', {
    title: 'Search the scan', description: 'Find files/folders by name (contains / glob / regex), path regex, extension, size, modified date and attributes (hidden, system, reparse, compressed, encrypted, sparse, ...). Reports total match count and size plus the top results.',
    inputSchema: {
      scan: scanId, path: pathArg, kind: z.enum(['files', 'folders', 'both']).default('both'),
      name_contains: z.string().optional(), name_glob: z.string().optional().describe('e.g. *.log or report_??.pdf'),
      name_regex: z.string().optional(), path_regex: z.string().optional(), ext: z.array(z.string()).optional(),
      min_size: size, max_size: size, modified_before: z.string().optional(), modified_after: z.string().optional(),
      has_attributes: z.array(z.string()).optional(), sort_by: z.enum(['size', 'modified', 'oldest', 'path']).default('size'), limit: z.number().default(50),
    }, annotations: RO,
  }, wrap(async (a) => json(Q.search(useScan(a.scan, a.path), { ...a, min_size: parseSize(a.min_size), max_size: parseSize(a.max_size) }))));

  server.registerTool('wiztree_extensions', {
    title: 'Space by file type', description: 'Breakdown of space by file extension (count, size, % of total, allocated, largest file). Extensions are grouped case-insensitively by last extension; an empty extension covers files like README and .env.',
    inputSchema: { scan: scanId, path: pathArg, limit: z.number().default(30) }, annotations: RO,
  }, wrap(async (a) => json(Q.extensions(useScan(a.scan, a.path), a))));

  server.registerTool('wiztree_age', {
    title: 'Space by age', description: 'Breakdown of file space by last-modified age bucket - how much is stale.',
    inputSchema: { scan: scanId, path: pathArg }, annotations: RO,
  }, wrap(async (a) => json(Q.age(useScan(a.scan, a.path), a))));

  server.registerTool('wiztree_duplicates', {
    title: 'Find duplicate files', description: 'Finds duplicate files. verify=false groups by size (fast, UNVERIFIED). verify=true reads the files and confirms identical content with SHA-256 (partial hash first, then full), within a byte budget.',
    inputSchema: {
      scan: scanId, path: pathArg, min_size: size.describe('default 1MB'), require_same_name: z.boolean().default(false),
      verify: z.boolean().default(true), max_groups: z.number().default(20), max_hash_bytes: size.describe('read budget, default 4GB'),
    }, annotations: RO,
  }, wrap(async (a) => json(await Q.duplicates(useScan(a.scan, a.path), { ...a, min_size: parseSize(a.min_size), max_hash_bytes: parseSize(a.max_hash_bytes) }))));

  server.registerTool('wiztree_diff', {
    title: 'Compare two scans', description: 'What grew, shrank, appeared or disappeared between two scans of the same area. Great for "what filled my disk since last week".',
    inputSchema: {
      old_scan: z.string(), new_scan: z.string().optional().describe('Defaults to newest'), path: pathArg,
      kind: z.enum(['folders', 'files']).default('folders'), max_depth: z.number().optional(), limit: z.number().default(25),
    }, annotations: RO,
  }, wrap(async (a) => json(Q.diff(openScan(a.old_scan), a.new_scan ? openScan(a.new_scan) : resolveScan(undefined, a.path), a))));

  server.registerTool('wiztree_cleanup_advisor', {
    title: 'Reclaimable space advisor', description: 'Looks through the index for well-known reclaimable space (node_modules, caches, temp, Windows Update cache, crash dumps, big installers in Downloads, old Windows, VM disks...) with a risk label per category. Read-only: it never deletes.',
    inputSchema: { scan: scanId, path: pathArg }, annotations: RO,
  }, wrap(async (a) => json(Q.cleanup(useScan(a.scan, a.path), a))));

  server.registerTool('wiztree_treemap', {
    title: 'Treemap image', description: 'Returns the WizTree treemap PNG captured during the scan.',
    inputSchema: { scan: scanId }, annotations: RO,
  }, wrap(async ({ scan }) => {
    const h = useScan(scan);
    const png = path.join(SCANS_DIR, `${h.id}.png`);
    if (!fs.existsSync(png)) throw new Error('This scan has no treemap image (scan with treemap=true).');
    return { content: [{ type: 'image', data: fs.readFileSync(png).toString('base64'), mimeType: 'image/png' }, { type: 'text', text: `Treemap for ${h.meta.root}` }] };
  }));

  server.registerTool('wiztree_drives', {
    title: 'List drives', description: 'Lists Windows drive letters with type (fixed, removable, network...), label, filesystem and total / used / free space.',
    inputSchema: {}, annotations: RO,
  }, wrap(async () => json(listDrives())));

  server.registerTool('wiztree_elevation_status', {
    title: 'Admin/elevation status', description: 'Reports the WizTree executable in use, whether this server is elevated, whether the silent elevated task is installed, and the server mode.',
    inputSchema: {}, annotations: RO,
  }, wrap(async () => json({ wiztree: findWizTree(), process_is_elevated: isElevated(), silent_elevated_task_installed: taskInstalled(), read_only_mode: readOnly })));

  if (readOnly) return server;

  // ---------- tools that change things (omitted in read-only mode) ----------
  server.registerTool('wiztree_forget_scan', {
    title: 'Delete a stored scan', description: 'Deletes a scan from the local index (not any files on disk).',
    inputSchema: { scan: z.string() }, annotations: WRITE,
  }, wrap(async ({ scan }) => { deleteScan(scan); return json({ deleted: scan }); }));

  server.registerTool('wiztree_open_gui', {
    title: 'Open WizTree GUI', description: 'Launches the WizTree window on a path so the user can look at it (does not wait).',
    inputSchema: { path: z.string(), admin: z.boolean().default(true) }, annotations: WRITE,
  }, wrap(async ({ path: p, admin }) => {
    const t = normPath(p); const arg = /^[A-Za-z]:\\$/.test(t) ? t.slice(0, 2) : t;
    spawn(findWizTree(), [arg, `/admin=${admin ? 1 : 0}`], { detached: true, stdio: 'ignore' }).unref();
    return json({ opened: t });
  }));

  server.registerTool('wiztree_setup_elevation', {
    title: 'Enable silent admin scans (one UAC prompt)', description: 'One-time setup: shows ONE UAC prompt, then installs a scheduled task (run level Highest, admin-only-writable files under C:\\ProgramData\\wiztree-mcp) that runs WizTree elevated on request, so future admin scans need no prompt. The task only runs WizTree against a path with CSV output into an admin-only folder. Re-running refreshes the installed runner. remove=true uninstalls it.',
    inputSchema: { remove: z.boolean().default(false) }, annotations: WRITE,
  }, wrap(async ({ remove }) => json(remove ? removeElevation() : setupElevation())));

  server.registerTool('wiztree_delete', {
    title: 'Send files/folders to the Recycle Bin', description: 'Moves files or folders to the Recycle Bin (recoverable). DRY RUN by default: returns what would be removed. Only deletes when confirm=true. Refuses drive roots, Windows, Program Files, user profile roots, UNC share roots and other system locations. Permanent deletion is deliberately not offered.',
    inputSchema: { paths: z.array(z.string()).min(1).max(200), confirm: z.boolean().default(false).describe('Must be true to actually move to the Recycle Bin') },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  }, wrap(async ({ paths, confirm }) => {
    const plan = [];
    for (const raw of paths) {
      const p = normPath(raw);
      if (!path.win32.isAbsolute(p)) throw new Error(`Not an absolute path: ${raw}`);
      if (PROTECTED.some((re) => re.test(p))) throw new Error(`Refusing protected location: ${p}`);
      if (!fs.existsSync(p)) { plan.push({ path: p, exists: false }); continue; }
      const st = fs.lstatSync(p);
      plan.push({ path: p, exists: true, type: st.isDirectory() ? 'folder' : 'file', size: st.isDirectory() ? undefined : fmtSize(st.size) });
    }
    if (!confirm) return json({ dry_run: true, would_recycle: plan, next: 'Call again with confirm=true to proceed.' });
    const script = `Add-Type -AssemblyName Microsoft.VisualBasic
$r = @()
foreach ($p in ($env:WT_PATHS | ConvertFrom-Json)) {
  try {
    if (Test-Path -LiteralPath $p -PathType Container) { [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($p,'OnlyErrorDialogs','SendToRecycleBin') }
    elseif (Test-Path -LiteralPath $p) { [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($p,'OnlyErrorDialogs','SendToRecycleBin') }
    $r += [pscustomobject]@{path=$p; ok=$true}
  } catch { $r += [pscustomobject]@{path=$p; ok=$false; error=$_.Exception.Message} }
}
$r | ConvertTo-Json -Compress`;
    const res = spawnSync('powershell', ['-NoProfile', '-Command', script], { encoding: 'utf8', env: { ...process.env, WT_PATHS: JSON.stringify(plan.filter((x) => x.exists).map((x) => x.path)) } });
    let results; try { const v = JSON.parse(res.stdout || '[]'); results = Array.isArray(v) ? v : [v]; } catch { results = res.stdout || res.stderr; }
    return json({ recycled: results, skipped_missing: plan.filter((x) => !x.exists).map((x) => x.path), note: 'Existing scans are now stale for these paths; rescan to refresh.' });
  }));

  return server;
}

// ---------- CLI ----------
const argv = process.argv.slice(2);
const flag = (n) => argv.includes(n);
const opt = (n, d) => { const i = argv.indexOf(n); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };

function printConfig(kind) {
  const node = process.execPath;
  const base = { command: node, args: [SELF] };
  const q = (s) => JSON.stringify(s);
  switch (kind) {
    case 'claude': case 'json': return JSON.stringify({ mcpServers: { wiztree: base } }, null, 2);
    case 'cursor': return JSON.stringify({ mcpServers: { wiztree: base } }, null, 2);
    case 'vscode': return JSON.stringify({ servers: { wiztree: { type: 'stdio', ...base } } }, null, 2);
    case 'codex': return `[mcp_servers.wiztree]\ncommand = ${q(node)}\nargs = [${q(SELF)}]\n`;
    case 'claude-code': return `claude mcp add wiztree -- "${node}" "${SELF}"`;
    default: throw new Error('Use --config claude | claude-code | cursor | vscode | codex | json');
  }
}

async function serveHttp(port, opts) {
  const srv = http.createServer(async (req, res) => {
    try {
      const host = (req.headers.host || '').toLowerCase();
      if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) { res.writeHead(403).end('Forbidden host'); return; }
      if (req.headers.origin) { res.writeHead(403).end('Browser origins are not allowed'); return; }
      if (new URL(req.url, 'http://x').pathname !== '/mcp') { res.writeHead(404).end('Not found'); return; }
      const server = buildServer(opts);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on('close', () => { transport.close(); server.close(); });
      await server.connect(transport);
      await transport.handleRequest(req, res);
    } catch (e) { if (!res.headersSent) res.writeHead(500).end(String(e?.message || e)); }
  });
  await new Promise((r) => srv.listen(port, '127.0.0.1', r));
  console.error(`wiztree-mcp listening on http://127.0.0.1:${port}/mcp (${opts.readOnly ? 'read-only' : 'read-write'})`);
}

if (process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === path.resolve(SELF).toLowerCase()) {
  if (flag('--config')) { try { console.log(printConfig(opt('--config', 'json'))); } catch (e) { console.error(e.message); process.exit(1); } process.exit(0); }
  const envRO = process.env.WIZTREE_READONLY === '1';
  if (flag('--http')) {
    // Anything on this PC (or a web page via DNS rebinding) can reach a local port, so HTTP defaults to read-only.
    await serveHttp(Number(opt('--port', '57421')), { readOnly: !flag('--allow-write') || flag('--read-only') || envRO });
  } else {
    await buildServer({ readOnly: flag('--read-only') || envRO }).connect(new StdioServerTransport());
  }
}
