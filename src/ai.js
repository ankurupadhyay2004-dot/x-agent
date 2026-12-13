import { parseJsonLoose, sleep, warn } from './util.js';

// Google Gemini wrapper: retries when the free model is busy and falls back to lighter models.
export class AI {
  constructor(env, cfg) {
    this.base = (env.GEMINI_API_BASE || 'https://generativelanguage.googleapis.com').replace(/\/$/, '');
    this.key = env.GEMINI_API_KEY;
    this.models = cfg.gemini_models || ['gemini-flash-latest'];
  }
  async generate(prompt, { search = false, json = true, system, images = [] } = {}) {
    let lastErr;
    for (let i = 0; i < this.models.length; i++) {
      for (let t = 0; t < (i === 0 ? 2 : 1); t++) {
        try { return await this.#once(this.models[i], prompt, { search, json, system, images }); }
        catch (e) {
          if (i > 0 && e.status === 404) break;
          lastErr = e;
          const busy = e.status === 429 || (e.status >= 500 && e.status <= 504);
          // Web search needs a paid Gemini key. On a free key, write without it and flag it.
          if (search && !busy && e.status >= 400 && e.status < 500) {
            const r = await this.generate(prompt + '\nNo web search is available: do not include exact prices; name only well-known items you are sure exist.', { json, system, images });
            return { ...r, _noSearch: true };
          }
          if (!busy) throw e;
          if (e.status === 429) break;
          if (t === 0) await sleep(1500);
        }
      }
    }
    throw lastErr;
  }
  async #once(model, prompt, { search, json, system, images = [] }) {
    const body = { contents: [{ role: 'user', parts: [{ text: prompt }, ...images.map(im => ({ inlineData: { mimeType: im.mimeType, data: im.data } }))] }] };
    if (system) body.systemInstruction = { parts: [{ text: system }] };
    // Search grounding and JSON mode can't always be combined, so with search we ask for JSON in plain text.
    if (search) body.tools = [{ google_search: {} }];
    else if (json) body.generationConfig = { responseMimeType: 'application/json' };
    const res = await fetch(`${this.base}/v1beta/models/${encodeURIComponent(model)}:generateContent`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': this.key }, body: JSON.stringify(body)
    });
    if (!res.ok) {
      const t = await res.text();
      throw Object.assign(new Error(`Gemini ${model} failed (${res.status}): ${t.slice(0, 200)}`), { status: res.status });
    }
    const data = await res.json();
    const cand = data.candidates?.[0];
    const text = (cand?.content?.parts || []).filter(p => !p.thought).map(p => p.text || '').join('');
    const sources = (cand?.groundingMetadata?.groundingChunks || []).map(c => c.web?.uri).filter(Boolean);
    if (!text) throw Object.assign(new Error(`Gemini ${model} returned no text`), { status: 502 });
    if (!json) return { text, sources };
    const parsed = parseJsonLoose(text);
    if (!parsed) throw Object.assign(new Error('Gemini did not return valid JSON'), { status: 502 });
    return { ...parsed, _sources: sources };
  }
}

/* ---------- prompts ---------- */

// The editor's plan, passed to the writer.
const planLine = plan => {
  if (!plan?.angle) return '';
  const L = [`Editor's plan, follow it: ${plan.angle}${plan.criterion ? ` Criterion: ${plan.criterion}.` : ''}${plan.count ? ` Use exactly ${plan.count} items.` : ''}`];
  if (plan.hook_idea) L.push(`Hook direction: ${plan.hook_idea}`);
  if (plan.contrarian?.length) L.push(`Bold placements to include (with a reason the reader can feel): ${plan.contrarian.join('; ')}`);
  if (plan.gems?.length) L.push(`Lesser-known picks to include: ${plan.gems.join('; ')}`);
  return L.join('\n') + '\n';
};

const FORMAT_GUIDE = {
  tier: 'tier list: items differ clearly on one criterion, best at the top',
  curve: '"IQ bell curve": what beginners, average people and experts each reach for on the topic',
  matrix: '2x2 graph: items plotted on two axes that trade off (for example effort vs payoff)',
  iceberg: 'iceberg: five levels from what everyone knows down to what almost nobody knows'
};

