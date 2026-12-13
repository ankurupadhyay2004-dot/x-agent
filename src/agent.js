import fs from 'node:fs';
import { execFile } from 'node:child_process';
import path from 'node:path';
import { ROOT, log, warn, sleep, zonedParts, toMin, fmt12, shortId } from './util.js';
import { tierListPrompt, replyPrompt, mentionReplyPrompt, trendsPrompt, weeklyPrompt, screenshotReplyPrompt, planPrompt, reviewPrompt } from './ai.js';
import { replyIntent, postUrl } from './x.js';
import { toCardData } from './render.js';
import { Topics, isBlocked, formatScores } from './topics.js';
import { fitCaption, imageTitle, FORMAT_NAMES, FORMAT_WORDS, PROMPTS, shapeFormat, hintedFormat, pickFormats } from './formats.js';
import { Scout } from './scout.js';

const IMG_DIR = path.join(ROOT, 'data', 'images');
const escHtml = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const RESEARCH_HINT = /(under|below|best|top \d|price|₹|\brs\b|buy|budget|\bvs\b|cheapest|affordable)/i;

// /update: git pull in the app folder; reinstall packages only if they changed
const run = (cmd, args, timeout = 120000) => new Promise((res, rej) => execFile(cmd, args, { cwd: ROOT, timeout }, (e, out, err) => e ? rej(new Error((err || e.message).trim())) : res(String(out).trim())));
async function selfUpdate() {
  const before = await run('git', ['rev-parse', '--short', 'HEAD']);
  await run('git', ['pull', '--ff-only', '-q']);
  const head = await run('git', ['log', '--oneline', '-1']);
  if (head.startsWith(before)) return { changed: false, head };
  const files = await run('git', ['diff', '--name-only', before, 'HEAD']);
  if (/package(-lock)?\.json/.test(files)) await run('npm', ['install', '--omit=dev', '--no-audit', '--no-fund'], 600000);
  return { changed: true, head };
}

export class Agent {
  constructor({ cfg, store, x, tg, ai, render, now = () => new Date() }) {
    Object.assign(this, { cfg, store, x, tg, ai, render, now });
    this.running = false;
    this.jobs = new Set();
    this.rulesVersion = 0;
    this.budgetWarned = null;
    this.x.onCost = (kind, n) => this.cost(kind, n);
    this.topics = new Topics(this);
    this.scout = new Scout(this);
    fs.mkdirSync(IMG_DIR, { recursive: true });
    if (!Array.isArray(this.store.data.watch)) this.store.data.watch = [...(cfg.watch?.accounts || [])].map(h => h.replace(/^@/, '').toLowerCase());
  }
  get S() { return this.store.data; }
  // "manual": the bot sends you finished posts and you post them on X yourself (no X API, no X cost).
  // "api": the agent posts, reads mentions and watches accounts through the X API.
  get manual() { return (this.cfg.mode || 'manual') !== 'api'; }
  save() { this.store.save(); }
  clock() { return zonedParts(this.cfg.timezone, this.now()); }

  /* ---------------- budget ---------------- */
  cost(kind, n = 1) {
    const b = this.cfg.budget, d = this.clock().date;
    const price = { read: b.price_post_read, owned: b.price_owned_read, post: b.price_post_create, reply: b.price_reply_summoned }[kind] || 0;
    const s = this.S.spend[d] = this.S.spend[d] || { read: 0, owned: 0, post: 0, reply: 0, usd: 0 };
    s[kind] = (s[kind] || 0) + n; s.usd = +(s.usd + n * price).toFixed(4);
    const keys = Object.keys(this.S.spend).sort(); while (keys.length > 60) delete this.S.spend[keys.shift()];
    this.save();
    if (!this.underBudget() && this.budgetWarned !== d) {
      this.budgetWarned = d;
      this.tg.text(null, `Daily X budget of $${b.daily_usd_cap} reached. Live reply alerts are paused until tomorrow. Approved posts and mention replies still go out. Change the cap in config.json.`).catch(() => {});
    }
  }
  spendToday() { return this.S.spend[this.clock().date] || { read: 0, owned: 0, post: 0, reply: 0, usd: 0 }; }
  underBudget() { return this.spendToday().usd < this.cfg.budget.daily_usd_cap; }

  /* ---------------- lifecycle ---------------- */
  async start() {
    this.running = true;
    log('agent: starting');
    this.loops = [
      this.tg.poll(u => this.onUpdate(u), { shouldRun: () => this.running }),
      this.watchLoop(),
      this.tickLoop()
    ];
    const hint = this.manual ? 'Manual mode: I send you finished posts at their times and you post them on X. Send /help for commands.' : this.x.connected() ? 'Send /help for commands.' : 'First, connect your X account: send /connect.';
    await this.tg.text(null, `X agent is running.\n${this.statusText()}\n${hint}`, undefined, { silent: true }).catch(e => warn(e.message));
  }
  stop() { this.running = false; }
  async tickLoop() { while (this.running) { await this.tick().catch(e => warn('tick error', e.message)); await sleep(30000); } }
  once(name, fn) {
    if (this.jobs.has(name)) return;
    this.jobs.add(name);
    return Promise.resolve().then(fn).catch(e => {
      warn(`${name} failed:`, e.message);
      // Tell you about a failing job at most once every 6 hours, so a broken key doesn't spam you.
      const key = name.split(':')[0], last = (this.errNotified ||= {})[key] || 0;
      if (Date.now() - last > 6 * 3600000) { this.errNotified[key] = Date.now(); this.tg.text(null, `Something went wrong (${key}): ${e.message}`).catch(() => {}); }
    }).finally(() => this.jobs.delete(name));
  }

  async tick() {
    if (this.S.paused) return;
    const c = this.clock(), L = this.S.lastRun;
    if (c.minutes >= toMin(this.cfg.drafts_at) && L.plan !== c.date) { L.plan = c.date; this.save(); this.once('plan', () => this.planDay()); }
    const due = d => d.date < c.date || (d.date === c.date && d.slot && toMin(d.slot) <= c.minutes);
    for (const d of Object.values(this.S.drafts)) {
      if (this.manual) {
        // send the ready-to-post package at the slot time (or when a snooze ends)
        if ((d.status === 'pending' || d.status === 'approved') && !d.trend && !d.readySent && d.slot && due(d)) this.once('ready:' + d.id, () => this.sendReady(d.id));
        if (d.status === 'ready' && d.remindAt && this.now() >= new Date(d.remindAt)) { d.remindAt = null; this.once('ready:' + d.id, () => this.sendReady(d.id)); }
        // a day after you post, ask how it did (that feeds the topic learning)
        const rateAfter = (this.cfg.manual?.ask_rating_after_hours ?? 24) * 3600000;
        if (d.status === 'posted_by_hand' && d.postedAt && !d.ratingAsked && this.now() - new Date(d.postedAt) >= rateAfter) this.once('rate:' + d.id, () => this.askRating(d.id));
      } else if (d.status === 'approved' && due(d)) this.once('post:' + d.id, () => this.postDraft(d.id));
    }
    const xOK = !this.manual && this.x.connected();
    if (xOK && this.cfg.mentions?.enabled) {
      const every = (this.cfg.mentions.check_every_minutes || 2) * 60000;
      if (!L.mentionsAt || this.now() - new Date(L.mentionsAt) >= every) { L.mentionsAt = this.now().toISOString(); this.save(); this.once('mentions', () => this.checkMentions()); }
    }
    // trend scout: reads today's trends before the morning drafts and queues the best ideas
    if (this.cfg.scout?.enabled && c.minutes >= toMin(this.cfg.scout.at) && L.scout !== c.date) { L.scout = c.date; this.save(); this.once('scout', () => this.scout.run()); }
    if (this.cfg.trends?.enabled && c.minutes >= toMin(this.cfg.trends.at) && L.trends !== c.date) { L.trends = c.date; this.save(); this.once('trends', () => this.sendTrends()); }
    const w = this.cfg.weekly_report;
    if ((xOK || this.manual) && w?.enabled && c.weekday === w.day && c.minutes >= toMin(w.at) && L.weekly !== c.date) { L.weekly = c.date; this.save(); this.once('weekly', () => this.sendWeekly()); }
  }

