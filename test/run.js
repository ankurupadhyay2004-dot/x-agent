// End-to-end test against fake X / Telegram / Gemini servers. Run: npm test
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { startMock } from './mock.js';
import { oauth1Header, XClient } from '../src/x.js';
import { Telegram } from '../src/telegram.js';
import { AI } from '../src/ai.js';
import { Agent } from '../src/agent.js';
import { renderTierList } from '../src/render.js';
import { spreadItems, imageTitle, shapeFormat as shapeF } from '../src/formats.js';
import { Store, loadConfig } from '../src/util.js';
import { Scout, parseTrendsRss } from '../src/scout.js';
import { pickFormats, hintedFormat } from '../src/formats.js';

const results = [];
const check = (name, fn) => { try { fn(); results.push(['PASS', name]); } catch (e) { results.push(['FAIL', name, e.message]); } };
const waitFor = async (fn, ms = 8000) => { const t = Date.now(); while (Date.now() - t < ms) { if (fn()) return true; await new Promise(r => setTimeout(r, 50)); } return false; };

// 1) OAuth 1.0a signature matches X's published example
check('OAuth 1.0a signature matches the documented example', () => {
  const h = oauth1Header({
    method: 'POST', url: 'https://api.twitter.com/1.1/statuses/update.json?include_entities=true',
    consumerKey: 'xvz1evFS4wEEPTGEFPHBog', consumerSecret: 'kAcSOqF21Fu85e7zjz7ZN2U4ZRhfV3WpwPAoE3Z7kBw',
    token: '370773112-GmHxMAgYyLbNEtIKZeRNFsMKPR9EyMZeS9weJAEb', tokenSecret: 'LswwdoUaIvS8ltyTt5jkRh4J50vUPVVHtR2YPi5kE',
    nonce: 'kYjzVBB8Y0ZFabxSWbWovY3uYSQ2pTgmZeNu2VS4cg', timestamp: '1318622958',
    extraParams: { status: 'Hello Ladies + Gentlemen, a signed OAuth request!' }
  });
  assert.match(h, /oauth_signature="hCtSmYh%2BiHYCEqBWrE7C7hYmtUk%3D"/);
});

