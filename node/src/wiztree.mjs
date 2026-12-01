// Running WizTree: direct, via UAC (/admin=1), or via the opt-in elevated scheduled task.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { TMP_DIR, SCANS_DIR, normPath, sleep } from './util.mjs';
import { buildScanDb } from './store.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const BASE = 'C:\\ProgramData\\wiztree-mcp';
export const TASK = 'WizTreeMCP';

/** Discovery order: WIZTREE_PATH (or legacy WIZTREE_EXE) > installer registry entry > standard folders > PATH. */
export function findWizTree() {
  const explicit = process.env.WIZTREE_PATH || process.env.WIZTREE_EXE;
  if (explicit) {
    if (fs.existsSync(explicit)) return explicit;
    throw new Error(`WIZTREE_PATH points to a file that does not exist: ${explicit}`);
  }
  for (const hive of ['HKLM', 'HKCU']) {
    for (const sub of ['SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\WizTree_is1', 'SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\WizTree_is1']) {
      const r = spawnSync('reg', ['query', `${hive}\\${sub}`, '/v', 'InstallLocation'], { encoding: 'utf8' });
      const m = r.status === 0 && /InstallLocation\s+REG_SZ\s+(.+?)\s*$/m.exec(r.stdout);
      if (m) for (const exe of ['WizTree64.exe', 'WizTree.exe']) { const f = path.join(m[1], exe); if (fs.existsSync(f)) return f; }
    }
  }
  const cands = ['C:\\Program Files\\WizTree\\WizTree64.exe', 'C:\\Program Files (x86)\\WizTree\\WizTree64.exe',
    'C:\\Program Files\\WizTree\\WizTree.exe', path.join(process.env.LOCALAPPDATA || '', 'Programs\\WizTree\\WizTree64.exe')];
  for (const c of cands) if (fs.existsSync(c)) return c;
  const w = spawnSync('where', ['WizTree64.exe'], { encoding: 'utf8' });
  if (w.status === 0) return w.stdout.split(/\r?\n/)[0].trim();
  throw new Error('WizTree not found. Install it, or set WIZTREE_PATH to the full path of WizTree64.exe.');
}

export function isElevated() {
  return spawnSync('fsutil', ['dirty', 'query', 'C:'], { stdio: 'ignore' }).status === 0;
}

export function taskInstalled() {
  return spawnSync('schtasks', ['/query', '/tn', TASK], { stdio: 'ignore' }).status === 0 && fs.existsSync(path.join(BASE, 'runner.ps1'));
}

