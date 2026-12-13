// Post formats the agent rotates between, and how it picks today's mix.
// tier = tier list, curve = "IQ bell curve", matrix = 2x2 graph, iceberg = iceberg chart.
import { tierListPrompt, curvePrompt, matrixPrompt, icebergPrompt } from './ai.js';
import { formatScores } from './topics.js';

// "📘 Atomic Habits | Read ch. 1-4, skip the rest": keep the name and verdict short, cut only at a word
const cutWords = (s, n) => { s = String(s || '').trim(); if (s.length <= n) return s; const c = s.slice(0, n + 1); const i = c.lastIndexOf(' '); return (i > n * 0.5 ? c.slice(0, i) : s.slice(0, n)).replace(/[\s,;:.\-–—(]+$/, '') + '…'; };
export const tileText = x => { const s = String(x || '').trim(); const i = s.indexOf(' | '); return i > 0 ? `${cutWords(s.slice(0, i), 30)} | ${cutWords(s.slice(i + 3), 34)}` : cutWords(s, 40); };
// post text: keep whole lines or sentences within the limit
export const fitCaption = (s, n = 280) => {
  s = String(s || '').trim(); if (s.length <= n) return s;
  // keep the hook (first line) and the question (last line); drop middle lines until it fits
  const L = s.split(/\n+/).map(x => x.trim()).filter(Boolean);
  if (L.length >= 2) {
    const first = L[0], last = L[L.length - 1], mid = L.slice(1, -1);
    for (let k = mid.length; k >= 0; k--) { const t = [first, ...mid.slice(0, k), last].join('\n\n'); if (t.length <= n) return t; }
  }
  return cutWords(s, n - 1);
};

// 2x2 scores: the AI gives -10..10 (older drafts 0..100). Stretch each axis so the items use the whole board,
// keep them off the centre lines, and return 0..100 for the template.
export function spreadItems(items) {
  const legacy = items.every(i => +i.x >= 0 && +i.x <= 100 && +i.y >= 0 && +i.y <= 100) && items.some(i => +i.x > 10 || +i.y > 10);
  let raw = items.map(i => ({ name: String(i.name || '').trim(), x: legacy ? (+i.x - 50) / 5 : +i.x, y: legacy ? (+i.y - 50) / 5 : +i.y }));
  raw.forEach(i => { if (i.x === 0) i.x = 0.1; if (i.y === 0) i.y = 0.1; });
  // a box holds at most 5 items so it stays readable; keep the most extreme ones
  const byQuad = {}; raw.forEach(i => (byQuad[(i.y > 0 ? 't' : 'b') + (i.x > 0 ? 'r' : 'l')] ||= []).push(i));
  raw = Object.values(byQuad).flatMap(g => g.sort((a, b) => (Math.abs(b.x) + Math.abs(b.y)) - (Math.abs(a.x) + Math.abs(a.y))).slice(0, 5));
  // stretch each axis to the full board, then blend with an even spread by rank on each side of the line,
  // so items never clump while every item keeps its box and its order
  const fix = k => {
    const m = Math.max(...raw.map(i => Math.abs(i[k]))) || 1;
    for (const sign of [1, -1]) {
      const side = raw.filter(i => Math.sign(i[k]) === sign).sort((a, b) => Math.abs(a[k]) - Math.abs(b[k]));
      side.forEach((i, r) => { const byValue = Math.abs(i[k]) / m * 9.2; const byRank = side.length === 1 ? byValue : 2 + (r / (side.length - 1)) * 7.2; i['_' + k] = sign * Math.max(1.8, Math.min(9.2, (byValue + byRank) / 2)); });
    }
  };
  fix('x'); fix('y');
  return raw.map(i => ({ name: i.name, x: Math.round((50 + i._x * 5) * 10) / 10, y: Math.round((50 + i._y * 5) * 10) / 10 }));
}
// the headline on the image: short. Falls back to the first sentence of the hook.
export function imageTitle(title, hook) {
  const t = String(title || '').trim().replace(/[:\s]+$/, '');
  if (t && t.length <= 60) return t;
  const h = String(hook || '').trim(); const first = h.split(/(?<=[.!?])\s/)[0].replace(/[:\s]+$/, '');
  return first.length <= 60 ? first : cutWords(first, 56);
}

export const FORMAT_NAMES = { tier: 'Tier list', curve: 'Bell curve', matrix: '2x2 graph', iceberg: 'Iceberg' };
export const FORMAT_WORDS = { tier: 'tier', curve: 'curve', matrix: 'graph', iceberg: 'iceberg' };
export const PROMPTS = { tier: tierListPrompt, curve: curvePrompt, matrix: matrixPrompt, iceberg: icebergPrompt };

const str = (v, n) => String(v ?? '').trim().slice(0, n);

// Check and clean what the AI returned for a format. Returns the fields to store, or null if unusable.
export function shapeFormat(format, res) {
  if (!res || typeof res !== 'object') return null;
  if (format === 'curve') {
    const zones = [res.low, res.mid, res.high];
    if (zones.some(z => !z || !Array.isArray(z.items) || z.items.length < 4)) return null;
    return { zones: zones.map(z => ({ verdict: str(z.verdict, 24), items: z.items.map(x => str(x, 40)).filter(Boolean).slice(0, 12) })) };
  }
  if (format === 'matrix') {
    const items = (Array.isArray(res.items) ? res.items : []).filter(i => i && i.name && Number.isFinite(+i.x) && Number.isFinite(+i.y)).slice(0, 12);
    if (items.length < 6 || !res.x || !res.y) return null;
    const q = res.quadrants || {};
    return { matrix: {
      x: { low: cutWords(res.x.low, 24), high: cutWords(res.x.high, 24) }, y: { low: cutWords(res.y.low, 24), high: cutWords(res.y.high, 24) },
      quadrants: { tl: cutWords(q.tl, 20), tr: cutWords(q.tr, 20), bl: cutWords(q.bl, 20), br: cutWords(q.br, 20) },
      items: spreadItems(items).map(i => ({ ...i, name: cutWords(i.name, 30) }))
    } };
  }
  if (format === 'iceberg') {
    const levels = (Array.isArray(res.levels) ? res.levels : []).filter(l => l && Array.isArray(l.items) && l.items.length);
    if (levels.length < 4) return null;
    return { levels: levels.slice(0, 6).map(l => ({ name: str(l.name, 26), items: l.items.map(x => str(x, 34)).filter(Boolean).slice(0, 5) })) };
  }
  if (!Array.isArray(res.tiers) || res.tiers.length < 3) return null;
  return { tiers: res.tiers.map(t => ({ name: str(t.name, 30), note: str(t.note, 60), items: (t.items || []).map(tileText).slice(0, 8) })) };
}

// A topic can ask for its format in words: "... ranked S tier", "... iceberg", "... on a 2x2 graph", "... ranked by IQ".
export function hintedFormat(text, enabled) {
  const t = String(text || '');
  const hit = (/\biceberg\b/i.test(t) && 'iceberg') || (/\b(2x2|matrix|quadrant|graph|mapped)\b/i.test(t) && 'matrix') || (/\b(bell curve|by iq|iq curve|midwit)\b/i.test(t) && 'curve') || (/\btiers?\b|\btier list\b/i.test(t) && 'tier') || null;
  return hit && enabled.includes(hit) ? hit : null;
}

// Pick formats for n posts: keep some tier lists (the proven format), test the other formats until each
// has a couple of ratings, then lean toward whatever you rate best (with ~30% still exploring).
export function pickFormats(n, { cfg = {}, drafts = {}, rand = Math.random } = {}) {
  const enabled = (cfg.enabled || ['tier']).filter(f => PROMPTS[f]);
  if (!enabled.length) return Array(n).fill('tier');
  const out = [];
  const tierMin = enabled.includes('tier') ? Math.min(n, cfg.tier_min_per_day ?? 2) : 0;
  for (let i = 0; i < tierMin; i++) out.push('tier');
  const scores = formatScores(drafts);
  const tried = f => Object.values(drafts).filter(d => (d.format || 'tier') === f && d.status !== 'skipped').length;
  while (out.length < n) {
    const others = enabled.filter(f => f !== 'tier' || !tierMin);
    const pool = others.length ? others : enabled;
    const untested = pool.filter(f => (scores[f]?.n || 0) < 2);
    let pick;
    if (untested.length && (rand() < 0.8 || untested.length === pool.length)) {
      // test the formats tried least (and not already picked today)
      const fresh = untested.filter(f => !out.includes(f));
      const cands = fresh.length ? fresh : untested;
      const least = Math.min(...cands.map(tried));
      const best = cands.filter(f => tried(f) === least);
      pick = best[Math.floor(rand() * best.length)];
    } else if (rand() < (cfg.explore_share ?? 0.3)) {
      pick = pool[Math.floor(rand() * pool.length)];
    } else {
      const weight = f => Math.max(0.1, scores[f]?.avg ?? 1);
      const total = enabled.reduce((s, f) => s + weight(f), 0);
      let r = rand() * total; pick = enabled.at(-1);
      for (const f of enabled) { r -= weight(f); if (r <= 0) { pick = f; break; } }
    }
    out.push(pick);
  }
  // shuffle so a format doesn't always land on the same time of day
  for (let i = out.length - 1; i > 0; i--) { const j = Math.floor(rand() * (i + 1)); [out[i], out[j]] = [out[j], out[i]]; }
  return out;
}
