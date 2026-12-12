// Topic bank + learning loop.
// The agent keeps a bank of comparison ideas (anything people like to rank and argue about),
// learns which families of topics earn the most bookmarks and replies per 1,000 views,
// and picks the next topic with a mix of "do more of what works" and "try something new".

// Topics that are never posted, whatever the AI suggests. The prompt also forbids them.
const BLOCK = /(politic|election|\bmla\b|\bmp\b|parliament|\bbjp\b|congress party|\baap\b|modi|gandhi|religio|\bhindu|\bmuslim|islam|christian|\bsikh|\bcaste|\bdalit|brahmin|crypto|bitcoin|\bcoin\b|stocks? to buy|stock picks?|share tips?|\bcure|disease|vaccine|cancer|diabetes|\bwar\b|terror|genocide|pakistan vs india|india vs pakistan)/i;

export const isBlocked = text => BLOCK.test(String(text || ''));

// Score of one posted tier list: bookmarks + replies + quotes per 1,000 views.
export function postScore(m) {
  if (!m || !m.impression_count || m.impression_count < 100) return null;
  return +(((m.bookmark_count || 0) + (m.reply_count || 0) + (m.quote_count || 0)) / m.impression_count * 1000).toFixed(2);
}

// Average score of the last 10 scored posts per group (topic family, or post format).
export function scoresBy(drafts, keyOf) {
  const by = {};
  const scored = Object.values(drafts).filter(d => keyOf(d) && d.score != null).sort((a, b) => (a.postedAt || '').localeCompare(b.postedAt || ''));
  for (const d of scored) (by[keyOf(d)] ||= []).push(d.score);
  const out = {};
  for (const [f, list] of Object.entries(by)) {
    const last = list.slice(-10);
    out[f] = { avg: +(last.reduce((s, x) => s + x, 0) / last.length).toFixed(2), n: list.length };
  }
  return out;
}
export const formatScores = drafts => scoresBy(drafts, d => d.format || 'tier');

export function familyScores(drafts) {
  const by = {};
  const scored = Object.values(drafts).filter(d => d.family && d.score != null).sort((a, b) => (a.postedAt || '').localeCompare(b.postedAt || ''));
  for (const d of scored) (by[d.family] ||= []).push(d.score);
  const out = {};
  for (const [f, list] of Object.entries(by)) {
    const last = list.slice(-10);
    out[f] = { avg: +(last.reduce((s, x) => s + x, 0) / last.length).toFixed(2), n: list.length };
  }
  return out;
}

export function bankPrompt({ cfg, n, used, dateText }) {
  const t = cfg.topics;
  return `You plan viral tier-list posts for X (Twitter) for ${cfg.audience}. Today is ${dateText}.
Suggest ${n} fresh comparison ideas. Anything people love to compare, rank and argue about is fair game: everyday things, products, skills, places, foods, apps, habits, history, science, careers, money habits, and odd fun comparisons nobody has ranked yet.
Use these families as a guide, not a limit: ${t.families.join('; ')}.
Each idea ranks 8 to 15 things by ONE clear criterion. Vary the criteria, for example: ${t.criteria.join('; ')}.
Mix evergreen ideas with a few India-specific ones (rupee prices, Indian cities, Indian food).
Never suggest anything about: ${t.no_go.join('; ')}.
${used.length ? `Do not repeat or closely copy these earlier topics:\n- ${used.slice(-60).join('\n- ')}` : ''}

Return ONLY JSON:
{"ideas": [{"topic": "Ranking ___ by ___ (at most 80 characters)", "family": "one family from the list, or Wildcard", "criterion": "the criterion", "research": true if it needs current facts or prices, else false}]}`;
}

export class Topics {
  constructor(agent) { this.a = agent; }
  get S() { return this.a.S; }
  get cfg() { return this.a.cfg.topics; }
  rand() { return (this.a.rand || Math.random)(); }

  bank() { return (this.S.bank ||= []); }
  fresh() { return this.bank().filter(t => t.status === 'fresh' && !isBlocked(t.topic)); }