// Step 1, the editor: pick the angle, format, labels and item count before anything is written.
export function planPrompt({ cfg, topic, category, criterion, suggested = 'tier', locked = false, enabled = ['tier'] }) {
  return `POST PLANNER. You are the editor of an X account that posts one infographic at a time for ${cfg.audience}. Plan ONE post.
${topic ? `Topic: ${topic}` : `Category: ${category} (pick one specific topic in it)`}
${criterion ? `Suggested criterion: ${criterion}` : ''}
Formats: ${enabled.map(f => `${f} = ${FORMAT_GUIDE[f]}`).join('; ')}.
${locked ? `The format is fixed: ${suggested}.` : `Suggested format: ${suggested}. Use it only if it fits this topic well; otherwise pick the format that fits best.`}

Think before you choose:
1. What would this audience actually want to compare here, and where is the real disagreement? A good angle makes people save the post and reply "you put X too low".
2. Match the format to the content: tier when items clearly differ in quality on one criterion; curve when beginners, average people and experts approach it differently; matrix when items trade off on two dimensions, or when every item is good but differs in cost and payoff; iceberg when the topic goes from well known to obscure.
3. Respect the material. If every item is good advice (a respected person's principles, a classic book list), never label any of it bad or "worst": rank by something where the bottom is not bad (do first vs later, underrated vs overrated, hardest vs easiest), or map it on a 2x2.
4. Use the number of items the content really has. If the topic is a fixed list (13 rules, 7 habits), use all of them. Otherwise pick a natural count between 8 and 16; do not default to 13.
5. Kill the generic version. If this is a list people have seen 100 times (popular self-help books, famous habits), find the twist: a sharp, checkable criterion ("how much of the book is actually useful", "how fast you feel the result", "cost per real benefit") instead of a vague one ("life impact", "value").
6. Plan 2 or 3 bold placements most people would disagree with but that you can defend in one line, and 2 or 3 lesser-known picks the reader probably hasn't heard of (real ones only), so the post is worth saving.
7. Plan a hook with tension or curiosity, not a description. Good: "I read 12 'life-changing' books. Only 2 changed anything." / "Most people do these 10 habits in the wrong order." Bad: "Ranking 12 books by impact".
8. For a tier list, pick labels that match the angle: S, A, B, C, D only when lower tiers really are worse; otherwise 3 to 5 short labels such as "Do this first", "This year", "Later" (each at most 14 characters).

Return ONLY JSON:
{"format": "one of: ${enabled.join(', ')}", "angle": "one sentence: what is compared, for whom, by what", "criterion": "the ranking criterion, or the two axes", "tier_labels": ["only for a tier list, top to bottom"], "count": the number of items, "hook_idea": "the hook with tension, at most 90 characters", "contrarian": ["2 or 3 bold placements, each: item -> where, because ..."], "gems": ["2 or 3 lesser-known items"], "why": "one short sentence on why this angle and format fit"}`;
}

