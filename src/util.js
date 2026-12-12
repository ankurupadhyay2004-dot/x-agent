import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/* ---------- .env + config ---------- */
export function loadEnv(file = path.join(ROOT, '.env')) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m || line.trim().startsWith('#')) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (!(m[1] in process.env)) process.env[m[1]] = v;
  }
}
export function loadConfig(file = path.join(ROOT, 'config.json')) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/* ---------- logging ---------- */
export const log = (...a) => console.log(new Date().toISOString(), ...a);
export const warn = (...a) => console.warn(new Date().toISOString(), 'WARN', ...a);
export const sleep = ms => new Promise(r => setTimeout(r, ms));

/* ---------- time in the configured timezone ---------- */
export function zonedParts(tz, d = new Date()) {
  const f = new Intl.DateTimeFormat('en-GB', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', weekday: 'long', hourCycle: 'h23' });
  const p = Object.fromEntries(f.formatToParts(d).map(x => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}`, weekday: p.weekday, minutes: +p.hour * 60 + +p.minute };
}
export const toMin = t => { const [h, m] = String(t).split(':').map(Number); return h * 60 + m; };
export function fmt12(t) { let [h, m] = t.split(':').map(Number); const ap = h < 12 ? 'AM' : 'PM'; h = h % 12 || 12; return `${h}:${String(m).padStart(2, '0')} ${ap}`; }
export const shortId = () => Math.random().toString(36).slice(2, 8);

/* ---------- tiny JSON store (atomic writes) ---------- */
export class Store {
  constructor(file = path.join(ROOT, 'data', 'state.json')) {
    this.file = file;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    this.data = { drafts: {}, hooks: [], watch: null, sinceMentionId: null, spend: {}, followers: [], paused: false, me: null, alerts: {}, mentions: {}, trends: [], lastRun: {} };
    if (fs.existsSync(file)) {
      try { Object.assign(this.data, JSON.parse(fs.readFileSync(file, 'utf8'))); } catch (e) { warn('state file unreadable, starting fresh', e.message); }
    }
  }
  save() {
    const tmp = this.file + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 1));
    fs.renameSync(tmp, this.file);
  }
}

/* ---------- JSON from model text ---------- */
export function parseJsonLoose(text) {
  let t = String(text || '').trim().replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  try { return JSON.parse(t); } catch { }
  const a = t.indexOf('{'), b = t.lastIndexOf('}');
  if (a >= 0 && b > a) { try { return JSON.parse(t.slice(a, b + 1)); } catch { } }
  return null;
}