  add(ideas, { front = false } = {}) {
    const seen = new Set(this.bank().map(t => t.topic.toLowerCase()));
    const added = [];
    for (const i of ideas) {
      const topic = String(i.topic || '').trim().slice(0, 120);
      if (!topic || isBlocked(topic) || seen.has(topic.toLowerCase())) continue;
      seen.add(topic.toLowerCase());
      added.push({ topic, family: String(i.family || 'Wildcard').slice(0, 60), criterion: String(i.criterion || '').slice(0, 80), research: !!i.research, status: 'fresh', addedAt: Date.now(), mine: !!i.mine, ...(i.scout ? { scout: true, trend: String(i.trend || '').slice(0, 60) } : {}) });
    }
    if (front) this.S.bank = [...added, ...this.bank()]; else this.bank().push(...added);
    // keep the bank from growing forever: drop the oldest used ideas
    const used = this.bank().filter(t => t.status !== 'fresh');
    if (used.length > 400) { const drop = new Set(used.slice(0, used.length - 400)); this.S.bank = this.bank().filter(t => !drop.has(t)); }
    this.a.save();
    return added;
  }

  async refill(force = false) {
    const min = this.cfg.bank_min || 20;
    if (!force && this.fresh().length >= min) return [];
    const c = this.a.clock();
    const used = this.bank().map(t => t.topic);
    const out = await this.a.ai.generate(bankPrompt({ cfg: this.a.cfg, n: 40, used, dateText: `${c.weekday}, ${c.date}` }), { json: true });
    return this.add(out?.ideas || []);
  }

  // Pick the next topic: your own ideas first, then fresh trend-scout ideas, then ~70% from the families that score best, ~30% tests.
  pick() {
    const fresh = this.fresh();
    if (!fresh.length) return null;
    const mine = fresh.find(t => t.mine);
    if (mine) return mine;
    // then today's trend-scout ideas, while they are still timely (2 days)
    const hot = fresh.find(t => t.scout && Date.now() - (t.addedAt || 0) < 48 * 3600000);
    if (hot) return hot;
    const drafts = Object.values(this.S.drafts).sort((a, b) => b.createdAt - a.createdAt);
    const lastFam = drafts[0]?.family;
    let pool = fresh.filter(t => t.family !== lastFam);
    if (!pool.length) pool = fresh;
    const scores = familyScores(this.S.drafts);
    const proven = pool.filter(t => scores[t.family]?.n >= 2);
    const explore = !proven.length || this.rand() < (this.cfg.explore_share ?? 0.3);
    if (explore) {
      // test the families that have been tried least
      const count = f => drafts.filter(d => d.family === f && d.status !== 'skipped').length;
      const least = Math.min(...pool.map(t => count(t.family)));
      const cands = pool.filter(t => count(t.family) === least);
      return cands[Math.floor(this.rand() * cands.length)];
    }
    const weight = t => Math.max(0.1, scores[t.family].avg);
    const total = proven.reduce((s, t) => s + weight(t), 0);
    let r = this.rand() * total;
    for (const t of proven) { r -= weight(t); if (r <= 0) return t; }
    return proven.at(-1);
  }

  // Read your recent posts' numbers ($0.001 each) and score the tier lists that are at least a day old.
  async learn() {
    const posted = Object.values(this.S.drafts).filter(d => d.postedId && d.score == null && d.postedAt);
    if (!posted.length) return 0;
    const dayAgo = this.a.now() - 86400000;
    if (!posted.some(d => new Date(d.postedAt) <= dayAgo)) return 0;
    if (!this.S.me) this.S.me = await this.a.x.me();
    const posts = await this.a.x.myPosts(this.S.me.id, 40);
    const byId = Object.fromEntries(posts.map(p => [p.id, p.public_metrics]));
    let n = 0;
    for (const d of posted) {
      if (new Date(d.postedAt) > dayAgo || !byId[d.postedId]) continue;
      d.metrics = byId[d.postedId];
      d.score = postScore(d.metrics);
      if (d.score == null) d.score = 0;
      n++;
    }
    this.a.save();
    return n;
  }

  leaderboard() {
    const s = familyScores(this.S.drafts);
    return Object.entries(s).sort((a, b) => b[1].avg - a[1].avg);
  }
}
