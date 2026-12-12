// Try the post maker without X or Telegram:
//   npm run preview -- "ranking study methods by how much they stick"
// Writes data/preview.png and prints the post text.
import fs from 'node:fs';
import path from 'node:path';
import { loadEnv, loadConfig, ROOT, zonedParts } from './util.js';
import { AI, tierListPrompt } from './ai.js';
import { renderTierList, toCardData } from './render.js';

loadEnv();
const cfg = loadConfig();
if (!process.env.GEMINI_API_KEY) { console.error('Add GEMINI_API_KEY to .env first.'); process.exit(1); }
const topic = process.argv.slice(2).join(' ').trim() || null;
const research = topic ? /(under|below|best|price|₹|\brs\b|buy|budget|\bvs\b)/i.test(topic) : false;
const c = zonedParts(cfg.timezone);
const ai = new AI(process.env, cfg);
const res = await ai.generate(tierListPrompt({ cfg, topic, category: cfg.topics.families[0], research, avoid: [], dateText: `${c.weekday}, ${c.date}` }), { search: research, json: true });
const png = await renderTierList(toCardData({ hook: res.hook, subtitle: res.subtitle, tiers: res.tiers }, cfg));
const out = path.join(ROOT, 'data', 'preview.png');
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, png);
console.log(`Post text: ${res.hook}\nCheck: ${res.check || '-'}\nSources: ${(res._sources || []).join(', ') || '-'}\nImage: ${out}`);