// Step 3, the critic: check the draft like a sharp, skeptical reader and fix it.
export function reviewPrompt({ cfg, format, plan, draft }) {
  return `POST REVIEW. You are a sharp editor checking a draft ${FORMAT_GUIDE[format] || format} post for X before it goes to ${cfg.audience}.
${plan?.angle ? `The plan: ${plan.angle}${plan.criterion ? ` Criterion: ${plan.criterion}.` : ''}` : ''}
Draft as JSON:
${JSON.stringify(draft)}

Check it like a smart, skeptical reader:
- Does every placement follow the criterion? Would an informed person agree with most placements, with one placement worth arguing about?
- Does any label call a good item bad? Does any item not fit the hook? Is anything false or made up?
- Is the hook specific and true to the content (right count, no exaggeration)?
- Is the caption sharp, and does its opinion match the image?
- Scroll-stop test: would a stranger scrolling X stop for this, save it or reply? Score it 1 to 10. Generic lists of the most obvious items, vague criteria, descriptive hooks ("Ranking X by Y") and items with no verdict score 6 or lower.
- The image title must be at most 8 words and 50 characters. If it is longer, shorten it (the longer thought belongs in the caption).
- For a 2x2 graph: at most 12 items, scores from -10 to 10 that use the whole range, every quadrant used, no item at 0.
- Length limits are hard: caption at most 240 characters in total; each tier-list item name at most 26 characters and each verdict at most 30 characters (short and punchy, never a full sentence).
- For a tier list, does every item carry a short, punchy verdict after " | " that teaches something (e.g. "📘 Atomic Habits | Read ch. 1-4, skip the rest")?
If it is good and scores 7 or more, return {"ok": true, "score": the score}. Otherwise rewrite it until it would score 8 or more (sharper hook, bolder defensible placements, a lesser-known gem, punchier verdicts), and return the corrected post as the same JSON shape with every field plus "score", and nothing else.`;
}
export function tierListPrompt({ cfg, category, topic, criterion, research, avoid, dateText, plan }) {
  const labels = Array.isArray(plan?.tier_labels) && plan.tier_labels.length >= 3 ? plan.tier_labels.slice(0, 6) : null;
  const noGo = cfg.topics?.no_go || [];
  return `You write viral tier-list posts for X (Twitter) for ${cfg.audience}.
Today is ${dateText}.
${topic ? `Topic: ${topic}${criterion ? `\nRank by: ${criterion}` : ''}` : `Category: ${category}\nPick ONE fresh, specific comparison in this category that a lot of people would want to save and argue about.`}
${avoid.length ? `Do not repeat these earlier posts:\n- ${avoid.slice(-25).join('\n- ')}` : ''}

${planLine(plan)}Format to copy: a one-line hook with tension or curiosity (not a plain "Ranking ___ by ___"; e.g. "I read 12 'life-changing' books. Only 2 changed anything."), and an image with ${labels ? `${labels.length} tiers named, top to bottom: ${labels.join(' / ')}` : '4 or 5 tiers from best to worst (S, A, B, C, D)'}, ${plan?.count ? `${plan.count} items in total` : '8 to 16 items in total (pick the natural number, do not default to 13)'}.
Every item must fit the hook exactly: if the hook says "daily habits", every item is something done daily. Make items specific and concrete, not vague.
Put 2 or 3 placements most people will disagree with, each defensible in one line, plus 2 or 3 lesser-known picks worth discovering. Keep one obvious pick everyone agrees with. No generic, vague list: every item must earn its place.
${research ? `This topic needs real, current facts. Use Google Search. Only include things that really exist now; for products, ones sold in India now, with a typical price in rupees, written as "Brand Product (₹price)". If you are not sure something exists or its price, leave it out.` : `Use well-known, accurate ideas. No made-up studies, no health or medical claims, no named real people unless the fact is widely known.`}
${noGo.length ? `Never touch: ${noGo.join('; ')}. If the topic needs any of these, return {"hook": "SKIP"}.` : ''}

Return ONLY JSON:
{
  "hook": "the first line of the post, at most 90 characters, no hashtags, no emojis",
  "title": "the headline printed on the image: at most 8 words and 50 characters, punchy and specific, no colon at the end, e.g. Habits that quietly ruin your 20s",
  "question": "a second line that invites replies or sharing, at most 80 characters, e.g. What would you move? or Send this to someone who ranks X too high",
  "subtitle": "one short line under the title on the image, at most 70 characters",
  "tiers": [ { "name": "${labels ? 'the tier name from the plan' : 'S, A, B, C or D'}", "note": "what this tier means, at most 40 characters", "items": ["1 to 6 items. Each is ONE fitting emoji, a space, the name (at most 26 characters), then \" | \" and a punchy verdict of at most 30 characters that teaches something, e.g. \"📘 Atomic Habits | Read ch. 1-4, skip the rest\""] } ],
  "caption": "the text that goes above the image on X: 2 or 3 short lines, at most 240 characters. Line 1 hooks curiosity (it can match the image title). Line 2 is one sharp, defensible opinion about a placement. Line 3 is a question that invites replies. No hashtags, no links, no emojis",
  "check": "the one specific name, number or fact in this post most worth double-checking before posting, in at most 90 characters, or Nothing to check"
}`;
}

// "IQ bell curve" format: one image, three zones (left tail, middle, right tail) of ideas people reach for.
export function curvePrompt({ cfg, category, topic, research, avoid, dateText, plan }) {
  const noGo = cfg.topics?.no_go || [];
  return `BELL CURVE POST. You write viral "IQ bell curve" posts for X (Twitter) for ${cfg.audience}.
Today is ${dateText}.
${topic ? `Topic: ${topic}` : `Category: ${category}\nPick ONE topic in this category that a lot of people try to get better at.`}
${planLine(plan)}
${avoid.length ? `Do not repeat these earlier posts:\n- ${avoid.slice(-25).join('\n- ')}` : ''}

The format is one image: a bell curve split into three zones, and each zone lists the ideas, habits, tools, books or beliefs people at that level reach for on this topic.
- low (left tail): popular, hyped or naive takes most beginners fall for. Funny and recognisable, never cruel.
- mid (the middle): the solid mainstream advice that works for most people.
- high (right tail): rarer, deeper or counterintuitive ideas that experts actually use.
Put one item in the middle that people will argue should be higher, but only if you can defend it.
Items are short and punchy: at most 30 characters each, 8 to 12 per zone. Real books, tools and concepts are fine. No made-up studies, no health or medical claims. Never put a real person or a group of people on the curve.
The hook copies this style: "everything people study to win at life, ranked by IQ:" (lowercase, ends with a colon, at most 90 characters).
${research ? 'Use Google Search so every named product, book or tool really exists.' : ''}
${noGo.length ? `Never touch: ${noGo.join('; ')}. If the topic needs any of these, return {"hook": "SKIP"}.` : ''}

Return ONLY JSON:
{
  "hook": "the first line of the post",
  "title": "the headline printed on the image: at most 8 words and 50 characters, punchy and specific, no colon at the end, e.g. Habits that quietly ruin your 20s",
  "question": "a second line that invites replies, at most 80 characters, e.g. Where are you on this curve?",
  "low": { "verdict": "2 or 3 words for the left tail, e.g. 0% chance", "items": ["..."] },
  "mid": { "verdict": "e.g. average", "items": ["..."] },
  "high": { "verdict": "e.g. 0.01%", "items": ["..."] },
  "caption": "the text that goes above the image on X: 2 or 3 short lines, at most 240 characters. Line 1 hooks curiosity (it can match the image title). Line 2 is one sharp, defensible opinion about a placement. Line 3 is a question that invites replies. No hashtags, no links, no emojis",
  "check": "the one specific name, number or fact in this post most worth double-checking before posting, in at most 90 characters, or Nothing to check"
}`;
}

