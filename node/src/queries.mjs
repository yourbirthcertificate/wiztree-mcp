// Query layer over a scan database. Pure functions returning plain JSON-able objects.
import fs from 'node:fs';
import crypto from 'node:crypto';
import { fmtSize, normPath, depthOf, likeEsc, decodeAttrs, ATTR_BITS } from './util.mjs';

const clampLimit = (n, d = 25) => Math.max(1, Math.min(Number(n) || d, 1000));

export function row(r) {
  return {
    path: r.path, type: r.is_dir ? 'folder' : 'file', size: fmtSize(r.size), size_bytes: r.size,
    allocated: fmtSize(r.alloc), modified: r.mtime, ...(r.is_dir ? { files: r.files, folders: r.folders } : {}),
    ...(r.attrs & ~0x10 & ~0x20 ? { attributes: decodeAttrs(r.attrs).filter((a) => a !== 'directory' && a !== 'archive') } : {}),
  };
}

/** SQL fragment restricting to a subtree (inclusive of the folder itself). */
export function scope(p, alias = '') {
  const a = alias ? alias + '.' : '';
  if (!p) return { sql: '1=1', args: [], depth: 0 };
  const n = normPath(p);
  const prefix = n.endsWith('\\') ? n : n + '\\';
  return { sql: `(${a}path = ? OR ${a}path LIKE ? ESCAPE '^')`, args: [n, likeEsc(prefix) + '%'], depth: depthOf(n) };
}

export function scanRoot(h) {
  const r = h.db.prepare('SELECT * FROM entries WHERE is_dir=1 ORDER BY depth ASC, length(path) ASC LIMIT 1').get();
  return r;
}

export function stats(h) {
  const db = h.db;
  const root = db.prepare('SELECT * FROM entries WHERE path = ?').get(h.meta.root) || scanRoot(h);
  const f = db.prepare('SELECT COUNT(*) c, COALESCE(SUM(size),0) s, COALESCE(SUM(alloc),0) a FROM entries WHERE is_dir=0').get();
  const d = db.prepare('SELECT COUNT(*) c FROM entries WHERE is_dir=1').get();
  const biggest = db.prepare('SELECT * FROM entries WHERE is_dir=0 ORDER BY size DESC LIMIT 1').get();
  const zero = db.prepare('SELECT COUNT(*) c FROM entries WHERE is_dir=0 AND size=0').get();
  const reparse = db.prepare('SELECT COUNT(*) c FROM entries WHERE (attrs & 1024) != 0').get();
  const hidden = db.prepare('SELECT COUNT(*) c, COALESCE(SUM(size),0) s FROM entries WHERE is_dir=0 AND (attrs & 2) != 0').get();
  const oldest = db.prepare("SELECT MIN(mtime) m FROM entries WHERE is_dir=0 AND mtime > '1980'").get();
  const newest = db.prepare('SELECT MAX(mtime) m FROM entries WHERE is_dir=0').get();
  return {
    scan: h.meta,
    root: root ? row(root) : null,
    files: f.c, folders: d.c,
    total_size: fmtSize(f.s), total_size_bytes: f.s,
    total_allocated: fmtSize(f.a), allocated_minus_size: (f.a < f.s ? '-' : '') + fmtSize(Math.abs(f.a - f.s)) + (f.a < f.s ? ' (net negative: compressed/sparse/OneDrive placeholder files outweigh cluster slack)' : ' (cluster slack)'),
    zero_byte_files: zero.c, reparse_points_or_links: reparse.c,
    hidden_files: { count: hidden.c, size: fmtSize(hidden.s) },
    modified_range: { oldest: oldest.m, newest: newest.m },
    largest_file: biggest ? row(biggest) : null,
  };
}

