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
export function tierListPrompt({ cfg, category, topic, criterion, research, avoid, dateText }) {
  const noGo = cfg.topics?.no_go || [];
  return `You write viral tier-list posts for X (Twitter) for ${cfg.audience}.
Today is ${dateText}.
${topic ? `Topic: ${topic}${criterion ? `\nRank by: ${criterion}` : ''}` : `Category: ${category}\nPick ONE fresh, specific comparison in this category that a lot of people would want to save and argue about.`}
${avoid.length ? `Do not repeat these earlier posts:\n- ${avoid.slice(-25).join('\n- ')}` : ''}

Format to copy: a one-line hook like "Ranking ___ by ___" with a number in it when natural, and an image with 4 or 5 tiers from best to worst, 10 to 15 items in total.
Put one placement most people will disagree with, but only if you can defend it. Keep one obvious pick everyone agrees with.
${research ? `This topic needs real, current facts. Use Google Search. Only include things that really exist now; for products, ones sold in India now, with a typical price in rupees, written as "Brand Product (₹price)". If you are not sure something exists or its price, leave it out.` : `Use well-known, accurate ideas. No made-up studies, no health or medical claims, no named real people unless the fact is widely known.`}
${noGo.length ? `Never touch: ${noGo.join('; ')}. If the topic needs any of these, return {"hook": "SKIP"}.` : ''}

Return ONLY JSON:
{
  "hook": "the first line of the post, at most 90 characters, no hashtags, no emojis",
  "question": "a second line that invites replies or sharing, at most 80 characters, e.g. What would you move? or Send this to someone who ranks X too high",
  "subtitle": "one short line under the title on the image, at most 70 characters",
  "tiers": [ { "name": "tier name, 1 to 3 words", "note": "what this tier means, at most 40 characters", "items": ["2 to 5 items, each at most 34 characters"] } ],
  "check": "one line telling the account owner what to double-check before posting"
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