// 2x2 graph format: items plotted on two axes, four named quadrants.
export function matrixPrompt({ cfg, category, topic, research, avoid, dateText, plan }) {
  const noGo = cfg.topics?.no_go || [];
  return `MATRIX POST. You write viral 2x2 graph posts for X (Twitter) for ${cfg.audience}.
Today is ${dateText}.
${topic ? `Topic: ${topic}` : `Category: ${category}\nPick ONE fresh, specific topic in this category that people love to compare.`}
${planLine(plan)}
${avoid.length ? `Do not repeat these earlier posts:\n- ${avoid.slice(-25).join('\n- ')}` : ''}

The format is one image: a 2x2 graph. Pick two axes that create real tension (for example cost vs payoff, effort vs reward, hype vs actually useful), name the four quadrants with short punchy labels, and plot 8 to 12 well-known things from the topic on it (never more than 12: it must stay readable on a phone).
Score every item on both axes from -10 to 10 (0 is the middle line). Use the whole range: at least two items at 8 or more and two at -8 or less on each axis, no item at exactly 0, at least two items in every quadrant. The 2 or 3 most surprising placements go near the corners, and you must be able to defend each in one line. Keep one obvious placement everyone agrees with.
Each item name starts with ONE fitting emoji and a space, then at most 22 characters. Axis ends at most 16 characters. Quadrant names at most 18 characters, punchy (e.g. "Secret weapons", "Hype traps").
${research ? 'Use Google Search so every named product or place really exists; for products, ones sold in India now.' : 'Use well-known, accurate things. No made-up studies, no health or medical claims, never plot real people or groups of people.'}
${noGo.length ? `Never touch: ${noGo.join('; ')}. If the topic needs any of these, return {"hook": "SKIP"}.` : ''}

Return ONLY JSON:
{
  "hook": "the first line of the post, at most 90 characters, no hashtags, no emojis, e.g. Every side hustle, mapped by effort and payoff:",
  "title": "the headline printed on the image: at most 8 words and 50 characters, punchy and specific, no colon at the end, e.g. Habits that quietly ruin your 20s",
  "question": "a second line that invites replies, at most 80 characters, e.g. Which one did I put in the wrong box?",
  "x": { "low": "left end of the x-axis", "high": "right end of the x-axis" },
  "y": { "low": "bottom end of the y-axis", "high": "top end of the y-axis" },
  "quadrants": { "tl": "top-left name", "tr": "top-right name", "bl": "bottom-left name", "br": "bottom-right name" },
  "items": [ { "name": "🎮 Friday game night", "x": -10 to 10, "y": -10 to 10 } ],
  "caption": "the text that goes above the image on X: 2 or 3 short lines, at most 240 characters. Line 1 hooks curiosity (it can match the image title). Line 2 is one sharp, defensible opinion about a placement. Line 3 is a question that invites replies. No hashtags, no links, no emojis",
  "check": "the one specific name, number or fact in this post most worth double-checking before posting, in at most 90 characters, or Nothing to check"
}`;
}

