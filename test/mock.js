// Fake X, Telegram and Gemini servers so the whole agent can be tested offline.
import http from 'node:http';

export function startMock() {
  const log = [];            // every request: { method, path, body, headers }
  const tgQueue = [];        // updates waiting for getUpdates
  const tgSent = [];         // messages/photos the bot sent
  const xPosts = [];         // posts created on X
  let rules = [];
  let streamQueue = [];      // posts to push down the live feed
  let mentionCalls = 0;
  let bankCalls = 0;
  const tokenCalls = [];
  let msgId = 100;

  const readBody = req => new Promise(r => { const c = []; req.on('data', d => c.push(d)); req.on('end', () => r(Buffer.concat(c))); });
  const json = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const p = url.pathname;
    const raw = await readBody(req);
    const ct = req.headers['content-type'] || '';
    let body = null;
    if (ct.includes('application/json') && raw.length) body = JSON.parse(raw.toString());
    log.push({ method: req.method, path: p, query: Object.fromEntries(url.searchParams), body, headers: req.headers, rawLen: raw.length, multipart: ct.includes('multipart') });

    /* ---------- Telegram ---------- */
    if (p.startsWith('/file/bot')) { res.writeHead(200, { 'Content-Type': 'image/jpeg' }); return res.end(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3])); }
    if (p.startsWith('/bot')) {
      const method = p.split('/').pop();
      if (method === 'getUpdates') {
        const t0 = Date.now();
        while (!tgQueue.length && Date.now() - t0 < 300) await new Promise(r => setTimeout(r, 20));
        return json(res, 200, { ok: true, result: tgQueue.splice(0) });
      }
      if (method === 'sendMessage' || method === 'sendPhoto') {
        const entry = { method, id: ++msgId, multipart: ct.includes('multipart'), bytes: raw.length };
        if (body) Object.assign(entry, { text: body.text, buttons: body.reply_markup?.inline_keyboard, parse_mode: body.parse_mode });
        else { const s = raw.toString('latin1'); const cap = s.match(/name="caption"\r\n\r\n([\s\S]*?)\r\n--/); const kb = s.match(/name="reply_markup"\r\n\r\n([\s\S]*?)\r\n--/); entry.text = cap ? Buffer.from(cap[1], 'latin1').toString('utf8') : ''; entry.buttons = kb ? JSON.parse(Buffer.from(kb[1], 'latin1').toString('utf8')).inline_keyboard : null; entry.hasPng = s.includes('\x89PNG'); }
        tgSent.push(entry);
        return json(res, 200, { ok: true, result: { message_id: entry.id } });
      }
      if (method === 'getFile') return json(res, 200, { ok: true, result: { file_id: body.file_id, file_path: 'photos/shot.jpg' } });
      if (method === 'editMessageReplyMarkup') { tgSent.push({ method, id: body.message_id, buttons: body.reply_markup?.inline_keyboard }); return json(res, 200, { ok: true, result: true }); }
      if (method === 'answerCallbackQuery') return json(res, 200, { ok: true, result: true });
      return json(res, 404, { ok: false, description: 'unknown method ' + method });
    }

    /* ---------- Google Trends RSS ---------- */
    if (p === '/trending/rss') {
      const geo = url.searchParams.get('geo');
      if (geo === 'XX') { res.writeHead(500); return res.end('down'); }
      const items = geo === 'US'
        ? [['taylor swift tour', '200K+', ['Tour adds new dates']]]
        : [['india vs australia final', '2M+', ['India reach the final &amp; fans pack Ahmedabad', 'Tickets sold out']], ['election results', '500K+', ['Counting begins']], ['cold wave delhi', '100K+', ['Delhi shivers at 4&#176;C']]];
      res.writeHead(200, { 'Content-Type': 'application/rss+xml' });
      return res.end(`<?xml version="1.0"?><rss xmlns:ht="https://trends.google.com/trending/rss"><channel><title>Daily Search Trends</title>${items.map(([t, n, news]) => `<item><title>${t}</title><ht:approx_traffic>${n}</ht:approx_traffic>${news.map(h => `<ht:news_item><ht:news_item_title><![CDATA[${h}]]></ht:news_item_title></ht:news_item>`).join('')}</item>`).join('')}</channel></rss>`);
    }

    /* ---------- Gemini ---------- */
    if (p.includes(':generateContent')) {
      const prompt = body.contents[0].parts[0].text;
      let out;
      const topicLine = (prompt.match(/Topic: (.*)/) || [])[1] || '';
      if (prompt.startsWith('POST PLANNER')) {
        const sug = (prompt.match(/(?:Suggested format|The format is fixed): (\w+)/) || [])[1] || 'tier';
        out = topicLine.includes('PLANMATRIX') ? { format: 'matrix', angle: 'Every rule mapped by how hard it is and how much it pays off.', criterion: 'effort vs payoff', count: 8, why: 'All good advice: a 2x2 avoids calling any of it bad.' }
          : topicLine.includes('PLANLABELS') ? { format: 'tier', angle: 'Which rules to act on first.', criterion: 'what to do first', tier_labels: ['Do this first', 'This year', 'Later'], count: 7, why: 'Good advice ranked by order, not quality.' }
          : { format: sug, angle: `A sharp take on ${topicLine || 'the topic'}.`, criterion: 'impact', tier_labels: [], count: null, why: 'fits' };
      } else if (prompt.startsWith('POST REVIEW')) {
        out = prompt.includes('REVIEWFIX') ? { hook: 'Ranking REVIEWFIX things, fixed by the critic', question: 'Agree?', caption: 'Fixed caption line one\nSecond line\nAgree?', tiers: [{ name: 'S', items: ['🔥 Better A', 'B'] }, { name: 'A', items: ['C', 'D'] }, { name: 'B', items: ['E'] }], check: 'Nothing to check' } : { ok: true };
      } else if (topicLine.includes('SKIPME')) out = { hook: 'SKIP' };
      else if (prompt.startsWith('BELL CURVE POST')) {
        out = topicLine.includes('BROKEN') ? { hook: 'everything, ranked by IQ:' } : { hook: `everything people do about ${topicLine || 'life'}, ranked by IQ:`, question: 'Where are you on this curve?',
          low: { verdict: '0% chance', items: ['hustle quotes', 'vision boards', '5am cold plunges', 'buying courses', 'waiting to feel ready'] },
          mid: { verdict: 'average', items: ['Atomic Habits', 'compound interest', 'deep work', 'the 80/20 rule', 'sleeping 8 hours'] },
          high: { verdict: '0.01%', items: ['asymmetric bets', 'taste as a moat', 'saying no', 'leverage', 'patience'] }, caption: `everything people do about ${topicLine || 'life'}, ranked by IQ:\nThe middle is where most people should live.\nWhere are you on this curve?`, check: 'Nothing to check' };
      } else if (prompt.startsWith('MATRIX POST')) {
        out = { hook: `Every ${topicLine || 'side hustle'}, mapped by effort and payoff:`, question: 'Which one is in the wrong box?', x: { low: 'Low effort', high: 'High effort' }, y: { low: 'Low payoff', high: 'High payoff' },
          quadrants: { tl: 'Free lunch', tr: 'Worth it', bl: 'Time pass', br: 'Trap' },
          items: [['Tutoring', 40, 60], ['YouTube', 85, 75], ['Dropshipping', 70, 25], ['Surveys', 15, 10], ['SaaS', 92, 88], ['Newsletter', 72, 70], ['Referral links', 12, 30], ['Data entry', 35, 15]].map(([name, x, y]) => ({ name, x, y })), check: 'Check the placements' };
      } else if (prompt.startsWith('ICEBERG POST')) {
        out = { hook: `The ${topicLine || 'chai'} iceberg. How deep do you go?`, question: 'What did I miss at the bottom?',
          levels: [['Everyone knows', ['Masala chai', 'Cutting chai']], ['Regulars know', ['Irani chai', 'Sulaimani']], ['Chai nerds', ['CTC vs orthodox', 'Noon chai is pink']], ['Tea tasters', ['Second flush', 'Tippy grades']], ['Almost nobody', ['Kolkata tea auctions', 'Oxidation, not fermentation']]].map(([name, items]) => ({ name, items })), check: 'Check the facts' };
      } else if (prompt.includes('TREND SCOUT')) {
        const img = body.contents[0].parts.find(x => x.inlineData);
        out = img
          ? { summary: 'Winter and cricket all over X', ideas: [{ topic: 'Ranking winter snacks by comfort', family: 'Food and everyday life', criterion: 'comfort', trend: '#WinterIsHere' }], skipped: [] }
          : { summary: 'A cricket final and a cold wave', ideas: [
              { topic: 'Ranking cricket stadiums by match-day atmosphere', family: 'Places, cities and travel', criterion: 'atmosphere', trend: 'india vs australia final', research: false },
              { topic: 'Ranking political memes by reach', family: 'Wildcard', criterion: 'reach', trend: 'election results' },
              { topic: 'Ranking winter drinks by warmth', family: 'Food and everyday life', criterion: 'warmth', trend: 'cold wave delhi' }],
            skipped: ['election results: politics'] };
      } else if (prompt.includes('comparison ideas')) {
        bankCalls++;
        out = { ideas: [
          { topic: 'Ranking political parties by honesty', family: 'Wildcard', criterion: 'honesty', research: false },
          { topic: 'Ranking study methods by how much they stick', family: 'Mind and learning', criterion: 'how much it changes your life', research: false },
          { topic: 'Ranking morning habits by payoff', family: 'Habits and routines', criterion: 'how much it changes your life', research: false },
          { topic: 'Ranking budget earbuds under 3000 by value', family: 'Things worth buying', criterion: 'value for money', research: true },
          { topic: 'Ranking Indian breakfasts by how fun they are', family: 'Food and everyday life', criterion: 'how fun it is', research: false },
          { topic: 'Ranking ancient inventions by impact', family: 'World, history and ideas', criterion: 'how useful it is today', research: false }
        ].map((x, i) => bankCalls > 1 ? { ...x, topic: x.topic + ' ' + bankCalls } : x) };
      } else if (prompt.includes('tier-list posts')) {
        const topic = (prompt.match(/Topic: (.*)/) || [])[1] || 'habits of successful people';
        const labelsM = prompt.match(/tiers named, top to bottom: (.*?), (\d+|8 to 16) items/);
        out = { hook: `Ranking ${topic} by how much they change your life`, subtitle: 'Top row first', tiers: [
          { name: 'S', note: 'start here', items: ['🔥 Item A (₹1,299)', '📚 Item B', 'Item C'] },
          { name: 'Solid', note: 'good picks', items: ['Item D', 'Item E', 'Item F'] },
          { name: 'Okay', note: 'if on sale', items: ['Item G', 'Item H', 'Item I'] },
          { name: 'Skip', note: 'not worth it', items: ['Item J', 'Item K', 'Item L'] }], question: 'What would you move?', check: 'Check prices on Amazon' };
        if (labelsM) out.tiers = labelsM[1].split(' / ').map((name, i) => ({ name, items: ['Rule ' + (2 * i + 1), 'Rule ' + (2 * i + 2)] }));
      } else if (prompt.includes('wants to reply to a post on X')) { const img = body.contents[0].parts.find(x => x.inlineData); out = { reply: img ? 'Screens lie less than captions. The real cost is in the bottom row.' : 'Ranking is easy. Living by the ranking is the hard part.' };
      } else if (prompt.includes('mentioned the account owner')) out = { reply: 'Glad it helped. The bottom row is where most people lose years.' };
      else if (prompt.includes('Write ONE reply to this X post')) out = { reply: 'Most people rank tools. Few rank their own attention.' };
      else if (prompt.includes('post ideas')) out = { ideas: [{ topic: 'best earbuds under 3000', why: 'sale season' }, { topic: 'habits of toppers', why: 'exam results week' }] };
      else if (prompt.includes('weekly report')) out = { report: 'Product lists did best. Post them at 7:30 PM.' };
      else out = { reply: 'ok' };
      const grounding = body.tools ? { groundingMetadata: { groundingChunks: [{ web: { uri: 'https://example.com/source' } }] } } : {};
      return json(res, 200, { candidates: [{ content: { parts: [{ text: JSON.stringify(out) }] }, ...grounding }] });
    }

    /* ---------- X OAuth 2.0 token endpoint ---------- */
    if (p === '/2/oauth2/token') {
      const f = Object.fromEntries(new URLSearchParams(raw.toString()));
      tokenCalls.push({ ...f, basic: req.headers.authorization || '' });
      if (!(req.headers.authorization || '').startsWith('Basic ')) return json(res, 401, { error: 'unauthorized_client' });
      if (f.grant_type === 'authorization_code' && f.code === 'CODE1' && f.code_verifier) return json(res, 200, { token_type: 'bearer', access_token: 'AT1', refresh_token: 'RT1', expires_in: 7200, scope: 'tweet.read tweet.write users.read media.write offline.access' });
      if (f.grant_type === 'refresh_token' && f.refresh_token === 'RT1') return json(res, 200, { token_type: 'bearer', access_token: 'AT2', refresh_token: 'RT2', expires_in: 7200 });
      return json(res, 400, { error: 'invalid_grant', error_description: 'bad code or token' });
    }

    /* ---------- X ---------- */
    const auth = req.headers.authorization || '';
    if (p.startsWith('/2/')) {
      if (!auth.startsWith('OAuth ') && !auth.startsWith('Bearer ')) return json(res, 401, { title: 'Unauthorized' });
    }
    if (p === '/2/users/me') return json(res, 200, { data: { id: '42', username: 'me_account', name: 'Me', public_metrics: { followers_count: 120 } } });
    if (p === '/2/users/42/mentions') {
      mentionCalls++;
      if (mentionCalls === 1) return json(res, 200, { data: [{ id: '500', text: 'old mention', author_id: '7' }], meta: { newest_id: '500' } });
      return json(res, 200, { data: [{ id: '501', text: '@me_account loved your perfume list, what about oud?', author_id: '7', created_at: new Date().toISOString() }], includes: { users: [{ id: '7', username: 'fan_one' }] }, meta: { newest_id: '501' } });
    }
    if (p === '/2/users/42/tweets') return json(res, 200, { data: [{ id: '900', text: 'Ranking perfumes', created_at: new Date().toISOString(), public_metrics: { like_count: 50, impression_count: 4000, bookmark_count: 30 } }, ...xPosts.filter(x => !x.reply).map(x => ({ id: x.id, text: x.text, created_at: new Date().toISOString(), public_metrics: { like_count: 50, impression_count: 4000, bookmark_count: 30, reply_count: 10, quote_count: 2, retweet_count: 5 } }))] });
    if (p === '/2/media/upload/initialize') return json(res, 200, { data: { id: 'M1', media_key: '3_M1', expires_after_secs: 600 } });
    if (/^\/2\/media\/upload\/M1\/append$/.test(p)) return json(res, 200, {});
    if (p === '/2/media/upload/M1/finalize') return json(res, 200, { data: { id: 'M1', size: 1 } });
    if (p === '/2/tweets' && req.method === 'POST') { const id = String(1000 + xPosts.length); xPosts.push({ id, ...body }); return json(res, 201, { data: { id, text: body.text } }); }
    if (p === '/2/tweets/search/stream/rules') {
      if (req.method === 'GET') return json(res, 200, { data: rules });
      if (body.delete) rules = rules.filter(r => !body.delete.ids.includes(r.id));
      if (body.add) body.add.forEach((r, i) => rules.push({ id: 'r' + Date.now() + i, ...r }));
      return json(res, 200, { meta: { summary: {} } });
    }
    if (p === '/2/tweets/search/stream') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      const iv = setInterval(() => {
        if (streamQueue.length) { const post = streamQueue.shift(); res.write(JSON.stringify(post) + '\r\n'); }
        else res.write('\r\n');
      }, 150);
      req.on('close', () => clearInterval(iv));
      return;
    }
    return json(res, 404, { title: 'not mocked: ' + req.method + ' ' + p });
  });

  return new Promise(resolve => server.listen(0, () => {
    const base = `http://127.0.0.1:${server.address().port}`;
    resolve({
      base, log, tgSent, xPosts, tokenCalls, get rules() { return rules; },
      pushUpdate: u => tgQueue.push({ update_id: Date.now() + Math.floor(Math.random() * 1000), ...u }),
      pushStream: post => streamQueue.push(post),
      close: () => { server.closeAllConnections?.(); server.close(); }
    });
  }));
}