function wizPathArg(p) {
  const n = normPath(p);
  if (/["<>|*?]/.test(n)) throw new Error('Path contains characters WizTree cannot take');
  // a trailing backslash would escape the closing quote
  return /^[A-Za-z]:\\$/.test(n) ? n.slice(0, 2) : n;
}

function wizProcessCount() {
  const r = spawnSync('tasklist', ['/FI', 'IMAGENAME eq WizTree64.exe', '/FO', 'CSV', '/NH'], { encoding: 'utf8' });
  return (r.stdout || '').split(/\r?\n/).filter((l) => /WizTree64/i.test(l)).length;
}

async function waitForFile(file, { timeoutMs, isDead, ctl }) {
  const t0 = Date.now();
  let lastSize = -1, stable = 0;
  while (Date.now() - t0 < timeoutMs) {
    if (ctl?.cancelled) throw new Error('Scan cancelled');
    if (fs.existsSync(file)) {
      const s = fs.statSync(file).size;
      if (s > 0 && s === lastSize) { if (++stable >= 3) return; } else stable = 0;
      lastSize = s;
    } else if (isDead && isDead()) {
      throw new Error('WizTree exited without producing output (was the UAC prompt declined?)');
    }
    await sleep(1000);
  }
  throw new Error(`Timed out after ${Math.round(timeoutMs / 1000)}s waiting for WizTree output`);
}

let queue = Promise.resolve();

/**
 * mode: 'auto' | 'task' | 'uac' | 'nonadmin'
 * Returns { csv, png|null, mode, seconds }.
 */
export function runWizTree({ scanPath, mode = 'auto', treemap = true, timeoutMs = 20 * 60 * 1000, ctl = {} }) {
  const job = queue.then(() => runInner({ scanPath, mode, treemap, timeoutMs, ctl }));
  queue = job.catch(() => {});
  return job;
}

const tryRm = (f) => { try { fs.rmSync(f, { force: true }); } catch { /* admin-owned leftovers are swept by the runner */ } };

async function runInner({ scanPath, mode, treemap, timeoutMs, ctl }) {
  if (ctl.cancelled) throw new Error('Scan cancelled');
  const exe = findWizTree();
  const target = wizPathArg(scanPath);
  if (!fs.existsSync(scanPath.length === 2 ? scanPath + '\\' : scanPath)) throw new Error(`Path does not exist: ${scanPath}`);
  const stamp = crypto.randomBytes(8).toString('hex');
  const t0 = Date.now();
  if (mode === 'auto') mode = isElevated() ? 'nonadmin' /* already admin, /admin=0 avoids relaunch */ : taskInstalled() ? 'task' : 'uac';

  if (mode === 'task') {
    if (!taskInstalled()) throw new Error('Elevated task is not installed. Run wiztree_setup_elevation first.');
    fs.writeFileSync(path.join(BASE, 'jobs', `job-${stamp}.json`), JSON.stringify({ id: stamp, path: normPath(scanPath), treemap }));
    const r = spawnSync('schtasks', ['/run', '/tn', TASK], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`schtasks /run failed: ${r.stderr || r.stdout}`);
    const done = path.join(BASE, 'out', `${stamp}.done`);
    ctl.kill = () => { spawnSync('schtasks', ['/end', '/tn', TASK], { stdio: 'ignore' }); tryRm(path.join(BASE, 'jobs', `job-${stamp}.json`)); };
    const t = Date.now();
    while (!fs.existsSync(done)) {
      if (ctl.cancelled) throw new Error('Scan cancelled');
      if (Date.now() - t > timeoutMs) { ctl.kill(); throw new Error('Timed out waiting for elevated task'); }
      await sleep(1000);
    }
    const status = fs.readFileSync(done, 'utf8').trim();
    if (status.startsWith('error=')) throw new Error(`Elevated runner: ${status.slice(6)}`);
    // Read the admin-owned export in place (world-readable) instead of copying hundreds of MB;
    // the runner sweeps old files from that folder on its next run.
    const png = path.join(BASE, 'out', `${stamp}.png`);
    return { csv: path.join(BASE, 'out', `${stamp}.csv`), png: treemap && fs.existsSync(png) ? png : null, mode, seconds: (Date.now() - t0) / 1000, external: true };
  }

  const csv = path.join(TMP_DIR, `${stamp}.csv`);
  const png = path.join(TMP_DIR, `${stamp}.png`);
  const admin = mode === 'uac' ? 1 : 0;
  const args = [target, `/export=${csv}`, '/exportencoding=UTF-8', `/admin=${admin}`];
  if (treemap) args.push(`/treemapimagefile=${png}`, '/treemapimagewidth=1600', '/treemapimageheight=900');
  const child = spawn(exe, args, { stdio: 'ignore', windowsHide: false });
  let exited = false, exitedAt = 0, code = null;
  child.on('exit', (c) => { exited = true; exitedAt = Date.now(); code = c; });
  child.on('error', () => { exited = true; exitedAt = Date.now(); });
  ctl.kill = () => { spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); };
  try {
    // With /admin=1 the unelevated launcher hands off to an elevated copy and exits at once, so
    // completion is detected from the output file rather than from the process.
    await waitForFile(csv, {
      timeoutMs, ctl,
      isDead: () => exited && (admin === 0 ? Date.now() - exitedAt > 3000 : Date.now() - exitedAt > 15000 && wizProcessCount() === 0),
    });
    if (admin === 0 && !exited) await new Promise((r) => child.once('exit', r));
    await sleep(500);
  } catch (e) {
    ctl.kill(); tryRm(csv); tryRm(png);
    throw e;
  }
  return { csv, png: treemap && fs.existsSync(png) ? png : null, mode, seconds: (Date.now() - t0) / 1000, exitCode: code };
}

export async function scanAndIndex({ scanPath, mode, treemap, timeoutMs, ctl }) {
  const p = normPath(scanPath);
  const res = await runWizTree({ scanPath: p, mode, treemap, timeoutMs, ctl });
  const id = 's' + Date.now().toString(36) + crypto.randomBytes(2).toString('hex');
  const built = await buildScanDb({ id, csvPath: res.csv, rootPath: p, meta: { mode: res.mode, wiztree_seconds: res.seconds.toFixed(1) } });
  if (res.png) fs.copyFileSync(res.png, path.join(SCANS_DIR, `${id}.png`));
  if (!res.external) { tryRm(res.csv); if (res.png) tryRm(res.png); }
  return { id, rows: built.rows, mode: res.mode, seconds: res.seconds };
}

// ---------- opt-in elevation (one UAC prompt now, none for later scans) ----------

function encodePs(script) {
  return Buffer.from(script, 'utf16le').toString('base64');
}

function runElevatedPs(script) {
  const enc = encodePs(script);
  if (enc.length > 30000) throw new Error('script too large');
  const wrapper = `$p = Start-Process powershell -Verb RunAs -Wait -PassThru -WindowStyle Hidden -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-EncodedCommand','${enc}'; exit $p.ExitCode`;
  return spawnSync('powershell', ['-NoProfile', '-Command', wrapper], { encoding: 'utf8' });
}

export function setupElevation() {
  const exe = findWizTree();
  const runner = fs.readFileSync(path.join(HERE, '..', 'assets', 'runner.ps1'), 'utf8').replace('%%WIZTREE%%', exe.replace(/'/g, "''"));
  const user = `${process.env.USERDOMAIN}\\${process.env.USERNAME}`;
  const script = `
$ErrorActionPreference='Stop'
$base='${BASE}'
New-Item -ItemType Directory -Force $base,"$base\\jobs","$base\\out" | Out-Null
& icacls $base /inheritance:r /grant:r '*S-1-5-32-544:(OI)(CI)F' '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-545:(OI)(CI)RX' | Out-Null
& icacls "$base\\jobs" /grant '*S-1-5-32-545:(OI)(CI)M' | Out-Null
$runner = @'
${runner}
'@
Set-Content -LiteralPath "$base\\runner.ps1" -Value $runner -Encoding UTF8
$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File \`"$base\\runner.ps1\`""
$principal = New-ScheduledTaskPrincipal -UserId '${user.replace(/'/g, "''")}' -LogonType Interactive -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Hours 2) -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName '${TASK}' -Action $action -Principal $principal -Settings $settings -Force | Out-Null
`;
  const r = runElevatedPs(script);
  return { ok: r.status === 0 && taskInstalled(), status: r.status, stderr: r.stderr };
}

export function removeElevation() {
  const script = `Unregister-ScheduledTask -TaskName '${TASK}' -Confirm:$false -ErrorAction SilentlyContinue; Remove-Item -Recurse -Force '${BASE}' -ErrorAction SilentlyContinue`;
  const r = runElevatedPs(script);
  return { ok: r.status === 0 && !taskInstalled(), status: r.status };
}
