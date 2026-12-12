// Trend scout: finds what people are talking about today and turns the safe, rankable parts
// into tier-list ideas at the front of the topic queue.
// Sources (all free and allowed):
//   - Google Trends "Trending now" RSS for each country in cfg.scout.geos (public feed)
//   - optional screenshots you send of X's Explore / Trending tab (you take them; nothing is scraped)
// X's own trends need the paid X API, so they are not used here.

import { isBlocked } from './topics.js';

const decode = s => String(s || '')
  .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
  .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'")
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
  .trim();
const tag = (xml, name) => { const m = xml.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`)); return m ? decode(m[1]) : ''; };
const tags = (xml, name) => [...xml.matchAll(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`, 'g'))].map(m => decode(m[1]));

// Parse a Google Trends RSS feed into [{ term, traffic, news: [headline, ...] }].
export function parseTrendsRss(xml, limit = 25) {
  const items = String(xml || '').split('<item>').slice(1).map(s => s.split('</item>')[0]);
  return items.slice(0, limit).map(it => ({
    term: tag(it, 'title'),
    traffic: tag(it, 'ht:approx_traffic'),
    news: tags(it, 'ht:news_item_title').slice(0, 2)
  })).filter(t => t.term);
}

export async function fetchGoogleTrends(geo, { base = 'https://trends.google.com', limit = 25 } = {}) {
  const res = await fetch(`${base.replace(/\/$/, '')}/trending/rss?geo=${encodeURIComponent(geo)}`, { headers: { 'User-Agent': 'Mozilla/5.0 (x-agent trend scout)' } });
  if (!res.ok) throw new Error(`Google Trends ${geo} returned ${res.status}`);
  return parseTrendsRss(await res.text(), limit);
}

export function scoutPrompt({ cfg, dateText, trends, n, fromScreenshot, recent }) {
  const noGo = cfg.topics?.no_go || [];
  const lists = Object.entries(trends).map(([geo, list]) => `Trending searches in ${geo} (Google Trends, last 24 hours):\n${list.map(t => `- ${t.term}${t.traffic ? ` (${t.traffic} searches)` : ''}${t.news.length ? ` | headlines: ${t.news.join(' / ')}` : ''}`).join('\n')}`).join('\n\n');
  return `TREND SCOUT. Today is ${dateText}. You find what people are talking about today and turn it into tier-list ideas for an X account that posts ranked infographics for ${cfg.audience}.
${lists || 'No search-trend data today.'}
${fromScreenshot ? '\nThe attached screenshot shows X\'s trending or Explore tab. Read every trend and post you can see in it.\n' : ''}
Step 1: Decide which trends are safe and fun to ride. Skip anything about: ${noGo.join('; ')}; any real person's private life, arrest, illness or death; accidents and disasters; and anything that ranks groups of people.
Step 2: From the safe trends, write ${n} tier-list ideas. Each idea links a trend to a list of 8 to 15 things people love to rank and argue about. Example: a big cricket final is trending -> "Ranking cricket stadiums by match-day atmosphere". The idea must still make sense to someone who missed the news.
${recent.length ? `Do not repeat these recent topics:\n- ${recent.slice(-30).join('\n- ')}\n` : ''}
Return ONLY JSON:
{"summary": "what is hot today in one line, at most 120 characters",
 "ideas": [{"topic": "Ranking ___ by ___ (at most 80 characters)", "family": "one of: ${(cfg.topics?.families || []).join(', ')}", "criterion": "the ranking criterion", "trend": "the trend it rides, at most 40 characters", "research": true or false}],
 "skipped": ["trend name: short reason, for the trends you left out on purpose (at most 5)"]}`;
}

export class Scout {
  constructor(agent, env = process.env) { this.a = agent; this.base = env.TRENDS_BASE || 'https://trends.google.com'; }
  get cfg() { return this.a.cfg.scout || {}; }

  async gather() {
    const trends = {}, errors = [];
    for (const geo of this.cfg.geos || ['IN']) {
      try { trends[geo] = await fetchGoogleTrends(geo, { base: this.base, limit: this.cfg.per_geo || 20 }); } catch (e) { errors.push(e.message); }
    }
    return { trends, errors };
  }

  // Run the scout. images: screenshots of X's trending tab (base64 jpeg), optional.
  async run({ images = [], announce = true } = {}) {
    const { trends, errors } = images.length ? { trends: {}, errors: [] } : await this.gather();
    const total = Object.values(trends).reduce((s, l) => s + l.length, 0);
    if (!total && !images.length) {
      if (announce) await this.a.tg.text(null, `Trend scout: couldn't read today's trends${errors.length ? ` (${errors[0]})` : ''}. I'll try again tomorrow; your queue is unchanged.`);
      return { added: [] };
    }
    const c = this.a.clock();
    const n = images.length ? (this.cfg.ideas_from_screenshot || 3) : (this.cfg.ideas_per_day || 2);
    const recent = this.a.topics.bank().slice(-60).map(t => t.topic);
    const out = await this.a.ai.generate(scoutPrompt({ cfg: this.a.cfg, dateText: `${c.weekday}, ${c.date}`, trends, n, fromScreenshot: images.length > 0, recent }), { json: true, images });
    const ideas = (out?.ideas || [])
      .filter(i => i && i.topic && !isBlocked(i.topic) && !isBlocked(i.trend))
      .slice(0, n)
      .map(i => ({ topic: i.topic, family: i.family || 'Wildcard', criterion: i.criterion || '', research: !!i.research, scout: true, trend: String(i.trend || '').slice(0, 60) }));
    const added = this.a.topics.add(ideas);
    this.a.S.scoutLog = [...(this.a.S.scoutLog || []), { date: c.date, summary: String(out?.summary || '').slice(0, 160), added: added.map(t => t.topic), source: images.length ? 'screenshot' : Object.keys(trends).join('+') }].slice(-30);
    this.a.save();
    if (announce) {
      const src = images.length ? 'your screenshot' : `Google Trends (${Object.keys(trends).join(', ')})`;
      const lines = [`🔭 Trend scout, from ${src}`];
      if (out?.summary) lines.push(`Hot today: ${out.summary}`);
      lines.push(added.length ? `Added to your queue (they go out soon, after your own /idea topics):\n${added.map((t, i) => `${i + 1}. ${t.topic}${t.trend ? `\n   rides: ${t.trend}` : ''}`).join('\n')}` : 'Nothing safe and rankable today, so I added no ideas.');
      const skipped = (out?.skipped || []).slice(0, 3);
      if (skipped.length) lines.push(`Left out on purpose: ${skipped.join('; ')}`);
      lines.push('Make one now: /new followed by the topic.');
      await this.a.tg.text(null, lines.join('\n\n'), undefined, { silent: !!this.cfg.silent });
    }
    return { added, summary: out?.summary };
  }
}