export function top(h, o) {
  const sc = scope(o.path || h.meta.root);
  const where = [sc.sql], args = [...sc.args];
  if (o.kind === 'files') where.push('is_dir=0'); else if (o.kind === 'folders') where.push('is_dir=1');
  if (o.min_size != null) { where.push('size >= ?'); args.push(o.min_size); }
  if (o.max_size != null) { where.push('size <= ?'); args.push(o.max_size); }
  if (o.ext?.length) { where.push(`ext IN (${o.ext.map(() => '?').join(',')})`); args.push(...o.ext.map((e) => e.replace(/^\./, '').toLowerCase())); }
  if (o.modified_before) { where.push('mtime < ?'); args.push(o.modified_before); }
  if (o.modified_after) { where.push('mtime > ?'); args.push(o.modified_after); }
  if (o.min_depth != null) { where.push('depth >= ?'); args.push(sc.depth + o.min_depth); }
  if (o.max_depth != null) { where.push('depth <= ?'); args.push(sc.depth + o.max_depth); }
  const order = { size: 'size', allocated: 'alloc', modified: 'mtime', files: 'files' }[o.sort_by || 'size'];
  const dir = o.ascending ? 'ASC' : 'DESC';
  const rows = h.db.prepare(`SELECT * FROM entries WHERE ${where.join(' AND ')} ORDER BY ${order} ${dir} LIMIT ?`).all(...args, clampLimit(o.limit));
  return rows.map(row);
}

export function tree(h, o) {
  const root = normPath(o.path || h.meta.root);
  const levels = Math.max(1, Math.min(o.depth || 1, 5));
  const per = clampLimit(o.limit_per_level, 15);
  const self = h.db.prepare('SELECT * FROM entries WHERE path = ?').get(root);
  if (!self) throw new Error(`Not in scan: ${root}`);
  const kids = h.db.prepare('SELECT * FROM entries WHERE parent = ? ORDER BY size DESC LIMIT ?');
  const cnt = h.db.prepare('SELECT COUNT(*) c FROM entries WHERE parent = ?');
  const build = (e, lvl) => {
    const out = { name: e.is_dir ? e.name : e.name, type: e.is_dir ? 'folder' : 'file', size: fmtSize(e.size), allocated: fmtSize(e.alloc) };
    if (e.is_dir) { out.files = e.files; out.folders = e.folders; }
    if (e.is_dir && lvl < levels) {
      const ch = kids.all(e.path, per);
      const total = cnt.get(e.path).c;
      out.children = ch.map((c) => ({ ...build(c, lvl + 1), pct_of_parent: e.size ? +(100 * c.size / e.size).toFixed(1) : 0 }));
      if (total > ch.length) out.more_children_not_shown = total - ch.length;
    }
    return out;
  };
  const r = build(self, 0);
  r.path = self.path;
  return r;
}

export function search(h, o) {
  const sc = scope(o.path);
  const where = [sc.sql], args = [...sc.args];
  if (o.kind === 'files') where.push('is_dir=0'); else if (o.kind === 'folders') where.push('is_dir=1');
  if (o.name_contains) { where.push("name LIKE ? ESCAPE '^'"); args.push('%' + likeEsc(o.name_contains) + '%'); }
  if (o.name_glob) { where.push("name LIKE ? ESCAPE '^'"); args.push(likeEsc(o.name_glob).replace(/\*/g, '%').replace(/\?/g, '_')); }
  if (o.name_regex) { where.push('regexp(?, name)'); args.push(o.name_regex); }
  if (o.path_regex) { where.push('regexp(?, path)'); args.push(o.path_regex); }
  if (o.ext?.length) { where.push(`ext IN (${o.ext.map(() => '?').join(',')})`); args.push(...o.ext.map((e) => e.replace(/^\./, '').toLowerCase())); }
  if (o.min_size != null) { where.push('size >= ?'); args.push(o.min_size); }
  if (o.max_size != null) { where.push('size <= ?'); args.push(o.max_size); }
  if (o.modified_before) { where.push('mtime < ?'); args.push(o.modified_before); }
  if (o.modified_after) { where.push('mtime > ?'); args.push(o.modified_after); }
  for (const a of o.has_attributes || []) { const b = ATTR_BITS[a]; if (!b) throw new Error(`Unknown attribute ${a}`); where.push('(attrs & ?) != 0'); args.push(b); }
  const order = { size: 'size DESC', modified: 'mtime DESC', oldest: 'mtime ASC', path: 'path ASC' }[o.sort_by || 'size'];
  const total = h.db.prepare(`SELECT COUNT(*) c, COALESCE(SUM(size),0) s FROM entries WHERE ${where.join(' AND ')}`).get(...args);
  const rows = h.db.prepare(`SELECT * FROM entries WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT ?`).all(...args, clampLimit(o.limit, 50));
  return { matches: total.c, matches_total_size: fmtSize(total.s), results: rows.map(row) };
}

