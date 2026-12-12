import { loadEnv, loadConfig, Store, log } from './util.js';
import { XClient } from './x.js';
import { Telegram } from './telegram.js';
import { AI } from './ai.js';
import { renderTierList } from './render.js';
import { Agent } from './agent.js';

loadEnv();
const cfg = loadConfig();
const oauth1 = ['X_API_KEY', 'X_API_SECRET', 'X_ACCESS_TOKEN', 'X_ACCESS_SECRET'].every(k => process.env[k]);
const manual = (cfg.mode || 'manual') !== 'api';
// Manual mode needs no X keys at all: you post the finished posts yourself.
const need = [...(manual ? [] : [...(oauth1 ? [] : ['X_CLIENT_ID', 'X_CLIENT_SECRET', 'X_REDIRECT_URI']), 'X_BEARER_TOKEN']), 'GEMINI_API_KEY', 'TELEGRAM_BOT_TOKEN'];
const missing = need.filter(k => !process.env[k]);
if (missing.length) {
  console.error(`Missing in .env: ${missing.join(', ')}\nCopy .env.example to .env and fill it in (see README).`);
  process.exit(1);
}

const store = new Store();
const agent = new Agent({
  cfg, store,
  // OAuth 2.0 tokens live in data/state.json (never in git) and refresh by themselves
  x: new XClient(process.env, null, { tokens: { get: () => store.data.xauth, set: t => { store.data.xauth = t; store.save(); } } }),
  tg: new Telegram(process.env, { ownerStore: { get: () => store.data.owner, set: v => { store.data.owner = v; store.save(); } } }),
  ai: new AI(process.env, cfg),
  render: data => renderTierList(data)
});

const shutdown = () => { log('agent: stopping'); agent.stop(); store.save(); setTimeout(() => process.exit(0), 500); };
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
if (!process.env.TELEGRAM_OWNER_ID && !store.data.owner) log(process.env.TELEGRAM_CLAIM_CODE ? 'Claim your bot: open t.me/<your bot>?start=' + process.env.TELEGRAM_CLAIM_CODE : 'TELEGRAM_OWNER_ID is empty: send /start to your bot to get your id.');
agent.start();
