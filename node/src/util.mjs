import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

export const HOME = path.join(os.homedir(), '.wiztree-mcp');
export const SCANS_DIR = path.join(HOME, 'scans');
export const TMP_DIR = path.join(HOME, 'tmp');
for (const d of [HOME, SCANS_DIR, TMP_DIR]) fs.mkdirSync(d, { recursive: true });

export function fmtSize(n) {
  if (n == null) return null;
  const u = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
  let i = 0, v = Number(n);
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return (i === 0 ? v.toFixed(0) : v.toFixed(v >= 100 ? 0 : v >= 10 ? 1 : 2)) + ' ' + u[i];
}

/** "500MB", "1.5 GB", 1024 -> bytes */
export function parseSize(v) {
  if (v == null || v === '') return null;
  if (typeof v === 'number') return Math.floor(v);
  const m = /^\s*([\d.]+)\s*([kmgtp]?i?b?)\s*$/i.exec(String(v));
  if (!m) throw new Error(`Cannot parse size: ${v}`);
  const mult = { '': 1, b: 1, k: 1024, kb: 1024, kib: 1024, m: 1024 ** 2, mb: 1024 ** 2, mib: 1024 ** 2,
    g: 1024 ** 3, gb: 1024 ** 3, gib: 1024 ** 3, t: 1024 ** 4, tb: 1024 ** 4, tib: 1024 ** 4, p: 1024 ** 5, pb: 1024 ** 5 };
  const k = m[2].toLowerCase();
  if (!(k in mult)) throw new Error(`Unknown size unit: ${m[2]}`);
  return Math.floor(parseFloat(m[1]) * mult[k]);
}

/** Normalise a Windows path: no trailing backslash except for drive roots ("C:\"). */
export function normPath(p) {
  if (!p) return p;
  let s = String(p).replace(/\//g, '\\');
  if (/^[A-Za-z]:$/.test(s)) return s.toUpperCase() + '\\';
  if (/^[A-Za-z]:\\$/.test(s)) return s[0].toUpperCase() + ':\\';
  s = s.replace(/\\+$/, '');
  if (/^[A-Za-z]:/.test(s)) s = s[0].toUpperCase() + s.slice(1);
  return s;
}

export function depthOf(p) {
  if (/^[A-Za-z]:\\$/.test(p)) return 0;
  let n = 0;
  for (let i = 0; i < p.length; i++) if (p.charCodeAt(i) === 92) n++;
  return n;
}

export function parentOf(p) {
  if (/^[A-Za-z]:\\$/.test(p) || /^\\\\[^\\]+\\[^\\]+$/.test(p)) return null; // drive root or UNC share root
  const i = p.lastIndexOf('\\');
  if (i < 0) return null;
  const par = p.slice(0, i);
  return /^[A-Za-z]:$/.test(par) ? par + '\\' : par;
}

/** escape for LIKE ... ESCAPE '^' */
export function likeEsc(s) {
  return s.replace(/[\^%_]/g, (c) => '^' + c);
}

export const ATTR_BITS = {
  readonly: 0x1, hidden: 0x2, system: 0x4, directory: 0x10, archive: 0x20, temporary: 0x100,
  sparse: 0x200, reparse: 0x400, compressed: 0x800, offline: 0x1000, not_indexed: 0x2000, encrypted: 0x4000,
};
export function decodeAttrs(a) {
  return Object.entries(ATTR_BITS).filter(([, b]) => a & b).map(([n]) => n);
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