// Iceberg format: levels from what everyone knows (the tip) down to what almost nobody knows.
export function icebergPrompt({ cfg, category, topic, research, avoid, dateText, plan }) {
  const noGo = cfg.topics?.no_go || [];
  return `ICEBERG POST. You write viral iceberg-chart posts for X (Twitter) for ${cfg.audience}.
Today is ${dateText}.
${topic ? `Topic: ${topic}` : `Category: ${category}\nPick ONE topic in this category with surprising depth.`}
${planLine(plan)}
${avoid.length ? `Do not repeat these earlier posts:\n- ${avoid.slice(-25).join('\n- ')}` : ''}

The format is one image: an iceberg with 5 levels. Level 1 (above the water) is what everyone knows about the topic. Each level down is more niche, surprising or expert. Level 5 is what almost nobody knows but is true and interesting.
Each level has a short name (at most 22 characters, e.g. "Everyone knows", "Nerds know", "Experts only") and 3 to 5 items of at most 28 characters each.
Everything must be true and checkable. No conspiracy theories, no made-up facts, no health or medical claims, nothing creepy or dark, never real private people.
${research ? 'Use Google Search to check the facts.' : ''}
${noGo.length ? `Never touch: ${noGo.join('; ')}. If the topic needs any of these, return {"hook": "SKIP"}.` : ''}

Return ONLY JSON:
{
  "hook": "the first line of the post, at most 90 characters, no hashtags, no emojis, e.g. The chai iceberg. How deep do you go?",
  "title": "the headline printed on the image: at most 8 words and 50 characters, punchy and specific, no colon at the end, e.g. Habits that quietly ruin your 20s",
  "question": "a second line that invites replies, at most 80 characters, e.g. What did I miss at the bottom?",
  "levels": [ { "name": "...", "items": ["..."] } ],
  "caption": "the text that goes above the image on X: 2 or 3 short lines, at most 240 characters. Line 1 hooks curiosity (it can match the image title). Line 2 is one sharp, defensible opinion about a placement. Line 3 is a question that invites replies. No hashtags, no links, no emojis",
  "check": "the one specific name, number or fact in this post most worth double-checking before posting, in at most 90 characters, or Nothing to check"
}`;
}

export function replyPrompt({ cfg, post, author }) {
  return `Write ONE reply to this X post for the account owner to post.
Voice: ${cfg.reply_voice}
Rules: at most 200 characters. Same language as the post. Plain words. Don't repeat the post back. Don't start with "This". Don't mention AI. Don't promote anything. If the post is sensitive (death, tragedy, politics, religion), reply with exactly: SKIP

Post by @${author}:
"""${post}"""

Return ONLY JSON: {"reply": "..."}`;
}

export function mentionReplyPrompt({ cfg, post, author }) {
  return `Someone mentioned the account owner on X. Write ONE reply for the owner to approve.
Voice: ${cfg.reply_voice}
Rules: at most 220 characters, helpful and on-topic, same language as their post, no hashtags, no links. If it's spam, abuse, or needs a personal answer only the owner can give, return {"reply": "SKIP"}.

Post by @${author}:
"""${post}"""

Return ONLY JSON: {"reply": "..."}`;
}

export function trendsPrompt({ cfg, dateText, categories }) {
  const noGo = cfg.topics?.no_go || [];
  return `Today is ${dateText}. Using Google Search, find what people in India and worldwide are talking about today that could become a fun comparison. Themes to look in (a guide, not a limit):
- ${categories.join('\n- ')}
Suggest 5 tier-list post ideas that ride today's conversations, for ${cfg.audience}.
${noGo.length ? `Never suggest anything about: ${noGo.join('; ')}.` : ''}
Return ONLY JSON: {"ideas": [{"topic": "specific topic for a tier list", "why": "why it's timely, at most 80 characters"}]}`;
}

export function weeklyPrompt({ stats }) {
  return `You are a growth coach for an X account that posts tier-list infographics. Here are last week's numbers as JSON:
${JSON.stringify(stats)}
Write a short, honest weekly report: what worked, what didn't, and 3 specific things to do next week (topics, hooks, timing). At most 120 words, plain text, no markdown symbols.
Return ONLY JSON: {"report": "..."}`;
}

export function screenshotReplyPrompt({ cfg, text }) {
  return `The account owner wants to reply to a post on X. ${text ? `The post text (or their note) is:\n\"\"\"${text}\"\"\"` : 'The post is in the attached screenshot; read it carefully, including who posted it.'}
Write ONE reply for the owner to post.
Voice: ${cfg.reply_voice}
Rules: at most 200 characters. Same language as the post. Plain words. Add one fact, angle or sharp take the post missed. Don't repeat the post back. Don't start with "This". Don't mention AI. Don't promote anything. If the post is sensitive (death, tragedy, politics, religion, caste), or you cannot read it, reply with exactly: SKIP

Return ONLY JSON: {"reply": "..."}`;
}