  /* ---------------- posts: drafts, approval, posting ---------------- */
  randomFamily() {
    const fams = this.cfg.topics.families;
    return fams[Math.floor((this.rand || Math.random)() * fams.length)];
  }
  // Next post: a topic from the bank (refilled by the AI when it runs low), or a random family as a fallback.
  async nextTopic() {
    if (!this.topics.fresh().length) await this.topics.refill().catch(e => warn('topic bank refill failed:', e.message));
    const t = this.topics.pick();
    if (t) { t.status = 'used'; this.save(); return { topic: t.topic, family: t.family, criterion: t.criterion, research: t.research }; }
    return { category: this.randomFamily(), family: this.randomFamily(), research: false };
  }
  slotLabel(d) {
    if (!d.slot) return 'not scheduled';
    const c = this.clock();
    const day = d.date === c.date ? 'Today' : d.date > c.date ? 'Tomorrow' : d.date;
    return `${day} ${fmt12(d.slot)}`;
  }
  nextFreeSlot() {
    const c = this.clock();
    const taken = new Set(Object.values(this.S.drafts).filter(d => d.status !== 'skipped').map(d => `${d.date} ${d.slot}`));
    for (const t of this.cfg.post_times) if (toMin(t) > c.minutes + 5 && !taken.has(`${c.date} ${t}`)) return { date: c.date, slot: t };
    const tomorrow = zonedParts(this.cfg.timezone, new Date(this.now().getTime() + 86400000)).date;
    for (const t of this.cfg.post_times) if (!taken.has(`${tomorrow} ${t}`)) return { date: tomorrow, slot: t };
    return { date: c.date, slot: null };
  }
  async planDay() {
    const c = this.clock();
    // 1) learn from posts that are at least a day old, 2) top up the topic bank, 3) draft today's slots
    await this.topics.learn().catch(e => warn('learning from your posts failed:', e.message));
    await this.topics.refill().catch(e => warn('topic bank refill failed:', e.message));
    const slots = this.cfg.post_times.filter(t => toMin(t) > c.minutes + 10 && !Object.values(this.S.drafts).some(d => d.date === c.date && d.slot === t && d.status !== 'skipped'));
    // today's mix of formats (tier lists, bell curves, 2x2 graphs, icebergs), tuned by your ratings
    const formats = pickFormats(slots.length, { cfg: this.formatsCfg(), drafts: this.S.drafts, rand: this.rand || Math.random });
    const skipped = [];
    for (const [i, t] of slots.entries()) {
      // if one idea fails (for example it touches a no-go topic), move on to the next idea instead of stopping the day
      for (let attempt = 0; attempt < 2; attempt++) {
        const next = await this.nextTopic();
        try { await this.makeDraft({ ...next, format: hintedFormat(next.topic, this.formatsCfg().enabled) || formats[i], date: c.date, slot: t }); break; }
        catch (e) {
          if (/^Telegram /.test(e.message)) throw e;
          warn('draft failed:', e.message); skipped.push(e.message);
        }
      }
    }
    if (skipped.length) await this.tg.text(null, `Heads up: I skipped ${skipped.length} idea${skipped.length > 1 ? 's' : ''} this morning and used the next one in the queue instead.\n- ${skipped.slice(0, 4).join('\n- ')}`).catch(() => {});
  }
  formatsCfg() { const f = this.cfg.formats || {}; return { enabled: f.enabled || ['tier'], tier_min_per_day: f.tier_min_per_day ?? 2, explore_share: f.explore_share ?? 0.3 }; }
  async makeDraft({ category, topic, family, criterion, research, trend = false, date, slot, replaces, format = 'tier', locked = false }) {
    const c = this.clock();
    if (topic && isBlocked(topic)) throw new Error(`"${topic}" touches a no-go topic (politics, religion, caste, crypto, medical, war), so I won't post it`);
    let fmt = PROMPTS[format] ? format : 'tier';
    const brain = this.cfg.brain || {};
    // 1) the editor: decide the angle, the format that fits, the tier labels and how many items, before writing
    let plan = null;
    if (brain.plan !== false) {
      const enabled = this.formatsCfg().enabled;
      const p = await this.ai.generate(planPrompt({ cfg: this.cfg, topic, category, criterion, suggested: fmt, locked, enabled: locked ? [fmt] : [...new Set([...enabled, fmt])] }), { json: true }).catch(e => { warn('planning failed:', e.message); return null; });
      if (p && p.angle) {
        if (!locked && PROMPTS[p.format] && (enabled.includes(p.format) || p.format === fmt)) fmt = p.format;
        const n = Math.round(+p.count);
        plan = { angle: String(p.angle).slice(0, 240), criterion: String(p.criterion || '').slice(0, 120), why: String(p.why || '').slice(0, 160), count: n >= 3 && n <= 20 ? n : null,
          tier_labels: fmt === 'tier' && Array.isArray(p.tier_labels) ? p.tier_labels.map(x => String(x).trim().slice(0, 16)).filter(Boolean).slice(0, 6) : [],
          hook_idea: String(p.hook_idea || '').slice(0, 120), contrarian: (Array.isArray(p.contrarian) ? p.contrarian : []).map(x => String(x).slice(0, 140)).slice(0, 3), gems: (Array.isArray(p.gems) ? p.gems : []).map(x => String(x).slice(0, 60)).slice(0, 3) };
      }
    }
    // 2) the writer
    const ask = f => this.ai.generate(PROMPTS[f]({ cfg: this.cfg, category, topic, criterion, research, avoid: this.S.hooks, dateText: `${c.weekday}, ${c.date}`, plan: f === fmt ? plan : null }), { search: !!research, json: true });
    let res = await ask(fmt);
    if (res?.hook === 'SKIP' || isBlocked(res?.hook)) throw new Error(`skipped "${topic || category}": it touches a no-go topic`);
    let body = res?.hook ? shapeFormat(fmt, res) : null;
    if (!body && fmt !== 'tier') {
      // the new format didn't come out right: fall back to a tier list for this topic
      warn(`${fmt} format failed for "${topic || category}", making a tier list instead`);
      fmt = 'tier'; res = await ask('tier');
      if (res?.hook === 'SKIP' || isBlocked(res?.hook)) throw new Error(`skipped "${topic || category}": it touches a no-go topic`);
      body = res?.hook ? shapeFormat('tier', res) : null;
    }
    if (!body) throw new Error('the AI did not return a usable post');
    // 3) the critic: check placements, labels, hook and caption like a skeptical reader, and fix what's off
    let reviewed = null, score = null;
    if (brain.review !== false) {
      const draft = Object.fromEntries(Object.entries(res).filter(([k]) => !k.startsWith('_')));
      const rv = await this.ai.generate(reviewPrompt({ cfg: this.cfg, format: fmt, plan, draft }), { json: true }).catch(e => { warn('review failed:', e.message); return null; });
      if (rv && Number.isFinite(+rv.score)) score = Math.max(1, Math.min(10, Math.round(+rv.score)));
      if (rv && rv.ok === true) reviewed = 'ok';
      else if (rv && rv.hook && rv.hook !== 'SKIP' && !isBlocked(rv.hook)) {
        const fixed = shapeFormat(fmt, rv);
        if (fixed) { res = { ...res, ...rv }; body = fixed; reviewed = 'fixed'; }
      }
    }
    const d = {
      id: shortId(), date, slot: trend ? null : slot, status: 'pending', category: category || '', topic: topic || '', family: family || category || 'Wildcard', criterion: criterion || '', research: !!research, trend: !!trend,
      hook: String(res.hook).trim().slice(0, 200), title: imageTitle(res.title, res.hook), question: String(res.question || '').trim().slice(0, 100), subtitle: String(res.subtitle || '').slice(0, 100),
      format: fmt, ...body, caption: fitCaption(res.caption),
      check: (res._noSearch ? 'No live web check (free Gemini key): confirm the items and prices. ' : '') + String(res.check || ''), sources: (res._sources || []).slice(0, 5), createdAt: Date.now(),
      plan, reviewed, score, locked: !!locked
    };
    if (replaces && this.S.drafts[replaces]) this.S.drafts[replaces].status = 'skipped';
    // remaking the same topic: the older, not-yet-posted draft is skipped so the same post never goes out twice
    const dupes = replaces ? [] : this.sameTopicDrafts(d);
    for (const o of dupes) { o.status = 'skipped'; if (o.msgId) this.tg.setButtons(null, o.msgId, [[{ text: '🗑 Skipped: you made a newer one', callback_data: 'noop' }]]).catch(() => {}); }
    this.S.drafts[d.id] = d;
    this.S.hooks.push(d.hook); if (this.S.hooks.length > 200) this.S.hooks = this.S.hooks.slice(-200);
    await this.renderDraft(d);
    this.save();
    await this.sendDraft(d);
    if (dupes.length) await this.tg.text(null, `Skipped ${dupes.length} older draft${dupes.length > 1 ? 's' : ''} on the same topic, so it doesn't go out twice: ${dupes.map(o => `"${o.title || o.hook}"`).join(', ')}`);
    return d;
  }
  sameTopicDrafts(d) {
    const STOP = new Set(['ranking', 'ranked', 'rank', 'tier', 'tiers', 'list', 'best', 'worst', 'from', 'with', 'that', 'this', 'your', 'their', 'what', 'which', 'most', 'into', 'about', 'every', 'popular', 'based', 'plus', 'graph', 'curve', 'iceberg', 'mapped']);
    const words = t => new Set(String(t || '').toLowerCase().replace(/'s\b/g, '').split(/[^a-z0-9]+/).filter(w => w.length > 3 && !STOP.has(w)));
    const a = words(d.topic || d.hook);
    return Object.values(this.S.drafts).filter(o => {
      if (o.id === d.id || !['pending', 'approved', 'ready'].includes(o.status)) return false;
      const b = words(o.topic || o.hook); const shared = [...a].filter(w => b.has(w)).length;
      return shared >= 2 && shared / Math.min(a.size, b.size) >= 0.6;
    });
  }
  async renderDraft(d) {
    const png = await this.render(toCardData(d, this.cfg));
    d.image = path.join(IMG_DIR, `${d.id}.png`);
    fs.writeFileSync(d.image, png);
    return png;
  }
  // the text you post above the image: the AI's caption, or the hook plus the question for older drafts
  postText(d) { return d.caption || (d.question ? `${d.hook}\n\n${d.question}` : d.hook); }
  draftButtons(d) {
    if (d.trend) return [
      [{ text: '✍️ Open X with the text', url: `https://x.com/intent/tweet?text=${encodeURIComponent(this.postText(d))}` }],
      [{ text: '✅ I posted it', callback_data: `h:${d.id}` }, { text: '🔁 New version', callback_data: `n:${d.id}` }],
      [{ text: '✏️ Edit text', callback_data: `e:${d.id}` }, { text: '🗑 Skip', callback_data: `s:${d.id}` }]
    ];
    if (this.manual) return [
      [{ text: '📤 Send it ready to post now', callback_data: `rn:${d.id}` }],
      [{ text: '🔁 New version', callback_data: `n:${d.id}` }, { text: '✏️ Edit text', callback_data: `e:${d.id}` }, { text: '🗑 Skip', callback_data: `s:${d.id}` }]
    ];
    if (d.status === 'approved') return [[{ text: `✅ Approved for ${this.slotLabel(d)}`, callback_data: 'noop' }], [{ text: '🚀 Post now', callback_data: `p:${d.id}` }, { text: '↩️ Undo', callback_data: `u:${d.id}` }]];
    return [
      [{ text: d.slot ? `✅ Approve for ${fmt12(d.slot)}` : '✅ Approve', callback_data: `a:${d.id}` }, { text: '🚀 Post now', callback_data: `p:${d.id}` }],
      [{ text: '🔁 New version', callback_data: `n:${d.id}` }, { text: '✏️ Edit text', callback_data: `e:${d.id}` }, { text: '🗑 Skip', callback_data: `s:${d.id}` }]
    ];
  }
  async sendDraft(d) {
    const e = escHtml;
    const lines = [`📝 <b>Post text</b> (tap to copy):\n<code>${e(this.postText(d))}</code>`, ''];
    if (d.trend) lines.push('Trend post: X does not allow automated posts about trending topics, so post this one yourself. Save the image, tap "Open X with the text", attach the image and post.');
    else if (this.manual) lines.push(d.slot ? `🗓 I'll send it ready to post at ${this.slotLabel(d)}.` : '🗓 Tap "Send it ready to post now" when you want it.');
    else lines.push(`🗓 Goes out: ${this.slotLabel(d)}`);
    lines.push(`🎨 ${FORMAT_NAMES[d.format || 'tier']}${d.family ? ` · ${e(d.family)}` : ''}`);
    if (d.plan?.angle) lines.push(`🧠 Angle: ${e(d.plan.angle)}${d.reviewed === 'fixed' ? ' (the critic fixed some placements)' : ''}`);
    if (d.score) lines.push(`🔥 Scroll-stop score: ${d.score}/10${d.reviewed === 'fixed' ? ' (after the critic rewrote it)' : ''}`);
    const check = (d.check || '').trim();
    if (check && !/^nothing to check\.?$/i.test(check)) lines.push(`✅ <b>Check before posting:</b> ${e(check)}`);
    if (d.sources?.length) lines.push(`Sources: ${d.sources.slice(0, 3).map(e).join(' , ')}`);
    const msg = await this.tg.photo(null, fs.readFileSync(d.image), lines.join('\n'), this.draftButtons(d), { html: true });
    d.msgId = msg.message_id; this.save();
  }
  async postDraft(id) {
    const d = this.S.drafts[id];
    if (!d || d.status === 'posted' || d.status === 'skipped') return;
    if (d.trend) return this.tg.text(null, 'Trend posts go out by hand. Use "Open X with the text" on the draft.');
    try {
      const mediaId = await this.x.uploadImage(fs.readFileSync(d.image));
      const p = await this.x.post({ text: this.postText(d), mediaIds: [mediaId] });
      d.status = 'posted'; d.postedId = p.id; d.postedAt = this.now().toISOString(); this.save();
      const url = postUrl(this.S.me?.username, p.id);
      await this.tg.setButtons(null, d.msgId, [[{ text: '✅ Posted. View on X', url }]]);
      await this.tg.text(null, `Posted: ${d.hook}\n${url}\nReply to the first comments in the next 30 minutes.`);
    } catch (e) {
      d.status = 'failed'; d.error = e.message; this.save();
      await this.tg.text(null, `Couldn't post "${d.hook}": ${e.message}`, [[{ text: '🔁 Try again', callback_data: `p:${d.id}` }]]);
    }
  }

  /* ---------------- fast replies: live feed ---------------- */
  watchRules() {
    const handles = this.S.watch || [];
    const tail = this.cfg.watch?.skip_replies_and_reposts !== false ? ' -is:retweet -is:reply' : '';
    // Optional keyword filter: only posts that mention these words are delivered (and billed).
    const kws = (this.cfg.watch?.keywords || []).map(k => String(k).trim()).filter(Boolean).map(k => /\s/.test(k) ? `"${k.replace(/"/g, '')}"` : k);
    const kw = kws.length ? ` (${kws.join(' OR ')})` : '';
    const rules = []; let cur = [];
    const build = list => `(${list.map(h => `from:${h}`).join(' OR ')})${kw}${tail}`;
    for (const h of handles) {
      if (build([...cur, h]).length > 1000 && cur.length) { rules.push(build(cur)); cur = []; }
      cur.push(h);
    }
    if (cur.length) rules.push(build(cur));
    if (this.cfg.watch?.keywords_rule) rules.push(this.cfg.watch.keywords_rule);
    return rules.map((value, i) => ({ value, tag: `xagent:${i}` }));
  }
  async watchLoop() {
    while (this.running) {
      if (this.manual) { await sleep(30000); continue; } // no live feed without the X API
      const rules = this.watchRules();
      if (!rules.length || this.S.paused || !this.underBudget()) { await sleep(30000); continue; }
      const version = this.rulesVersion;
      try {
        const r = await this.x.setRules(rules);
        log(`stream rules synced (+${r.added} -${r.removed})`);
        await this.x.stream(p => this.onWatchedPost(p), { shouldRun: () => this.running && !this.S.paused && this.underBudget() && this.rulesVersion === version });
      } catch (e) { warn('watch loop:', e.message); await sleep(30000); }
    }
  }
  async onWatchedPost(p) {
    const author = p.author?.username || p.author_id;
    if (this.S.me && p.author_id === this.S.me.id) return;
    const age = p.created_at ? Math.max(0, Math.round((this.now() - new Date(p.created_at)) / 1000)) : null;
    const out = await this.ai.generate(replyPrompt({ cfg: this.cfg, post: p.text, author }), { json: true });
    const reply = String(out?.reply || '').trim();
    if (!reply || reply === 'SKIP') return;
    const id = shortId();
    this.S.alerts[id] = { postId: p.id, author, text: p.text, reply, at: Date.now() };
    const ids = Object.keys(this.S.alerts); while (ids.length > 300) delete this.S.alerts[ids.shift()];
    this.save();
    await this.tg.text(null, `⚡ @${author} posted${age != null ? ` ${age < 90 ? age + ' s' : Math.round(age / 60) + ' min'} ago` : ''}:\n${p.text.slice(0, 500)}\n\nYour reply:\n${reply}`, this.alertButtons(id));
  }
  alertButtons(id) {
    const a = this.S.alerts[id];
    return [[{ text: '💬 Reply on X', url: replyIntent(a.postId, a.reply) }], [{ text: '🔁 Another reply', callback_data: `r:${id}` }, { text: 'Open post', url: postUrl(a.author, a.postId) }]];
  }

  /* ---------------- mentions (API replies are allowed here) ---------------- */
  async checkMentions() {
    if (!this.S.me) this.S.me = await this.x.me();
    const first = !this.S.sinceMentionId;
    const { posts, newest } = await this.x.mentions(this.S.me.id, this.S.sinceMentionId);
    if (newest) this.S.sinceMentionId = newest;
    this.save();
    if (first) return; // don't flood you with old mentions on the first run
    for (const p of posts.slice().reverse()) {
      if (p.author_id === this.S.me.id) continue;
      const author = p.author?.username || p.author_id;
      const out = await this.ai.generate(mentionReplyPrompt({ cfg: this.cfg, post: p.text, author }), { json: true });
      const reply = String(out?.reply || '').trim();
      const id = shortId();
      this.S.mentions[id] = { postId: p.id, author, text: p.text, reply, status: reply && reply !== 'SKIP' ? 'pending' : 'skipped' };
      this.save();
      if (this.S.mentions[id].status === 'skipped') continue;
      if (this.cfg.mentions?.auto_reply) {
        // Only turn this on after X approves your AI reply bot (Automation rules).
        try {
          const r = await this.x.post({ text: reply, replyTo: p.id });
          this.S.mentions[id].status = 'posted'; this.save();
          await this.tg.text(null, `🤖 Auto-replied to @${author}:\n${p.text.slice(0, 300)}\n\nReply: ${reply}`, [[{ text: 'View on X', url: postUrl(this.S.me?.username, r.id) }]]);
          continue;
        } catch (e) { warn('auto reply failed:', e.message); }
      }
      await this.tg.text(null, `💬 @${author} mentioned you:\n${p.text.slice(0, 500)}\n\nDraft reply:\n${reply}`, this.mentionButtons(id));
    }
  }
  mentionButtons(id) {
    const m = this.S.mentions[id];
    return [[{ text: '✅ Post this reply', callback_data: `m:${id}` }, { text: '🔁 Another', callback_data: `mr:${id}` }], [{ text: '✏️ Write my own', url: replyIntent(m.postId, m.reply) }, { text: '🗑 Skip', callback_data: `ms:${id}` }]];
  }

  /* ---------------- trends + weekly report ---------------- */
  async sendTrends() {
    const c = this.clock();
    const out = await this.ai.generate(trendsPrompt({ cfg: this.cfg, dateText: `${c.weekday}, ${c.date}`, categories: this.cfg.topics.families }), { search: true, json: true });
    const ideas = (out?.ideas || []).filter(t => !isBlocked(t.topic)).slice(0, 5);
    if (!ideas.length) return;
    this.S.trends = ideas; this.save();
    await this.tg.text(null, `Today's post ideas:\n${ideas.map((t, i) => `${i + 1}. ${t.topic}\n   ${t.why || ''}`).join('\n')}\n\nTap one to make a draft. Trend posts go out by hand (X rules).`, ideas.map((t, i) => [{ text: `Make post ${i + 1}: ${t.topic}`.slice(0, 60), callback_data: `t:${i}` }]));
  }
  async sendWeekly() {
    if (this.manual) return this.sendWeeklyManual();
    const me = this.S.me = await this.x.me();
    const posts = await this.x.myPosts(me.id, 50);
    const weekAgo = this.now() - 7 * 86400000;
    const week = posts.filter(p => !p.created_at || new Date(p.created_at) >= weekAgo);
    const prev = this.S.followers.at(-1);
    this.S.followers.push({ date: this.clock().date, n: me.public_metrics?.followers_count ?? null });
    this.save();
    const top = week.slice().sort((a, b) => (b.public_metrics?.impression_count || b.public_metrics?.like_count || 0) - (a.public_metrics?.impression_count || a.public_metrics?.like_count || 0)).slice(0, 3);
    const stats = {
      followers_now: me.public_metrics?.followers_count, followers_last_report: prev?.n ?? null, posts_this_week: week.length,
      totals: week.reduce((t, p) => { for (const [k, v] of Object.entries(p.public_metrics || {})) t[k] = (t[k] || 0) + v; return t; }, {}),
      top_posts: top.map(p => ({ text: p.text.slice(0, 120), metrics: p.public_metrics })),
      best_topic_families: this.topics.leaderboard().slice(0, 5).map(([f, v]) => ({ family: f, score_per_1000_views: v.avg, posts: v.n })),
      spend_usd_last_7_days: Object.entries(this.S.spend).filter(([d]) => d >= zonedParts(this.cfg.timezone, new Date(weekAgo)).date).reduce((s, [, v]) => s + v.usd, 0).toFixed(2)
    };
    const out = await this.ai.generate(weeklyPrompt({ stats }), { json: true });
    const change = stats.followers_last_report != null && stats.followers_now != null ? ` (${stats.followers_now - stats.followers_last_report >= 0 ? '+' : ''}${stats.followers_now - stats.followers_last_report})` : '';
    const board = stats.best_topic_families.length ? `\nBest topics (bookmarks + replies per 1,000 views):\n${stats.best_topic_families.map(b => `- ${b.family}: ${b.score_per_1000_views} (${b.posts} posts)`).join('\n')}\n` : '';
    await this.tg.text(null, `Weekly report\nFollowers: ${stats.followers_now ?? '?'}${change}\nPosts this week: ${stats.posts_this_week}\nX spend: $${stats.spend_usd_last_7_days}\n${board}\n${out?.report || ''}`);
  }

  /* ---------------- manual mode: you post, the bot prepares everything ---------------- */
  async sendWeeklyManual() {
    const weekAgo = this.now() - 7 * 86400000;
    const week = Object.values(this.S.drafts).filter(d => d.createdAt >= weekAgo);
    const posted = week.filter(d => d.status === 'posted_by_hand');
    const rated = posted.filter(d => d.rating);
    const stats = {
      drafts_made: week.length, posted_by_you: posted.length, skipped: week.filter(d => d.status === 'skipped').length,
      ratings: rated.map(d => ({ hook: d.hook, family: d.family, rating: ['', 'flop', 'okay', 'great'][d.rating] })),
      best_topic_families: this.topics.leaderboard().slice(0, 5).map(([f, v]) => ({ family: f, average_rating_out_of_3: v.avg, posts: v.n }))
    };
    const out = await this.ai.generate(weeklyPrompt({ stats }), { json: true }).catch(() => null);
    const board = stats.best_topic_families.length ? `\nBest topics (your ratings, 3 = great):\n${stats.best_topic_families.map(b => `- ${b.family}: ${b.average_rating_out_of_3} (${b.posts} posts)`).join('\n')}\n` : '';
    await this.tg.text(null, `Weekly report\nPosts made: ${stats.drafts_made}, posted by you: ${stats.posted_by_you}, skipped: ${stats.skipped}\n${board}\n${out?.report || ''}\n\nFor followers and views, open X > Profile > Analytics.`);
  }
  async sendReady(id) {
    const d = this.S.drafts[id];
    if (!d || d.status === 'skipped' || d.status === 'posted_by_hand') return;
    const text = this.postText(d);
    d.status = 'ready'; d.readySent = this.now().toISOString(); this.save();
    const msg = await this.tg.photo(null, fs.readFileSync(d.image), `⏰ Time to post\n\n${text}\n\n1. Tap the photo, then Share > X (or save it).\n2. Tap the post text below to copy it, paste it on X, post.\n3. Tap "I posted it".`, this.readyButtons(d));
    d.readyMsgId = msg.message_id; this.save();
    await this.tg.html(null, `<code>${escHtml(text)}</code>`);
  }
  readyButtons(d) {
    return [
      [{ text: '✍️ Open X with the text', url: `https://x.com/intent/tweet?text=${encodeURIComponent(this.postText(d))}` }],
      [{ text: '✅ I posted it', callback_data: `h:${d.id}` }, { text: '⏰ 30 min later', callback_data: `z:${d.id}` }]
    ];
  }
  async askRating(id) {
    const d = this.S.drafts[id]; if (!d) return;
    d.ratingAsked = this.now().toISOString(); this.save();
    await this.tg.text(null, `How did this one do on X?\n"${d.hook}"\nCheck its views, replies and bookmarks, then tap one.`, [[
      { text: '🔥 Great', callback_data: `rt:${d.id}:3` }, { text: '👍 Okay', callback_data: `rt:${d.id}:2` }, { text: '👎 Flop', callback_data: `rt:${d.id}:1` }]]);
  }
  // Send a screenshot of any X post (or paste its text) and get a reply to post yourself.
  async scoutScreenshot(photo) {
    await this.tg.text(null, 'Reading the trends in your screenshot…');
    const best = photo.at(-1);
    const images = [{ mimeType: 'image/jpeg', data: (await this.tg.download(best.file_id)).toString('base64') }];
    return this.scout.run({ images });
  }

  async replyHelper({ text, photo }) {
    if (text && /https?:\/\/(x|twitter)\.com\//i.test(text) && text.trim().split(/\s+/).length === 1) {
      return this.tg.text(null, 'I can\'t open X links (X doesn\'t allow that without its paid API). Send a screenshot of the post or paste its text.');
    }
    let images = [];
    if (photo) {
      const best = photo.at(-1);
      images = [{ mimeType: 'image/jpeg', data: (await this.tg.download(best.file_id)).toString('base64') }];
    }
    const out = await this.ai.generate(screenshotReplyPrompt({ cfg: this.cfg, text }), { json: true, images });
    const reply = String(out?.reply || '').trim();
    if (!reply || reply === 'SKIP') return this.tg.text(null, 'I\'d skip this one: it looks sensitive or there is nothing useful to add.');
    const id = shortId();
    this.S.helps = this.S.helps || {};
    this.S.helps[id] = { text: text || '', reply, images: images.length ? images : undefined };
    const ids = Object.keys(this.S.helps); while (ids.length > 30) delete this.S.helps[ids.shift()];
    this.save();
    await this.tg.html(null, `Your reply (tap to copy):\n<code>${escHtml(reply)}</code>`, [[{ text: '🔁 Another reply', callback_data: `hr:${id}` }]]);
  }

  /* ---------------- connecting your X account (OAuth 2.0) ---------------- */
  async startConnect() {
    if (this.x.oauth1) return this.tg.text(null, 'This agent uses your OAuth 1.0a keys from .env, so there is nothing to connect.');
    if (!this.x.client.id || !this.x.client.redirect) return this.tg.text(null, 'X_CLIENT_ID or X_REDIRECT_URI is missing in .env.');
    const { url, verifier, state } = this.x.authLink();
    this.S.oauth = { verifier, state, at: Date.now() }; this.save();
    return this.tg.text(null, '1. Tap "Authorize on X" and approve.\n2. The page you land on shows a line starting with /code. Copy it and send it here.\nThe link works for 10 minutes.', [[{ text: '🔐 Authorize on X', url }]]);
  }
  async finishConnect(text) {
    const o = this.S.oauth;
    if (!o || Date.now() - o.at > 10 * 60000) return this.tg.text(null, 'That sign-in link expired. Send /connect to get a new one.');
    let code, state;
    const m = text.match(/[?&]code=([^&\s]+)/); const st = text.match(/[?&]state=([^&\s]+)/);
    if (m) { code = decodeURIComponent(m[1]); state = st && decodeURIComponent(st[1]); }
    else { [, code, state] = text.trim().split(/\s+/); }
    if (!code) return this.tg.text(null, 'I could not find the code. Send the line that starts with /code.');
    if (state && state !== o.state) return this.tg.text(null, 'That code belongs to an older sign-in link. Send /connect and try again.');
    try {
      await this.x.exchangeCode(code, o.verifier);
      this.S.oauth = null;
      this.S.me = await this.x.me(); this.save();
      return this.tg.text(null, `Connected to X as @${this.S.me.username}. The agent will stay signed in. Send /help for commands.`);
    } catch (e) {
      return this.tg.text(null, `${e.message}\nSend /connect to try again.`);
    }
  }

  /* ---------------- Telegram commands and buttons ---------------- */
  statusText() {
    if (this.manual) {
      const queued = Object.values(this.S.drafts).filter(d => ['pending', 'approved', 'ready'].includes(d.status)).length;
      return `Manual mode (no X API costs). ${queued} post${queued === 1 ? '' : 's'} waiting for you.${this.S.paused ? ' PAUSED.' : ''}`;
    }
    const s = this.spendToday();
    const queued = Object.values(this.S.drafts).filter(d => d.status === 'approved' || d.status === 'pending').length;
    return `Watching ${this.S.watch.length} accounts. ${queued} posts waiting. Spent today: $${s.usd.toFixed(2)} of $${this.cfg.budget.daily_usd_cap}.${this.S.paused ? ' PAUSED.' : ''}`;
  }
  async onUpdate(u) {
    if (u.callback_query) return this.onButton(u.callback_query);
    if (u.message?.photo) {
      // a screenshot captioned "trends" or "ideas" goes to the trend scout; any other screenshot gets a reply written for it
      if (/\b(trend|trends|trending|ideas?|scout)\b/i.test(u.message.caption || '')) return this.once('scout-shot', () => this.scoutScreenshot(u.message.photo));
      return this.once('help:' + shortId(), () => this.replyHelper({ photo: u.message.photo, text: u.message.caption || '' }));
    }
    const text = (u.message?.text || '').trim();
    if (!text) return;
    // "Edit text" waits 10 minutes for the new text, then shows it and asks before changing the post
    const ae = this.S.awaitEdit && (typeof this.S.awaitEdit === 'string' ? { id: this.S.awaitEdit, at: 0 } : this.S.awaitEdit);
    if (ae && (!ae.at || Date.now() - ae.at > 10 * 60000)) { this.S.awaitEdit = null; this.save(); }
    else if (ae && !text.startsWith('/')) {
      const d = this.S.drafts[ae.id]; this.S.awaitEdit = null;
      if (!d) { this.save(); return; }
      this.S.pendingEdit = { id: d.id, text: text.slice(0, 280) }; this.save();
      return this.tg.html(null, `Replace the text of "<b>${escHtml(d.title || d.hook)}</b>" with this?\n\n<code>${escHtml(text.slice(0, 280))}</code>\n\n${text.includes('\n') ? 'This becomes the whole post text.' : 'This becomes the first line and the title on the image.'}`,
        [[{ text: '✅ Yes, replace', callback_data: `ey:${d.id}` }, { text: '↩️ No, keep the old text', callback_data: `en:${d.id}` }]]);
    }
    // The X sign-in page sends you back with a code: paste it here (or the whole page address).
    if (!this.manual && (/[?&]code=/.test(text) || /^\/code\b/i.test(text))) return this.finishConnect(text);
    if (!text.startsWith('/')) return this.once('help:' + shortId(), () => this.replyHelper({ text }));
    const [cmd, ...rest] = text.split(/\s+/); let arg = rest.join(' ').trim();
    switch (cmd.toLowerCase().replace(/@.*$/, '')) {
      case '/connect': return this.startConnect();
      case '/start': case '/help':
        if (this.manual) return this.tg.text(null, `Manual mode: I make the posts, you post them on X.\n\n/new <topic> make a post now, e.g. /new ranking programming languages by job value\n/new make a post from the topic bank\n/new curve <topic>, /new graph <topic>, /new iceberg <topic> pick the format\n/idea <topic> add your own idea; it goes out next\n/today today's posts\n/topics which topics and formats you rated best\n/ideas today's trending post ideas\n/scout check today's trends now and queue the best ideas\n/report weekly report now\n/pause and /resume\n/update get the latest version of me from GitHub\n\nWant a reply to someone's post? Send me a screenshot of it (or paste its text).\nWant ideas from what's trending on X? Send a screenshot of X's Trending tab with the caption: trends\n\n${this.statusText()}`);
        return this.tg.text(null, `Commands:\n/connect link your X account (once)\n/new <topic> make a post now, e.g. /new ranking programming languages by job value\n/new make a post from the topic bank\n/idea <topic> add your own idea; it goes out next\n/topics what's working and how many ideas are left\n/today see today's posts\n/watch @a @b watch accounts for fast replies\n/unwatch @a stop watching\n/list watched accounts\n/ideas today's trending post ideas\n/scout check today's trends now and queue the best ideas\n/report weekly report now\n/spend today's X spend\n/pause and /resume\n\n${this.statusText()}`);
      case '/new': {
        // "/new curve chai", "/new iceberg", "/new graph side hustles": pick the format by its first word
        const FW = { tier: 'tier', curve: 'curve', iq: 'curve', graph: 'matrix', matrix: 'matrix', iceberg: 'iceberg' };
        const first = (arg.split(/\s+/)[0] || '').toLowerCase();
        const newFormat = FW[first] || null;
        if (newFormat) arg = arg.slice(first.length).trim();
        const { date, slot } = this.nextFreeSlot();
        if (arg && isBlocked(arg)) return this.tg.text(null, 'That touches a no-go topic (politics, religion, caste, crypto, medical, war). Pick another comparison.');
        const what = newFormat ? FORMAT_NAMES[newFormat].toLowerCase() : 'post';
        await this.tg.text(null, `Making ${/^[aeiou]/.test(what) ? 'an' : 'a'} ${what}${arg ? ` about "${arg}"` : ' from the topic bank'}…`);
        return this.once('new', async () => { const next = arg ? { topic: arg, family: 'Your idea', research: RESEARCH_HINT.test(arg) } : await this.nextTopic(); return this.makeDraft({ ...next, format: newFormat || hintedFormat(next.topic, Object.keys(PROMPTS)) || 'tier', locked: !!newFormat, date, slot }); });
      }
      case '/scout': {
        await this.tg.text(null, 'Checking today\'s trends…');
        return this.once('scout', () => this.scout.run());
      }
      case '/idea': {
        if (!arg) return this.tg.text(null, 'Send it like: /idea ranking chai styles by how much they wake you up');
        if (isBlocked(arg)) return this.tg.text(null, 'That touches a no-go topic, so I left it out.');
        this.topics.add([{ topic: arg, family: 'Your idea', research: RESEARCH_HINT.test(arg), mine: true }], { front: true });
        return this.tg.text(null, `Added. It will be the next tier list I draft.`);
      }
      case '/topics': {
        const board = this.topics.leaderboard();
        const unit = this.manual ? 'average rating, 3 = great' : 'per 1,000 views';
        const lines = board.length ? board.map(([f, v]) => `${f}: ${v.avg} ${unit} (${v.n} posts)`).join('\n') : (this.manual ? 'No ratings yet. A day after you post, I ask how it did.' : 'No scores yet. Scores appear a day after the first posts go out.');
        const fs_ = formatScores(this.S.drafts);
        const fmtLines = Object.keys(FORMAT_NAMES).filter(f => this.formatsCfg().enabled.includes(f) || fs_[f]).map(f => `${FORMAT_NAMES[f]}: ${fs_[f] ? `${fs_[f].avg} ${unit} (${fs_[f].n} posts)` : 'not rated yet'}`).join('\n');
        return this.tg.text(null, `${this.manual ? 'What\'s working (your ratings)' : 'What\'s working (bookmarks + replies per 1,000 views)'}:\n${lines}\n\nFormats:\n${fmtLines}\n\nIdeas left in the bank: ${this.topics.fresh().length}`);
      }
      case '/today': {
        const c = this.clock();
        const list = Object.values(this.S.drafts).filter(d => d.date === c.date && d.status !== 'skipped').sort((a, b) => (a.slot || '').localeCompare(b.slot || ''));
        return this.tg.text(null, list.length ? list.map(d => `${d.slot ? fmt12(d.slot) : '—'}  ${d.status}  ${d.hook}`).join('\n') : 'No posts planned for today yet. Send /new to make one.');
      }
      case '/watch': case '/unwatch': if (this.manual) return this.tg.text(null, 'In manual mode I don\'t watch accounts (that needs the paid X API). On X, open each account and tap the bell 🔔 to get a phone alert when they post. Then send me a screenshot and I\'ll write your reply.');
      // falls through in api mode
      {
        const hs = arg.split(/[\s,]+/).map(h => h.replace(/^@/, '').toLowerCase()).filter(h => /^[a-z0-9_]{1,15}$/.test(h));
        if (!hs.length) return this.tg.text(null, `Send it like: ${cmd} @handle1 @handle2`);
        const set = new Set(this.S.watch);
        hs.forEach(h => cmd === '/watch' ? set.add(h) : set.delete(h));
        this.S.watch = [...set]; this.rulesVersion++; this.save();
        return this.tg.text(null, `${cmd === '/watch' ? 'Watching' : 'Stopped watching'} ${hs.map(h => '@' + h).join(', ')}. Now watching ${this.S.watch.length} accounts.`);
      }
      case '/list': return this.tg.text(null, this.S.watch.length ? this.S.watch.map(h => '@' + h).join('\n') : 'Not watching anyone yet. Use /watch @handle.');
      case '/ideas': return this.once('trends', () => this.sendTrends());
      case '/report': return this.once('weekly', () => this.sendWeekly());
      case '/spend': if (this.manual) return this.tg.text(null, 'Manual mode: no X API costs. Only the AI and the server cost money.');
      { const s = this.spendToday(); return this.tg.text(null, `Today: $${s.usd.toFixed(3)} of $${this.cfg.budget.daily_usd_cap}\nPosts read: ${s.read}\nOwn data reads: ${s.owned}\nPosts made: ${s.post}\nReplies made: ${s.reply}`); }
      case '/update': {
        // pull the latest version from GitHub and restart (the service comes straight back up)
        await this.tg.text(null, 'Checking GitHub for a new version…');
        let r; try { r = await (this.updater || selfUpdate)(); } catch (e) { return this.tg.text(null, `Update failed: ${String(e.message || e).slice(0, 300)}`); }
        if (!r.changed) return this.tg.text(null, `Already up to date (${r.head}).`);
        this.save();
        await this.tg.text(null, `Updated to ${r.head}. Restarting, back in about 15 seconds.`);
        if (!this.updater) setTimeout(() => process.exit(0), 1500);
        return;
      }
      case '/pause': this.S.paused = true; this.save(); return this.tg.text(null, 'Paused. Nothing will be posted and live alerts are off. Send /resume to continue.');
      case '/resume': this.S.paused = false; this.save(); return this.tg.text(null, `Running again. ${this.statusText()}`);
      default: return this.tg.text(null, 'I didn\'t get that. Send /help for commands.');
    }
  }
  async onButton(q) {
    const [kind, id] = String(q.data || '').split(':');
    const d = this.S.drafts[id];
    switch (kind) {
      case 'noop': return this.tg.answer(q.id);
      case 'a': if (!d) break; d.status = 'approved'; this.save(); await this.tg.setButtons(null, d.msgId, this.draftButtons(d)); return this.tg.answer(q.id, `Approved for ${this.slotLabel(d)}`);
      case 'u': if (!d) break; d.status = 'pending'; this.save(); await this.tg.setButtons(null, d.msgId, this.draftButtons(d)); return this.tg.answer(q.id, 'Back to pending');
      case 'p': if (!d) break; d.status = 'approved'; this.save(); this.tg.answer(q.id, 'Posting…'); return this.once('post:' + d.id, () => this.postDraft(d.id));
      case 'h': if (!d) break; d.status = 'posted_by_hand'; d.postedAt = this.now().toISOString(); this.save(); await this.tg.setButtons(null, d.readyMsgId || d.msgId, [[{ text: '✅ Posted by you', callback_data: 'noop' }]]); return this.tg.answer(q.id, 'Nice. Reply to the first comments in the next 30 minutes.');
      case 'rn': if (!d) break; this.tg.answer(q.id, 'Sending it…'); return this.once('ready:' + d.id, () => this.sendReady(d.id));
      case 'z': if (!d) break; d.remindAt = new Date(this.now().getTime() + 30 * 60000).toISOString(); this.save(); await this.tg.setButtons(null, d.readyMsgId, [[{ text: '⏰ I\'ll send it again in 30 min', callback_data: 'noop' }]]); return this.tg.answer(q.id, 'Okay, 30 minutes');
      case 'rt': {
        const r = Number(String(q.data).split(':')[2]); if (!d || ![1, 2, 3].includes(r)) break;
        d.rating = r; d.score = r; this.save();
        await this.tg.setButtons(null, q.message?.message_id, [[{ text: ['', '👎 Flop', '👍 Okay', '🔥 Great'][r] + ' — saved', callback_data: 'noop' }]]);
        return this.tg.answer(q.id, 'Saved. I\'ll make more of what works.');
      }
      case 'hr': {
        const h = this.S.helps?.[id]; if (!h) break;
        this.tg.answer(q.id, 'Writing another…');
        const out = await this.ai.generate(screenshotReplyPrompt({ cfg: this.cfg, text: h.text }) + `\nWrite something different from: "${h.reply}"`, { json: true, images: h.images || [] });
        if (out?.reply && out.reply !== 'SKIP') { h.reply = out.reply; this.save(); }
        return this.tg.html(null, `Another reply (tap to copy):\n<code>${escHtml(h.reply)}</code>`, [[{ text: '🔁 Another reply', callback_data: `hr:${id}` }]]);
      }
      case 's': if (!d) break; d.status = 'skipped'; this.save(); await this.tg.setButtons(null, d.msgId, [[{ text: '🗑 Skipped', callback_data: 'noop' }]]); return this.tg.answer(q.id, 'Skipped');
      case 'e': if (!d) break; this.S.awaitEdit = { id: d.id, at: Date.now() }; this.save(); await this.tg.answer(q.id); return this.tg.text(null, 'Send a new first line (it is also the title on the image), or send the whole post text to replace it. I\'ll show it to you before changing anything (this waits 10 minutes).');
      case 'ey': {
        const pe = this.S.pendingEdit; this.S.pendingEdit = null; this.save();
        await this.tg.setButtons(null, q.message?.message_id, [[{ text: pe && d && pe.id === d.id ? '✅ Replaced' : 'This edit expired', callback_data: 'noop' }]]);
        if (!d || !pe || pe.id !== d.id) return this.tg.answer(q.id, 'Nothing to change');
        const text = pe.text;
        // one line replaces the first line of the post (and the title on the image); several lines replace the whole post text
        if (text.includes('\n')) { d.caption = text; d.hook = text.split('\n')[0].slice(0, 200); }
        else { const rest = this.postText(d).split('\n').slice(1).join('\n'); d.hook = text.slice(0, 200); d.title = imageTitle(text, text); d.caption = fitCaption(rest ? `${text}\n${rest}` : text); }
        await this.tg.answer(q.id, 'Replaced');
        await this.renderDraft(d); this.save();
        return this.sendDraft(d);
      }
      case 'en': { this.S.pendingEdit = null; this.save(); await this.tg.setButtons(null, q.message?.message_id, [[{ text: '↩️ Kept the old text', callback_data: 'noop' }]]); return this.tg.answer(q.id, 'Kept the old text'); }
      case 'n': if (!d) break; this.tg.answer(q.id, 'Making a new version…'); await this.tg.setButtons(null, d.msgId, [[{ text: '🔁 Replaced by a new version', callback_data: 'noop' }]]);
        return this.once('new:' + d.id, () => this.makeDraft({ category: d.category, topic: d.topic || null, family: d.family, criterion: d.criterion, research: d.research, trend: d.trend, date: d.date, slot: d.slot, replaces: d.id, format: d.format || 'tier', locked: !!d.locked }));
      case 'r': {
        const a = this.S.alerts[id]; if (!a) break;
        this.tg.answer(q.id, 'Writing another…');
        const out = await this.ai.generate(replyPrompt({ cfg: this.cfg, post: a.text, author: a.author }) + `\nWrite something different from: "${a.reply}"`, { json: true });
        if (out?.reply && out.reply !== 'SKIP') { a.reply = out.reply; this.save(); }
        return this.tg.text(null, `Another reply for @${a.author}:\n${a.reply}`, this.alertButtons(id));
      }
      case 'm': {
        const m = this.S.mentions[id]; if (!m || m.status !== 'pending') break;
        try { const p = await this.x.post({ text: m.reply, replyTo: m.postId }); m.status = 'posted'; this.save(); await this.tg.setButtons(null, q.message?.message_id, [[{ text: '✅ Replied. View on X', url: postUrl(this.S.me?.username, p.id) }]]); return this.tg.answer(q.id, 'Replied'); }
        catch (e) { return this.tg.text(null, `Couldn't reply: ${e.message}`); }
      }
      case 'mr': {
        const m = this.S.mentions[id]; if (!m) break;
        const out = await this.ai.generate(mentionReplyPrompt({ cfg: this.cfg, post: m.text, author: m.author }) + `\nWrite something different from: "${m.reply}"`, { json: true });
        if (out?.reply && out.reply !== 'SKIP') { m.reply = out.reply; m.status = 'pending'; this.save(); }
        await this.tg.answer(q.id);
        return this.tg.text(null, `New draft reply to @${m.author}:\n${m.reply}`, this.mentionButtons(id));
      }
      case 'ms': { const m = this.S.mentions[id]; if (!m) break; m.status = 'skipped'; this.save(); await this.tg.setButtons(null, q.message?.message_id, [[{ text: '🗑 Skipped', callback_data: 'noop' }]]); return this.tg.answer(q.id, 'Skipped'); }
      case 't': {
        const idea = this.S.trends?.[+id]; if (!idea) break;
        this.tg.answer(q.id, 'Making a draft…');
        const { date, slot } = this.nextFreeSlot();
        return this.once('new', () => this.makeDraft({ topic: idea.topic, family: 'Trend', research: true, trend: true, date, slot }));
      }
    }
    return this.tg.answer(q.id, 'That item has expired.');
  }
}