export function extensions(h, o) {
  const sc = scope(o.path);
  const total = h.db.prepare(`SELECT COALESCE(SUM(size),0) s FROM entries WHERE is_dir=0 AND ${sc.sql}`).get(...sc.args).s;
  const rows = h.db.prepare(`SELECT ext, COUNT(*) n, SUM(size) s, SUM(alloc) a, MAX(size) mx FROM entries
    WHERE is_dir=0 AND ${sc.sql} GROUP BY ext ORDER BY s DESC LIMIT ?`).all(...sc.args, clampLimit(o.limit, 30));
  return rows.map((r) => ({ extension: r.ext || '(none)', files: r.n, size: fmtSize(r.s), size_bytes: r.s, pct_of_total: total ? +(100 * r.s / total).toFixed(1) : 0, allocated: fmtSize(r.a), largest: fmtSize(r.mx) }));
}

export function age(h, o) {
  const sc = scope(o.path);
  const total = h.db.prepare(`SELECT COALESCE(SUM(size),0) s FROM entries WHERE is_dir=0 AND ${sc.sql}`).get(...sc.args).s;
  const col = o.field === 'created' ? 'mtime' : 'mtime';
  const rows = h.db.prepare(`SELECT CASE
      WHEN julianday('now') - julianday(${col}) < 30 THEN '1: under 1 month'
      WHEN julianday('now') - julianday(${col}) < 180 THEN '2: 1-6 months'
      WHEN julianday('now') - julianday(${col}) < 365 THEN '3: 6-12 months'
      WHEN julianday('now') - julianday(${col}) < 730 THEN '4: 1-2 years'
      WHEN julianday('now') - julianday(${col}) < 1825 THEN '5: 2-5 years'
      ELSE '6: over 5 years' END b, COUNT(*) n, SUM(size) s
    FROM entries WHERE is_dir=0 AND ${sc.sql} GROUP BY b ORDER BY b`).all(...sc.args);
  return rows.map((r) => ({ last_modified: r.b.slice(3), files: r.n, size: fmtSize(r.s), size_bytes: r.s, pct_of_total: total ? +(100 * r.s / total).toFixed(1) : 0 }));
}

// ---------- duplicates ----------
async function hashFile(file, bytes) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const opts = bytes ? { start: 0, end: bytes - 1 } : {};
    fs.createReadStream(file, opts).on('data', (d) => hash.update(d)).on('end', () => resolve(hash.digest('hex'))).on('error', reject);
  });
}

export async function duplicates(h, o) {
  const sc = scope(o.path);
  const minSize = o.min_size ?? 1024 * 1024;
  const sizeKey = o.require_same_name ? "size || '|' || name" : 'size';
  const cands = h.db.prepare(`SELECT ${sizeKey} k, size, COUNT(*) n FROM entries WHERE is_dir=0 AND size >= ? AND (attrs & 1024) = 0 AND ${sc.sql}
    GROUP BY k HAVING n > 1 ORDER BY size * (n - 1) DESC LIMIT ?`).all(minSize, ...sc.args, clampLimit(o.max_groups, 20));
  const budget = { left: o.max_hash_bytes ?? 4 * 1024 ** 3 };
  const groups = [];
  const skipped = [];
  for (const c of cands) {
    const files = h.db.prepare(`SELECT path, mtime FROM entries WHERE is_dir=0 AND size=? AND ${sc.sql}${o.require_same_name ? ' AND name = (SELECT name FROM entries WHERE is_dir=0 AND size=? AND ' + sc.sql + ' AND (size || \'|\' || name) = ? LIMIT 1)' : ''}`)
      .all(...(o.require_same_name ? [c.size, ...sc.args, c.size, ...sc.args, c.k] : [c.size, ...sc.args]));
    if (files.length < 2) continue;
    if (!o.verify) { groups.push({ size: fmtSize(c.size), size_bytes: c.size, copies: files.length, wasted: fmtSize(c.size * (files.length - 1)), verified: false, files }); continue; }
    // verify: quick 64KB hash first, then full hash of those that still agree
    const quick = new Map();
    for (const f of files) {
      if (budget.left < 65536) { skipped.push(f.path); continue; }
      try { const hh = await hashFile(f.path, 65536); budget.left -= Math.min(65536, c.size); (quick.get(hh) || quick.set(hh, []).get(hh)).push(f); } catch (e) { skipped.push(`${f.path} (${e.code || e.message})`); }
    }
    for (const same of quick.values()) {
      if (same.length < 2) continue;
      if (budget.left < c.size * same.length) { skipped.push(...same.map((f) => `${f.path} (hash budget exhausted)`)); continue; }
      const full = new Map();
      for (const f of same) { try { const hh = await hashFile(f.path); budget.left -= c.size; (full.get(hh) || full.set(hh, []).get(hh)).push(f); } catch (e) { skipped.push(`${f.path} (${e.code || e.message})`); } }
      for (const [hh, fs_] of full) if (fs_.length > 1) groups.push({ size: fmtSize(c.size), size_bytes: c.size, copies: fs_.length, wasted: fmtSize(c.size * (fs_.length - 1)), verified: true, sha256: hh, files: fs_ });
    }
  }
  groups.sort((a, b) => b.size_bytes * (b.copies - 1) - a.size_bytes * (a.copies - 1));
  const wasted = groups.reduce((s, g) => s + g.size_bytes * (g.copies - 1), 0);
  return { note: o.verify ? 'Byte-verified via SHA-256.' : 'UNVERIFIED: grouped by size' + (o.require_same_name ? ' + name' : '') + ' only. Re-run with verify=true to confirm contents.', groups: groups.length, total_wasted: fmtSize(wasted), results: groups, skipped_unreadable: skipped.slice(0, 20) };
}