const mock = await startMock();
const OWNER = '555';
const env = { X_API_BASE: mock.base, X_AUTH_BASE: mock.base, X_CLIENT_ID: 'cid', X_CLIENT_SECRET: 'csec', X_REDIRECT_URI: 'https://example.github.io/x-agent/callback.html', X_BEARER_TOKEN: 'b', GEMINI_API_KEY: 'g', GEMINI_API_BASE: mock.base, TELEGRAM_API_BASE: mock.base, TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_OWNER_ID: OWNER };
const cfg = { ...loadConfig(), mode: 'api', post_times: ['10:30', '13:00'], drafts_at: '07:00', trends: { enabled: true, at: '08:00' }, scout: { enabled: false }, weekly_report: { enabled: true, day: 'Saturday', at: '09:00' } };
let fakeNow = new Date('2026-12-12T04:30:00Z'); // 10:00 AM in India, a Saturday
const store = new Store(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'xagent-')), 'state.json'));
store.data.watch = ['bigaccount'];
const agent = new Agent({ cfg, store, x: new XClient(env, null, { tokens: { get: () => store.data.xauth, set: t => { store.data.xauth = t; store.save(); } } }), tg: new Telegram(env), ai: new AI(env, cfg), render: d => renderTierList(d, { executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome' }), now: () => fakeNow });
agent.running = true;
agent.tg.poll(u => agent.onUpdate(u), { shouldRun: () => agent.running });
agent.watchLoop();
const idle = () => waitFor(() => agent.jobs.size === 0, 20000);
const sent = () => mock.tgSent;
const cb = (data, messageId = 1) => mock.pushUpdate({ callback_query: { id: 'cb' + Math.random(), from: { id: +OWNER }, message: { message_id: messageId, chat: { id: +OWNER } }, data } });
const msg = (text, from = OWNER) => mock.pushUpdate({ message: { message_id: 1, from: { id: +from }, chat: { id: +from }, text } });

// 1b) Connect X with OAuth 2.0 (Authorization Code + PKCE) from Telegram
check('not connected before /connect', () => assert.equal(agent.x.connected(), false));
msg('/connect');
await waitFor(() => sent().some(m => (m.buttons || []).flat().some(b => b.text === '🔐 Authorize on X')));
const authUrl = new URL(sent().flatMap(m => (m.buttons || []).flat()).find(b => b.text === '🔐 Authorize on X').url);
check('/connect sends an X authorize link with PKCE S256 and the needed scopes', () => {
  assert.equal(authUrl.pathname, '/i/oauth2/authorize'); assert.equal(authUrl.searchParams.get('client_id'), 'cid');
  assert.equal(authUrl.searchParams.get('code_challenge_method'), 'S256'); assert.ok(authUrl.searchParams.get('code_challenge').length >= 43);
  for (const sc of ['tweet.write', 'media.write', 'offline.access', 'users.read']) assert.ok(authUrl.searchParams.get('scope').includes(sc), sc);
});
msg('/code CODE1 wrongstate');
await waitFor(() => sent().some(m => (m.text || '').startsWith('That code belongs to an older sign-in link')));
check('a code with the wrong state is refused', () => assert.ok(!store.data.xauth));
msg(`/code CODE1 ${authUrl.searchParams.get('state')}`);
await waitFor(() => sent().some(m => (m.text || '').startsWith('Connected to X as @me_account')));
check('pasting the /code line connects X and stores the tokens', () => { assert.equal(store.data.xauth.refresh_token, 'RT1'); assert.ok(agent.x.connected()); assert.ok(mock.tokenCalls[0].basic.startsWith('Basic ')); assert.ok(mock.tokenCalls[0].code_verifier.length >= 43); });

// 2) Morning plan: drafts for the remaining slots, trends, weekly report, first mention check
await agent.tick(); await new Promise(r => setTimeout(r, 200)); await idle();
const photos = sent().filter(m => m.method === 'sendPhoto');
check('makes a draft with an image for each remaining slot', () => { assert.equal(photos.length, 2); assert.ok(photos.every(p => p.hasPng)); });
check('draft preview has Approve / Post now / New version / Edit / Skip', () => { const b = photos[0].buttons.flat().map(x => x.text).join('|'); for (const w of ['Approve for 10:30 AM', 'Post now', 'New version', 'Edit text', 'Skip']) assert.ok(b.includes(w), w); });
check('sends today\'s post ideas', () => assert.ok(sent().some(m => (m.text || '').startsWith("Today's post ideas"))));
check('sends the weekly report', () => assert.ok(sent().some(m => (m.text || '').startsWith('Weekly report') && m.text.includes('Followers: 120'))));
check('first mention check does not alert old mentions', () => assert.ok(!sent().some(m => (m.text || '').includes('old mention'))));
check('topic bank is filled by the AI and no-go topics are dropped', () => { const b = store.data.bank; assert.ok(b.length >= 5); assert.ok(!b.some(t => /political/i.test(t.topic))); });
check('drafts come from the bank, from two different topic families', () => { const ds = Object.values(store.data.drafts); assert.equal(ds.length, 2); assert.ok(ds.every(d => d.family && d.topic)); assert.notEqual(ds[0].family, ds[1].family); });
check('draft preview shows the post text to copy, the format and the family', () => assert.ok(photos[0].text.includes('📝 <b>Post text</b> (tap to copy):') && photos[0].text.includes('<code>') && photos[0].text.includes('What would you move?') && photos[0].text.includes('🎨 Tier list')));

// 3) Approve the 10:30 draft, then reach 10:31: it posts with the image
const drafts = Object.values(store.data.drafts).sort((a, b) => a.slot.localeCompare(b.slot));
cb(`a:${drafts[0].id}`, drafts[0].msgId);
await waitFor(() => store.data.drafts[drafts[0].id].status === 'approved');
check('approve button marks the draft approved', () => assert.equal(store.data.drafts[drafts[0].id].status, 'approved'));
fakeNow = new Date('2026-12-12T05:01:00Z'); // 10:31
await agent.tick(); await idle();
check('posts the approved draft at its time, with the image and the question line', () => { assert.equal(mock.xPosts.length, 1); assert.deepEqual(mock.xPosts[0].media.media_ids, ['M1']); assert.equal(mock.xPosts[0].text, drafts[0].hook + '\n\nWhat would you move?'); });
check('image upload uses initialize, multipart append, finalize', () => { const ps = mock.log.filter(l => l.path.startsWith('/2/media')); assert.equal(ps[0].path, '/2/media/upload/initialize'); assert.ok(ps[1].multipart); assert.equal(ps[2].path, '/2/media/upload/M1/finalize'); });
check('posting uses your OAuth 2.0 user token', () => assert.equal(mock.log.find(l => l.path === '/2/tweets').headers.authorization, 'Bearer AT1'));
check('tells you it was posted', () => assert.ok(sent().some(m => (m.text || '').startsWith('Posted:'))));
check('13:00 draft is not posted (not approved)', () => assert.equal(store.data.drafts[drafts[1].id].status, 'pending'));

// 4) Live feed: a watched account posts, you get a ready reply with a one-tap link
await waitFor(() => mock.rules.length > 0);
check('stream rule watches the accounts, skipping replies and reposts', () => assert.equal(mock.rules[0].value, '(from:bigaccount) -is:retweet -is:reply'));
mock.pushStream({ data: { id: '777', text: '5 habits that changed my life', author_id: '9', created_at: fakeNow.toISOString() }, includes: { users: [{ id: '9', username: 'bigaccount' }] } });
await waitFor(() => sent().some(m => (m.text || '').startsWith('⚡ @bigaccount')));
const alert = sent().find(m => (m.text || '').startsWith('⚡ @bigaccount'));
check('alert arrives with the drafted reply', () => { assert.ok(alert); assert.ok(alert.text.includes('Few rank their own attention')); });
check('alert button opens X with the reply filled in', () => { const u = alert.buttons[0][0].url; assert.ok(u.startsWith('https://x.com/intent/tweet?in_reply_to=777&text=')); assert.ok(decodeURIComponent(u).includes('Few rank their own attention')); });
check('alert does not post a reply by itself', () => assert.equal(mock.xPosts.length, 1));

// 5) Mentions: new mention, approve, it replies through the API
fakeNow = new Date('2026-12-12T05:05:00Z');
await agent.tick(); await idle();
const mention = sent().find(m => (m.text || '').startsWith('💬 @fan_one'));
check('new mention arrives with a draft reply', () => assert.ok(mention));
cb(mention.buttons[0][0].callback_data);
await waitFor(() => mock.xPosts.length === 2);
check('approving posts the reply to the mention', () => assert.equal(mock.xPosts[1].reply?.in_reply_to_tweet_id, '501'));

// 6) /new with a topic: researched product list with sources
const before = sent().filter(m => m.method === 'sendPhoto').length;
msg('/new best earbuds under 3000');
await waitFor(() => sent().filter(m => m.method === 'sendPhoto').length > before, 20000); await idle();
const p3 = sent().filter(m => m.method === 'sendPhoto').at(-1);
check('/new makes a draft on your topic', () => assert.ok(p3.text.includes('best earbuds under 3000')));
check('product topics use web search and show sources', () => { assert.ok(p3.text.includes('Sources: https://example.com/source')); assert.ok(mock.log.some(l => l.path.includes(':generateContent') && l.body?.tools)); });

// 7) Edit the first line
const d3 = Object.values(store.data.drafts).find(d => d.hook.includes('best earbuds under 3000'));
cb(`e:${d3.id}`); await waitFor(() => store.data.awaitEdit?.id === d3.id);
msg('My own hook for this list');
await waitFor(() => store.data.pendingEdit?.id === d3.id);
check('edit text asks before changing the post', () => { assert.ok(sent().some(m => (m.text || '').startsWith('Replace the text of')) ); assert.ok(!store.data.drafts[d3.id].hook.startsWith('My own hook')); });
cb(`ey:${d3.id}`);
await waitFor(() => sent().some(m => m.method === 'sendPhoto' && (m.text || '').startsWith('My own hook')), 20000);
check('edit text re-renders the image with your line', () => assert.ok(sent().some(m => m.method === 'sendPhoto' && m.text.includes('<code>My own hook'))));

// 7b) "No, keep the old text" and an old "Edit text" tap that has expired
cb(`e:${d3.id}`); await waitFor(() => store.data.awaitEdit?.id === d3.id);
msg('feedback that is not meant as an edit'); await waitFor(() => store.data.pendingEdit?.text === 'feedback that is not meant as an edit');
cb(`en:${d3.id}`); await waitFor(() => !store.data.pendingEdit);
check('"No" keeps the old text', () => assert.ok(store.data.drafts[d3.id].hook.startsWith('My own hook')));
store.data.awaitEdit = { id: d3.id, at: Date.now() - 11 * 60000 };
msg('a message long after tapping Edit text'); await idle(); await new Promise(r => setTimeout(r, 300));
check('an Edit text tap expires after 10 minutes', () => { assert.ok(!store.data.pendingEdit); assert.ok(!store.data.awaitEdit); assert.ok(store.data.drafts[d3.id].hook.startsWith('My own hook')); });

// 7c) Remaking the same topic skips the older draft
const nBefore = sent().filter(m => m.method === 'sendPhoto').length;
msg('/new best earbuds under 3000 rupees');
await waitFor(() => sent().filter(m => m.method === 'sendPhoto').length > nBefore, 20000); await idle();
check('remaking a topic skips the older draft', () => { assert.equal(store.data.drafts[d3.id].status, 'skipped'); assert.ok(sent().some(m => (m.text || '').startsWith('Skipped 1 older draft'))); });

// 8) Watch list via Telegram
msg('/watch @another_acc'); await waitFor(() => store.data.watch.includes('another_acc'));
check('/watch adds accounts', () => assert.ok(store.data.watch.includes('another_acc')));

// 9) Strangers are ignored
msg('hello', '999'); await waitFor(() => sent().some(m => m.text === 'This is a private bot.'));
check('ignores messages from anyone but you', () => assert.ok(sent().some(m => m.text === 'This is a private bot.')));

// 10) No-go topics are refused, your own ideas go first
msg('/new ranking political parties by honesty');
await waitFor(() => sent().some(m => (m.text || '').startsWith('That touches a no-go topic')));
check('/new refuses a no-go topic', () => assert.ok(sent().some(m => (m.text || '').startsWith('That touches a no-go topic'))));
msg('/idea ranking chai styles by how much they wake you up');
await waitFor(() => (store.data.bank || []).some(t => t.mine));
check('/idea puts your idea next in line', () => assert.equal(agent.topics.pick().topic, 'ranking chai styles by how much they wake you up'));

// 11) Trend ideas become post-it-yourself drafts (X bans automated posts about trending topics)
const nPhotos = sent().filter(m => m.method === 'sendPhoto').length;
cb('t:0');
await waitFor(() => sent().filter(m => m.method === 'sendPhoto').length > nPhotos, 20000); await idle();
const trendMsg = sent().filter(m => m.method === 'sendPhoto').at(-1);
const trendDraft = Object.values(store.data.drafts).find(d => d.trend);
check('trend draft has post-yourself buttons, no auto-post', () => { const b = trendMsg.buttons.flat(); assert.ok(b[0].url.startsWith('https://x.com/intent/tweet?text=')); assert.ok(!b.some(x => (x.callback_data || '').startsWith('a:') || (x.callback_data || '').startsWith('p:'))); assert.ok(trendMsg.text.includes('post this one yourself')); });
const postsBefore = mock.xPosts.length;
trendDraft.status = 'approved'; await agent.tick(); await idle();
check('a trend draft is never posted through the API', () => assert.equal(mock.xPosts.length, postsBefore));
trendDraft.status = 'pending';
cb(`h:${trendDraft.id}`, trendDraft.msgId); await waitFor(() => store.data.drafts[trendDraft.id].status === 'posted_by_hand');
check('"I posted it" marks the trend draft as posted by you', () => assert.equal(store.data.drafts[trendDraft.id].status, 'posted_by_hand'));

// 12) Learning: a day later it reads your post's numbers and scores the topic family
fakeNow = new Date('2026-12-14T05:00:00Z');
const learned = await agent.topics.learn();
const scored = store.data.drafts[drafts[0].id];
check('learns from your posts a day later: (30 bookmarks + 10 replies + 2 quotes) per 1,000 of 4,000 views = 10.5', () => { assert.equal(learned, 1); assert.equal(scored.score, 10.5); });
check('/topics leaderboard shows the family score', () => { const lb = agent.topics.leaderboard(); assert.equal(lb[0][0], scored.family); assert.equal(lb[0][1].avg, 10.5); });
// with two scored posts, a high random number picks from the proven family
const twin = { ...scored, id: 'twin1', postedId: 'zz', status: 'posted' }; store.data.drafts.twin1 = twin;
store.data.bank.unshift({ topic: 'Ranking proven family topic', family: scored.family, criterion: 'x', research: false, status: 'fresh', addedAt: 1 });
store.data.bank.filter(t => t.mine).forEach(t => t.status = 'used');
store.data.drafts.zlast = { id: 'zlast', family: 'Somewhere else', createdAt: Date.now() + 1e9, status: 'skipped' };
agent.rand = () => 0.95;
check('exploits the best family most of the time', () => assert.equal(agent.topics.pick().family, scored.family));
agent.rand = () => 0.05;
check('still tests other families some of the time', () => assert.notEqual(agent.topics.pick().family, scored.family));
delete store.data.drafts.zlast; delete store.data.drafts.twin1; agent.rand = undefined;

// 13) Keyword filter for watched accounts keeps reads (and cost) down
cfg.watch.keywords = ['ranking', 'best', 'side hustle'];
check('watch rule adds the keyword filter', () => assert.equal(agent.watchRules()[0].value, '(from:bigaccount OR from:another_acc) (ranking OR best OR "side hustle") -is:retweet -is:reply'));
cfg.watch.keywords = [];

// 14) Mentions can auto-reply once X approves your reply bot
cfg.mentions.auto_reply = true;
const nPosts = mock.xPosts.length;
fakeNow = new Date('2026-12-14T05:10:00Z');
await agent.tick(); await idle();
check('auto-reply posts the mention reply and tells you', () => { assert.equal(mock.xPosts.length, nPosts + 1); assert.equal(mock.xPosts.at(-1).reply?.in_reply_to_tweet_id, '501'); assert.ok(sent().some(m => (m.text || '').startsWith('🤖 Auto-replied to @fan_one'))); });
cfg.mentions.auto_reply = false;

// 15) Token refresh: an expired access token is refreshed and the new refresh token is kept
store.data.xauth.expires_at = Date.now() - 1000;
await agent.x.me();
check('expired token refreshes by itself and keeps the rotated refresh token', () => { assert.equal(store.data.xauth.refresh_token, 'RT2'); assert.equal(mock.log.filter(l => l.path === '/2/users/me').at(-1).headers.authorization, 'Bearer AT2'); assert.equal(mock.tokenCalls.at(-1).grant_type, 'refresh_token'); });

// 16) Budget cap stops the live feed
agent.cost('read', 1000);
await waitFor(() => sent().some(m => (m.text || '').startsWith('Daily X budget')));
check('budget cap warns you and pauses live alerts', () => { assert.ok(!agent.underBudget()); assert.ok(sent().some(m => (m.text || '').startsWith('Daily X budget'))); });

agent.stop();
await new Promise(r => setTimeout(r, 700)); // let the agent's poll loop finish

// 16b) MANUAL MODE: no X API at all. The bot sends finished posts; you post them on X.
{
  const mcfg = { ...loadConfig(), mode: 'manual', post_times: ['10:30', '13:00'], drafts_at: '07:00', trends: { enabled: false }, scout: { enabled: false }, weekly_report: { enabled: true, day: 'Saturday', at: '09:00' } };
  let mNow = new Date('2026-12-12T04:30:00Z');
  const mstore = new Store(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'xagent-m-')), 'state.json'));
  const menv = { GEMINI_API_KEY: 'g', GEMINI_API_BASE: mock.base, TELEGRAM_API_BASE: mock.base, TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_OWNER_ID: OWNER };
  const m = new Agent({ cfg: mcfg, store: mstore, x: new XClient(menv), tg: new Telegram(menv), ai: new AI(menv, mcfg), render: d => renderTierList(d, { executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome' }), now: () => mNow });
  const xCallsBefore = mock.log.filter(l => l.path.startsWith('/2/')).length;
  const sentBefore = sent().length;
  const mSent = () => sent().slice(sentBefore);
  const mIdle = () => waitFor(() => m.jobs.size === 0, 20000);
  const mcb = (data, messageId = 1) => m.onButton({ id: 'cb' + Math.random(), from: { id: +OWNER }, message: { message_id: messageId }, data });

  await m.tick(); await new Promise(r => setTimeout(r, 200)); await mIdle();
  const mPhotos = mSent().filter(x => x.method === 'sendPhoto');
  check('manual: morning drafts arrive with images and no Approve / Post now buttons', () => { assert.equal(mPhotos.length, 2); const b = mPhotos[0].buttons.flat().map(x => x.text).join('|'); assert.ok(b.includes('Send it ready to post now') && b.includes('New version')); assert.ok(!b.includes('Approve') && !b.includes('Post now')); assert.ok(mPhotos[0].text.includes("I'll send it ready to post at")); });

  mNow = new Date('2026-12-12T05:01:00Z'); // 10:31
  await m.tick(); await mIdle();
  const ready = mSent().filter(x => x.method === 'sendPhoto' && (x.text || '').startsWith('⏰ Time to post'));
  const d1 = Object.values(mstore.data.drafts).sort((a, b) => a.slot.localeCompare(b.slot))[0];
  check('manual: at its time the post arrives ready to post, with Open X, I posted it and snooze', () => { assert.equal(ready.length, 1); const b = ready[0].buttons.flat(); assert.ok(b[0].url.startsWith('https://x.com/intent/tweet?text=')); assert.ok(b.some(x => x.callback_data === `h:${d1.id}`)); assert.ok(b.some(x => x.callback_data === `z:${d1.id}`)); });
  check('manual: the post text also comes as tap-to-copy', () => assert.ok(mSent().some(x => x.parse_mode === 'HTML' && (x.text || '').startsWith('<code>') && x.text.includes('What would you move?'))));
  check('manual: the 13:00 post is not sent early', () => assert.equal(Object.values(mstore.data.drafts).filter(d => d.status === 'ready').length, 1));

  await mcb(`z:${d1.id}`); mNow = new Date('2026-12-12T05:32:00Z'); await m.tick(); await mIdle();
  check('manual: "30 min later" sends it again after 30 minutes', () => assert.equal(mSent().filter(x => (x.text || '').startsWith('⏰ Time to post')).length, 2));

  await mcb(`h:${d1.id}`);
  check('manual: "I posted it" marks it posted', () => { assert.equal(mstore.data.drafts[d1.id].status, 'posted_by_hand'); assert.ok(mstore.data.drafts[d1.id].postedAt); });

  mNow = new Date('2026-12-13T06:00:00Z'); await m.tick(); await mIdle();
  const ask = mSent().find(x => (x.text || '').startsWith('How did this one do on X?'));
  check('manual: a day later it asks how the post did', () => { assert.ok(ask); assert.deepEqual(ask.buttons[0].map(b => b.callback_data), [`rt:${d1.id}:3`, `rt:${d1.id}:2`, `rt:${d1.id}:1`]); });
  await mcb(`rt:${d1.id}:3`);
  check('manual: your rating feeds the topic learning', () => { const lb = m.topics.leaderboard(); assert.equal(lb[0][0], d1.family); assert.equal(lb[0][1].avg, 3); });

  await m.onUpdate({ message: { message_id: 9, from: { id: +OWNER }, chat: { id: +OWNER }, photo: [{ file_id: 'small' }, { file_id: 'big' }] } }); await mIdle();
  check('manual: a screenshot gets a reply written from the image', () => { assert.ok(mock.log.some(l => l.path.includes('/getFile'))); assert.ok(mSent().some(x => (x.text || '').includes('Screens lie less than captions'))); });
  await m.onUpdate({ message: { message_id: 10, from: { id: +OWNER }, chat: { id: +OWNER }, text: 'Top 10 habits that made me rich' } }); await mIdle();
  check('manual: pasted post text gets a reply too', () => assert.ok(mSent().some(x => (x.text || '').includes('Living by the ranking'))));
  await m.onUpdate({ message: { message_id: 11, from: { id: +OWNER }, chat: { id: +OWNER }, text: 'https://x.com/someone/status/123' } }); await mIdle();
  check('manual: an X link alone is not opened (no scraping); it asks for a screenshot', () => assert.ok(mSent().some(x => (x.text || '').startsWith("I can't open X links"))));

  await m.onUpdate({ message: { message_id: 12, from: { id: +OWNER }, chat: { id: +OWNER }, text: '/watch @someone' } });
  check('manual: /watch explains the bell alerts instead of paying for the X API', () => assert.ok(mSent().some(x => (x.text || '').startsWith("In manual mode I don't watch accounts"))));
  await m.sendWeekly();
  check('manual: weekly report works without X', () => assert.ok(mSent().some(x => (x.text || '').startsWith('Weekly report\nPosts made:'))));
  check('manual: no X API calls at all', () => assert.equal(mock.log.filter(l => l.path.startsWith('/2/')).length, xCallsBefore));
  m.stop();
}

// 16c) TREND SCOUT: free trend sources -> safe tier-list ideas at the front of the queue
{
  check('scout: parses the Google Trends RSS feed (titles, searches, headlines)', () => {
    const t = parseTrendsRss('<rss><channel><item><title>a &amp; b</title><ht:approx_traffic>10K+</ht:approx_traffic><ht:news_item_title><![CDATA[Big news]]></ht:news_item_title></item><item><title>c</title></item></channel></rss>');
    assert.deepEqual(t, [{ term: 'a & b', traffic: '10K+', news: ['Big news'] }, { term: 'c', traffic: '', news: [] }]);
  });
  const scfg = { ...loadConfig(), mode: 'manual', post_times: ['10:30', '13:00'], drafts_at: '07:00', trends: { enabled: false }, weekly_report: { enabled: false }, scout: { enabled: true, at: '06:30', geos: ['IN', 'US'], ideas_per_day: 2, ideas_from_screenshot: 3, silent: true } };
  let sNow = new Date('2026-12-13T01:01:00Z'); // 6:31 AM in India
  const sstore = new Store(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'xagent-s-')), 'state.json'));
  const senv = { GEMINI_API_KEY: 'g', GEMINI_API_BASE: mock.base, TELEGRAM_API_BASE: mock.base, TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_OWNER_ID: OWNER };
  const s = new Agent({ cfg: scfg, store: sstore, x: new XClient(senv), tg: new Telegram(senv), ai: new AI(senv, scfg), render: d => renderTierList(d, { executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome' }), now: () => sNow });
  s.scout = new Scout(s, { TRENDS_BASE: mock.base });
  const sentBefore = sent().length, logBefore = mock.log.length;
  const sSent = () => sent().slice(sentBefore);
  const sIdle = () => waitFor(() => s.jobs.size === 0, 20000);
  s.topics.add([{ topic: 'Habits that change your life', family: 'Your idea', mine: true }], { front: true });

  await s.tick(); await sIdle();
  const feeds = mock.log.slice(logBefore).filter(l => l.path === '/trending/rss').map(l => l.query.geo);
  const scoutAsk = mock.log.slice(logBefore).find(l => l.path.includes(':generateContent') && l.body.contents[0].parts[0].text.includes('TREND SCOUT'));
  const report = sSent().find(x => (x.text || '').startsWith('🔭 Trend scout'));
  check('scout: at 6:30 it reads Google Trends for India and the US', () => assert.deepEqual(feeds, ['IN', 'US']));
  check('scout: the AI sees the trends with their headlines', () => { const p = scoutAsk.body.contents[0].parts[0].text; assert.ok(p.includes('india vs australia final (2M+ searches)') && p.includes('fans pack Ahmedabad') && p.includes('taylor swift tour')); });
  const scouted = sstore.data.bank.filter(t => t.scout);
  check('scout: safe ideas join the queue; a politics idea is dropped even if the AI suggests it', () => { assert.deepEqual(scouted.map(t => t.topic), ['Ranking cricket stadiums by match-day atmosphere', 'Ranking winter drinks by warmth']); assert.equal(scouted[0].trend, 'india vs australia final'); });
  check('scout: you get a short report, sent silently, that names what it left out', () => { assert.ok(report); assert.ok(report.text.includes('Hot today: A cricket final and a cold wave') && report.text.includes('rides: india vs australia final') && report.text.includes('Left out on purpose: election results: politics')); assert.equal(mock.log.find(l => l.body?.text === report.text)?.body.disable_notification, true); });
  check('scout: your own /idea topics still go first, then the scout ideas', () => { const a = s.topics.pick(); assert.equal(a.topic, 'Habits that change your life'); a.status = 'used'; assert.equal(s.topics.pick().topic, 'Ranking cricket stadiums by match-day atmosphere'); });
  const askedBefore = mock.log.filter(l => l.path === '/trending/rss').length;
  sNow = new Date('2026-12-13T05:00:00Z'); await s.tick(); await sIdle();
  check('scout: runs once a day, not on every tick', () => assert.equal(mock.log.filter(l => l.path === '/trending/rss').length, askedBefore));

  await s.onUpdate({ message: { message_id: 20, from: { id: +OWNER }, chat: { id: +OWNER }, caption: 'trends', photo: [{ file_id: 'small' }, { file_id: 'xtrends' }] } }); await sIdle();
  const shotAsk = mock.log.filter(l => l.path.includes(':generateContent') && l.body.contents[0].parts[0].text.includes('TREND SCOUT')).at(-1);
  check('scout: a screenshot captioned "trends" is read for X trends (not answered as a reply)', () => { assert.ok(shotAsk.body.contents[0].parts.some(x => x.inlineData)); assert.ok(shotAsk.body.contents[0].parts[0].text.includes("X's trending or Explore tab")); assert.ok(sstore.data.bank.some(t => t.topic === 'Ranking winter snacks by comfort' && t.scout)); assert.ok(sSent().some(x => (x.text || '').startsWith('🔭 Trend scout, from your screenshot'))); });

  s.scout = new Scout(s, { TRENDS_BASE: mock.base }); s.cfg.scout = { ...s.cfg.scout, geos: ['XX'] };
  const bankSize = sstore.data.bank.length;
  await s.onUpdate({ message: { message_id: 21, from: { id: +OWNER }, chat: { id: +OWNER }, text: '/scout' } }); await sIdle();
  check('scout: if the trend feed is down it says so and leaves your queue alone', () => { assert.ok(sSent().some(x => (x.text || '').startsWith("Trend scout: couldn't read today's trends"))); assert.equal(sstore.data.bank.length, bankSize); });
  s.stop();
}

// 16d) FORMATS: tier lists, bell curves, 2x2 graphs and icebergs, rotated and rated
{
  check('formats: a day of 5 keeps 2 tier lists and tests each new format once', () => { const f = pickFormats(5, { cfg: { enabled: ['tier', 'curve', 'matrix', 'iceberg'], tier_min_per_day: 2 } }); assert.equal(f.filter(x => x === 'tier').length, 2); assert.deepEqual(f.filter(x => x !== 'tier').sort(), ['curve', 'iceberg', 'matrix']); });
  check('formats: once rated, it leans toward the format you rate best', () => {
    const drafts = {}; let k = 0; const add = (format, score, n) => { for (let i = 0; i < n; i++) drafts['d' + k++] = { format, score, postedAt: '2026-12-0' + (i + 1), status: 'posted_by_hand' }; };
    add('curve', 3, 4); add('matrix', 1, 4); add('iceberg', 1, 4); add('tier', 2, 4);
    let seed = 42; const rand = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
    const picks = []; for (let i = 0; i < 300; i++) picks.push(...pickFormats(3, { cfg: { enabled: ['tier', 'curve', 'matrix', 'iceberg'], tier_min_per_day: 0, explore_share: 0.3 }, drafts, rand }));
    const count = f => picks.filter(x => x === f).length;
    assert.ok(count('curve') > count('matrix') && count('curve') > count('iceberg'));
  });
  check('formats: a topic can ask for its format in words', () => { assert.equal(hintedFormat('Books that can change your life, ranked S tier to worst', ['tier', 'curve']), 'tier'); assert.equal(hintedFormat('The chai iceberg', ['tier', 'iceberg']), 'iceberg'); assert.equal(hintedFormat('Side hustles on a 2x2 graph', ['matrix']), 'matrix'); assert.equal(hintedFormat('Habits ranked by IQ', ['curve']), 'curve'); assert.equal(hintedFormat('Chai styles', ['tier']), null); });

  const fcfg = { ...loadConfig(), mode: 'manual', post_times: ['10:30', '12:30', '16:00', '19:30', '22:00'], drafts_at: '07:00', trends: { enabled: false }, weekly_report: { enabled: false }, scout: { enabled: false }, formats: { enabled: ['tier', 'curve', 'matrix', 'iceberg'], tier_min_per_day: 2 } };
  let fNow = new Date('2026-12-14T01:31:00Z'); // 7:01 AM in India
  const fstore = new Store(path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'xagent-f-')), 'state.json'));
  const fenv = { GEMINI_API_KEY: 'g', GEMINI_API_BASE: mock.base, TELEGRAM_API_BASE: mock.base, TELEGRAM_BOT_TOKEN: 'tok', TELEGRAM_OWNER_ID: OWNER };
  const F = new Agent({ cfg: fcfg, store: fstore, x: new XClient(fenv), tg: new Telegram(fenv), ai: new AI(fenv, fcfg), render: d => renderTierList(d, { executablePath: process.env.CHROME_PATH || '/usr/bin/google-chrome' }), now: () => fNow });
  F.rand = () => 0.99;
  const sentBefore = sent().length; const fSent = () => sent().slice(sentBefore);
  const fIdle = () => waitFor(() => F.jobs.size === 0, 60000);
  F.topics.add([{ topic: 'Books that can change your life, ranked S tier to worst', family: 'Your idea', mine: true }], { front: true });
  F.topics.add([{ topic: 'SKIPME supplements', family: 'Your idea', mine: true }], { front: true });
  await F.tick(); await new Promise(r => setTimeout(r, 200)); await fIdle();
  const drafts = Object.values(fstore.data.drafts).filter(d => d.status !== 'skipped').sort((a, b) => a.slot.localeCompare(b.slot));
  const photos = fSent().filter(x => x.method === 'sendPhoto');
  check('formats: the morning plan fills all 5 slots with a mix of formats', () => { assert.equal(drafts.length, 5); assert.deepEqual(drafts.map(d => d.format).sort(), ['curve', 'iceberg', 'matrix', 'tier', 'tier']); });
  check('formats: every format is drawn as an image', () => { assert.equal(photos.length, 5); assert.ok(photos.every(p => p.hasPng)); });
  check('formats: the caption says which format it is', () => { for (const n of ['🎨 Bell curve', '🎨 2x2 graph', '🎨 Iceberg', '🎨 Tier list']) assert.ok(photos.some(p => p.text.includes(n)), n); });
  check('formats: a failing idea is skipped and the day still fills up (with a heads-up)', () => { assert.equal(drafts[0].topic, 'Books that can change your life, ranked S tier to worst'); assert.ok(fSent().some(x => (x.text || '').startsWith('Heads up: I skipped 1 idea'))); });
  check('formats: "ranked S tier" in your idea keeps it a tier list', () => assert.equal(drafts[0].format, 'tier'));
  const curveD = drafts.find(d => d.format === 'curve');
  check('formats: the AI caption becomes the post text, and "Nothing to check" is not shown', () => { const p = photos.find(x => x.text.includes('🎨 Bell curve')); assert.ok(p.text.includes('<code>everything people do about') && p.text.includes('The middle is where most people should live.')); assert.ok(!p.text.includes('Check before posting')); assert.equal(F.postText(curveD).split('\n').length, 3); });
  check('formats: draft captions are sent as HTML so the post text is tap-to-copy', () => assert.ok(mock.log.some(l => l.path.endsWith('/sendPhoto') && l.multipart)));
  check('formats: a bell curve stores its three zones', () => { assert.equal(curveD.zones.length, 3); assert.equal(curveD.zones[0].verdict, '0% chance'); assert.ok(curveD.zones[2].items.includes('asymmetric bets')); });
  const mcb = (data) => F.onButton({ id: 'cb' + Math.random(), from: { id: +OWNER }, message: { message_id: 1 }, data });
  await mcb(`n:${curveD.id}`); await fIdle();
  check('formats: "New version" keeps the format', () => { const v = Object.values(fstore.data.drafts).filter(d => d.slot === curveD.slot && d.status !== 'skipped'); assert.equal(v.length, 1); assert.equal(v[0].format, 'curve'); assert.notEqual(v[0].id, curveD.id); });
  await F.onUpdate({ message: { message_id: 30, from: { id: +OWNER }, chat: { id: +OWNER }, text: '/new iceberg chai' } }); await fIdle();
  check('formats: /new iceberg chai makes an iceberg', () => { assert.ok(fSent().some(x => (x.text || '') === 'Making an iceberg about "chai"…')); assert.ok(Object.values(fstore.data.drafts).some(d => d.format === 'iceberg' && d.topic === 'chai')); });
  await F.onUpdate({ message: { message_id: 31, from: { id: +OWNER }, chat: { id: +OWNER }, text: '/new curve BROKEN topic' } }); await fIdle();
  check('formats: if a new format comes out broken it falls back to a tier list', () => { const d = Object.values(fstore.data.drafts).find(x => x.topic === 'BROKEN topic'); assert.ok(d); assert.equal(d.format, 'tier'); assert.ok(d.tiers.length >= 3); });
  // the editor and the critic
  const gemBefore = mock.log.length;
  await F.onUpdate({ message: { message_id: 40, from: { id: +OWNER }, chat: { id: +OWNER }, text: '/new PLANMATRIX Sam Altman style rules' } }); await fIdle();
  const pm = Object.values(fstore.data.drafts).find(x => x.topic === 'PLANMATRIX Sam Altman style rules');
  check('brain: the editor can switch the format when it fits better (good advice -> 2x2, not a D tier)', () => { assert.equal(pm.format, 'matrix'); assert.ok(pm.plan.angle.includes('mapped by how hard')); });
  check('brain: the writer is told the plan and the exact count', () => { const w = mock.log.slice(gemBefore).find(l => l.path.includes(':generateContent') && l.body.contents[0].parts[0].text.startsWith('MATRIX POST')); assert.ok(w.body.contents[0].parts[0].text.includes("Editor's plan, follow it: Every rule mapped") && w.body.contents[0].parts[0].text.includes('Use exactly 8 items.')); });
  check('brain: the draft shows the angle', () => assert.ok(fSent().some(x => (x.text || '').includes('🧠 Angle: Every rule mapped by how hard it is'))));
  await F.onUpdate({ message: { message_id: 41, from: { id: +OWNER }, chat: { id: +OWNER }, text: '/new PLANLABELS rules' } }); await fIdle();
  const pl = Object.values(fstore.data.drafts).find(x => x.topic === 'PLANLABELS rules');
  check('brain: tier labels fit the angle instead of always S to D', () => assert.deepEqual(pl.tiers.map(t => t.name), ['Do this first', 'This year', 'Later']));
  await F.onUpdate({ message: { message_id: 42, from: { id: +OWNER }, chat: { id: +OWNER }, text: '/new tier REVIEWFIX things' } }); await fIdle();
  const rf = Object.values(fstore.data.drafts).find(x => x.topic === 'REVIEWFIX things');
  check('brain: the critic can fix a draft before you see it', () => { assert.equal(rf.hook, 'Ranking REVIEWFIX things, fixed by the critic'); assert.equal(rf.reviewed, 'fixed'); assert.equal(rf.caption.split('\n')[0], 'Fixed caption line one'); });
  check('brain: a format you ask for by name stays fixed', () => assert.equal(rf.format, 'tier'));
  await F.onUpdate({ message: { message_id: 32, from: { id: +OWNER }, chat: { id: +OWNER }, text: '/topics' } }); await fIdle();
  check('formats: /topics lists the formats being tested', () => assert.ok(fSent().some(x => (x.text || '').includes('Formats:\nTier list:') && x.text.includes('Bell curve: not rated yet'))));
  F.stop();
}

// 17) Claiming the bot with the setup link (no need to look up your Telegram id)
let claimed = null;
const tg2 = new Telegram({ ...env, TELEGRAM_OWNER_ID: '', TELEGRAM_CLAIM_CODE: 'abc123' }, { ownerStore: { get: () => claimed, set: v => { claimed = v; } } });
let run2 = true;
tg2.poll(() => {}, { shouldRun: () => run2 });
msg('/start wrong', '777');
await waitFor(() => sent().some(m => (m.text || '').startsWith('Open the setup link')));
check('a wrong setup code does not claim the bot', () => assert.equal(claimed, null));
msg('/start  abc123 ', '777');
await waitFor(() => claimed === '777');
check('the setup link makes you the only owner (extra spaces are fine)', () => { assert.equal(claimed, '777'); assert.equal(tg2.owner, '777'); });
msg('hi', '888');
await waitFor(() => sent().filter(m => m.text === 'This is a private bot.').length >= 2);
check('after claiming, strangers are ignored', () => assert.ok(sent().filter(m => m.text === 'This is a private bot.').length >= 2));
run2 = false; await new Promise(r => setTimeout(r, 500));
// 16e) 2x2 graph spread and short image titles
{
  const sp = spreadItems([{ name: 'a', x: 2, y: 3 }, { name: 'b', x: -1, y: -4 }, { name: 'c', x: 0, y: 1 }, { name: 'd', x: 3, y: -2 }]);
  check('2x2 scores are stretched to use the whole board', () => { assert.ok(Math.max(...sp.map(i => Math.abs(i.x - 50))) >= 45); assert.ok(Math.max(...sp.map(i => Math.abs(i.y - 50))) >= 45); assert.ok(sp.every(i => Math.abs(i.x - 50) >= 8 && Math.abs(i.y - 50) >= 8)); });
  const legacy = spreadItems([{ name: 'a', x: 30, y: 70 }, { name: 'b', x: 60, y: 40 }]);
  check('older 0-100 graph scores still work', () => { assert.ok(legacy[0].x < 50 && legacy[0].y > 50 && legacy[1].x > 50 && legacy[1].y < 50); });
  const many = shapeF('matrix', { x: { low: 'a', high: 'b' }, y: { low: 'c', high: 'd' }, quadrants: {}, items: Array.from({ length: 20 }, (_, i) => ({ name: 'Item ' + i, x: (i % 2 ? 1 : -1) * (1 + i % 9), y: (i % 4 < 2 ? 1 : -1) * (2 + i % 7) })) });
  check('a 2x2 graph keeps at most 12 items', () => assert.equal(many.matrix.items.length, 12));
  const crowd = shapeF('matrix', { x: { low: 'a', high: 'b' }, y: { low: 'c', high: 'd' }, quadrants: {}, items: Array.from({ length: 10 }, (_, i) => ({ name: 'Crowd ' + i, x: 5 + i % 3, y: 4 + i % 4 })) });
  check('a crowded box keeps at most 5 items', () => assert.equal(crowd.matrix.items.length, 5));
  check('image titles stay short', () => { assert.equal(imageTitle('', 'The most dangerous habits never feel like vices. They feel like productivity:'), 'The most dangerous habits never feel like vices.'); assert.equal(imageTitle('Habits that quietly ruin your 20s:', 'x'), 'Habits that quietly ruin your 20s'); assert.ok(imageTitle('', 'word '.repeat(30)).length <= 57); });
}

// 16f) /update
{
  agent.updater = async () => ({ changed: false, head: 'abc123 latest' });
  await agent.onUpdate({ message: { message_id: 1, from: { id: +OWNER }, chat: { id: +OWNER }, text: '/update' } });
  check('/update says when it is already up to date', () => assert.ok(sent().some(m => (m.text || '') === 'Already up to date (abc123 latest).')));
  agent.updater = async () => ({ changed: true, head: 'def456 newer' });
  await agent.onUpdate({ message: { message_id: 1, from: { id: +OWNER }, chat: { id: +OWNER }, text: '/update' } });
  check('/update reports the new version', () => assert.ok(sent().some(m => (m.text || '').startsWith('Updated to def456 newer.'))));
  agent.updater = null;
}

mock.close();
const failed = results.filter(r => r[0] === 'FAIL');
for (const r of results) console.log(r[0], r[1], r[2] || '');
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