// ---------- diff between two scans ----------
export function diff(a, b, o) {
  const kind = o.kind === 'files' ? 0 : 1;
  const sc = scope(o.path, 'n');
  const limit = clampLimit(o.limit, 25);
  const dMax = o.max_depth != null ? ' AND n.depth <= ' + (sc.depth + o.max_depth) : '';
  b.db.exec(`ATTACH DATABASE '${a.dbPath.replace(/'/g, "''")}' AS old`);
  try {
    const base = `FROM main.entries n LEFT JOIN old.entries o ON o.path = n.path AND o.is_dir = n.is_dir WHERE n.is_dir = ${kind} AND ${sc.sql}${dMax}`;
    const grew = b.db.prepare(`SELECT n.path, n.size ns, COALESCE(o.size,0) os, n.size - COALESCE(o.size,0) d, (o.path IS NULL) isnew ${base} AND n.size - COALESCE(o.size,0) > 0 ORDER BY d DESC LIMIT ?`).all(...sc.args, limit);
    const shrunk = b.db.prepare(`SELECT n.path, n.size ns, o.size os, n.size - o.size d ${base} AND o.path IS NOT NULL AND n.size < o.size ORDER BY d ASC LIMIT ?`).all(...sc.args, limit);
    const scO = scope(o.path, 'o');
    const gone = b.db.prepare(`SELECT o.path, o.size os FROM old.entries o LEFT JOIN main.entries n ON n.path = o.path AND n.is_dir = o.is_dir WHERE o.is_dir = ${kind} AND n.path IS NULL AND ${scO.sql} ORDER BY o.size DESC LIMIT ?`).all(...scO.args, limit);
    const f = (r) => ({ path: r.path, before: fmtSize(r.os), after: fmtSize(r.ns), change: (r.d > 0 ? '+' : '') + fmtSize(r.d), change_bytes: r.d, ...(r.isnew ? { new: true } : {}) });
    return {
      old_scan: a.meta.created, new_scan: b.meta.created,
      grew: grew.map(f), shrank: shrunk.map(f),
      removed: gone.map((r) => ({ path: r.path, was: fmtSize(r.os) })),
    };
  } finally { b.db.exec('DETACH DATABASE old'); }
}

// ---------- cleanup advisor ----------
const RULES = [
  { id: 'node_modules', risk: 'low', what: 'node_modules folders (reinstall with npm/pnpm/yarn)', sql: "is_dir=1 AND name='node_modules' AND path NOT LIKE '%\\node_modules\\%'" },
  { id: 'python_caches', risk: 'low', what: 'Python/test caches (__pycache__, .pytest_cache, .mypy_cache, .ruff_cache)', sql: "is_dir=1 AND name IN ('__pycache__','.pytest_cache','.mypy_cache','.ruff_cache','.tox') AND path NOT LIKE '%\\__pycache__\\%'" },
  { id: 'python_venvs', risk: 'medium', what: 'Virtual environments (recreate from requirements)', sql: "is_dir=1 AND name IN ('.venv','venv') AND EXISTS (SELECT 1 FROM entries c WHERE c.parent = entries.path AND c.name='pyvenv.cfg')" },
  { id: 'rust_target', risk: 'low', what: 'Rust build output (target next to Cargo.toml)', sql: "is_dir=1 AND name='target' AND EXISTS (SELECT 1 FROM entries c WHERE c.parent = entries.parent AND c.name='Cargo.toml')" },
  { id: 'package_manager_caches', risk: 'low', what: 'npm / pip / yarn / pnpm / NuGet / Gradle / Maven caches', sql: "is_dir=1 AND (path LIKE '%\\AppData\\Local\\npm-cache' OR path LIKE '%\\AppData\\Local\\pip\\Cache' OR path LIKE '%\\AppData\\Local\\Yarn\\Cache' OR path LIKE '%\\AppData\\Local\\pnpm\\store' OR path LIKE '%\\AppData\\Local\\pnpm-store' OR path LIKE '%\\.nuget\\packages' OR path LIKE '%\\.gradle\\caches' OR path LIKE '%\\.m2\\repository' OR path LIKE '%\\.cargo\\registry' OR path LIKE '%\\.cache\\huggingface')" },
  { id: 'user_temp', risk: 'low', what: 'Temp folders', sql: "is_dir=1 AND (path LIKE '%\\AppData\\Local\\Temp' OR path LIKE '%\\Windows\\Temp')" },
  { id: 'browser_caches', risk: 'low', what: 'Browser/Electron caches', sql: "is_dir=1 AND name IN ('Cache','Code Cache','GPUCache','Service Worker','CacheStorage','ShaderCache','GrShaderCache','DawnCache') AND path LIKE '%\\AppData\\%'" },
  { id: 'windows_update_cache', risk: 'low', what: 'Windows Update download cache', sql: "is_dir=1 AND path LIKE '%\\Windows\\SoftwareDistribution\\Download'" },
  { id: 'windows_old', risk: 'medium', what: 'Previous Windows installation (use Disk Cleanup, not manual delete)', sql: "is_dir=1 AND path LIKE '_:\\Windows.old'" },
  { id: 'recycle_bin', risk: 'low', what: 'Recycle Bin contents', sql: "is_dir=1 AND name = '$Recycle.Bin' AND depth = 1" },
  { id: 'crash_dumps', risk: 'low', what: 'Crash dumps / WER reports', sql: "(is_dir=0 AND ext='dmp') OR (is_dir=1 AND (path LIKE '%\\CrashDumps' OR path LIKE '%\\Windows\\Minidump' OR path LIKE '%\\Microsoft\\Windows\\WER'))" },
  { id: 'download_installers', risk: 'medium', what: 'Installers / ISOs / archives in Downloads', sql: "is_dir=0 AND ext IN ('iso','exe','msi','zip','7z','rar','msix') AND path LIKE '%\\Downloads\\%' AND size > 50*1024*1024" },
  { id: 'vm_and_wsl_disks', risk: 'info', what: 'VM / WSL / Docker disk images (compact, do not delete blindly)', sql: "is_dir=0 AND ext IN ('vhdx','vhd','vmdk','vdi','qcow2')" },
  { id: 'system_files', risk: 'info', what: 'hiberfil.sys / pagefile.sys / swapfile.sys (managed via Windows settings)', sql: "is_dir=0 AND name IN ('hiberfil.sys','pagefile.sys','swapfile.sys') AND depth = 1" },
  { id: 'winsxs', risk: 'info', what: 'WinSxS component store (only shrink via DISM /StartComponentCleanup)', sql: "is_dir=1 AND path LIKE '_:\\Windows\\WinSxS'" },
];

export function cleanup(h, o) {
  const sc = scope(o.path);
  const out = [];
  for (const r of RULES) {
    let rows;
    try {
      rows = h.db.prepare(`SELECT * FROM entries WHERE (${r.sql}) AND ${sc.sql} ORDER BY size DESC LIMIT 200`).all(...sc.args);
    } catch (e) { out.push({ id: r.id, error: e.message }); continue; }
    if (!rows.length) continue;
    const sum = rows.reduce((s, x) => s + x.size, 0);
    out.push({ id: r.id, risk: r.risk, description: r.what, items: rows.length, reclaimable: fmtSize(sum), reclaimable_bytes: sum, biggest: rows.slice(0, 5).map((x) => ({ path: x.path, size: fmtSize(x.size) })) });
  }
  out.sort((a, b) => (b.reclaimable_bytes || 0) - (a.reclaimable_bytes || 0));
  return { note: 'Heuristic suggestions only. "info" items are not for deletion. Nothing is deleted by this tool.', categories: out };
}

export function describeAttrs() { return Object.keys(ATTR_BITS); }
