import crypto from 'node:crypto';
import { log, warn, sleep } from './util.js';

// X API v2 client.
// Posting, media and your own data use OAuth 2.0 user tokens (Authorization Code + PKCE).
// You connect once with /connect in Telegram; the agent refreshes the token by itself.
// Apps created before 1 December 2026 can instead use OAuth 1.0a keys (X_ACCESS_TOKEN etc.).
// The live feed (filtered stream) uses the app's Bearer token.
const enc = s => encodeURIComponent(String(s)).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());

export function oauth1Header({ method, url, consumerKey, consumerSecret, token, tokenSecret, nonce, timestamp, extraParams = {} }) {
  const oauth = {
    oauth_consumer_key: consumerKey,
    oauth_nonce: nonce || crypto.randomBytes(16).toString('hex'),
    oauth_signature_method: 'HMAC-SHA1',
    oauth_timestamp: timestamp || Math.floor(Date.now() / 1000).toString(),
    oauth_token: token,
    oauth_version: '1.0'
  };
  const u = new URL(url);
  const params = { ...Object.fromEntries(u.searchParams), ...extraParams, ...oauth };
  const paramStr = Object.keys(params).sort().map(k => `${enc(k)}=${enc(params[k])}`).join('&');
  const base = [method.toUpperCase(), enc(u.origin + u.pathname), enc(paramStr)].join('&');
  oauth.oauth_signature = crypto.createHmac('sha1', `${enc(consumerSecret)}&${enc(tokenSecret)}`).update(base).digest('base64');
  return 'OAuth ' + Object.keys(oauth).sort().map(k => `${enc(k)}="${enc(oauth[k])}"`).join(', ');
}

export const SCOPES = 'tweet.read tweet.write users.read media.write offline.access';
const b64url = buf => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export class XClient {
  // tokens: { get() -> {access_token, refresh_token, expires_at} | null, set(t) } — where OAuth 2.0 tokens are kept
  constructor(env, onCost, { tokens } = {}) {
    this.base = (env.X_API_BASE || 'https://api.x.com').replace(/\/$/, '');
    this.authBase = (env.X_AUTH_BASE || 'https://x.com').replace(/\/$/, '');
    this.keys = { consumerKey: env.X_API_KEY, consumerSecret: env.X_API_SECRET, token: env.X_ACCESS_TOKEN, tokenSecret: env.X_ACCESS_SECRET };
    this.oauth1 = !!(env.X_ACCESS_TOKEN && env.X_ACCESS_SECRET && env.X_API_KEY && env.X_API_SECRET);
    this.client = { id: env.X_CLIENT_ID, secret: env.X_CLIENT_SECRET, redirect: env.X_REDIRECT_URI };
    this.tokens = tokens || { get: () => this._t, set: t => { this._t = t; } };
    this.bearer = env.X_BEARER_TOKEN;
    this.onCost = onCost || (() => {});
  }

  /* ----- OAuth 2.0 (Authorization Code with PKCE) ----- */
  connected() { return this.oauth1 || !!this.tokens.get()?.refresh_token; }
  authLink() {
    const verifier = b64url(crypto.randomBytes(48));
    const state = b64url(crypto.randomBytes(16));
    const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
    const q = new URLSearchParams({ response_type: 'code', client_id: this.client.id, redirect_uri: this.client.redirect, scope: SCOPES, state, code_challenge: challenge, code_challenge_method: 'S256' });
    return { url: `${this.authBase}/i/oauth2/authorize?${q}`, verifier, state };
  }
  async #token(params) {
    const headers = { 'Content-Type': 'application/x-www-form-urlencoded' };
    const body = new URLSearchParams(params);
    if (this.client.secret) headers.Authorization = 'Basic ' + Buffer.from(`${this.client.id}:${this.client.secret}`).toString('base64');
    else body.set('client_id', this.client.id);
    const res = await fetch(`${this.base}/2/oauth2/token`, { method: 'POST', headers, body });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.access_token) throw Object.assign(new Error(`X sign-in failed (${res.status}): ${data.error_description || data.error || 'no token'}`), { status: res.status, auth: true });
    const t = { access_token: data.access_token, refresh_token: data.refresh_token || this.tokens.get()?.refresh_token, expires_at: Date.now() + (data.expires_in || 7200) * 1000, scope: data.scope };
    this.tokens.set(t);
    return t;
  }
  exchangeCode(code, verifier) { return this.#token({ grant_type: 'authorization_code', code, redirect_uri: this.client.redirect, code_verifier: verifier }); }
  async accessToken(force = false) {
    const t = this.tokens.get();
    if (!t?.refresh_token) throw Object.assign(new Error('X is not connected yet. Send /connect to your bot.'), { auth: true });
    if (!force && t.access_token && t.expires_at - 120000 > Date.now()) return t.access_token;
    // one refresh at a time; X rotates the refresh token on every use
    this.refreshing ||= this.#token({ grant_type: 'refresh_token', refresh_token: t.refresh_token }).finally(() => { this.refreshing = null; });
    return (await this.refreshing).access_token;
  }

  async user(method, path, { json, form } = {}, retried = false) {
    const url = this.base + path;
    const headers = { Authorization: this.oauth1 ? oauth1Header({ method, url, ...this.keys }) : `Bearer ${await this.accessToken()}` };
    let body;
    if (json) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(json); }
    if (form) body = form;
    const res = await fetch(url, { method, headers, body });
    if (res.status === 401 && !this.oauth1 && !retried) { await this.accessToken(true); return this.user(method, path, { json, form }, true); }
    return this.#read(res, method, path);
  }
  async app(method, path, json) {
    const url = this.base + path;
    const headers = { Authorization: `Bearer ${this.bearer}` };
    if (json) headers['Content-Type'] = 'application/json';
    const res = await fetch(url, { method, headers, body: json ? JSON.stringify(json) : undefined });
    return this.#read(res, method, path);
  }
  async #read(res, method, path) {
    const text = await res.text();
    let data; try { data = text ? JSON.parse(text) : {}; } catch { data = { raw: text }; }
    if (!res.ok) {
      const msg = data?.detail || data?.title || data?.errors?.[0]?.message || text.slice(0, 200);
      const err = new Error(`X ${method} ${path} failed (${res.status}): ${msg}`);
      err.status = res.status; err.data = data;
      throw err;
    }
    return data;
  }

  /* ----- account ----- */
  async me() {
    const r = await this.user('GET', '/2/users/me?user.fields=public_metrics,username,name');
    this.onCost('owned', 1);
    return r.data;
  }
  async myPosts(userId, max = 50) {
    const r = await this.user('GET', `/2/users/${userId}/tweets?max_results=${Math.min(100, Math.max(5, max))}&exclude=retweets,replies&tweet.fields=created_at,public_metrics`);
    this.onCost('owned', (r.data || []).length);
    return r.data || [];
  }
  async mentions(userId, sinceId) {
    const q = new URLSearchParams({ max_results: '20', 'tweet.fields': 'created_at,author_id,conversation_id', expansions: 'author_id', 'user.fields': 'username,name' });
    if (sinceId) q.set('since_id', sinceId);
    const r = await this.user('GET', `/2/users/${userId}/mentions?${q}`);
    this.onCost('owned', (r.data || []).length);
    const users = Object.fromEntries((r.includes?.users || []).map(u => [u.id, u]));
    return { posts: (r.data || []).map(p => ({ ...p, author: users[p.author_id] })), newest: r.meta?.newest_id };
  }

  /* ----- posting ----- */
  async uploadImage(buffer, mime = 'image/png') {
    const init = await this.user('POST', '/2/media/upload/initialize', { json: { media_type: mime, total_bytes: buffer.length, media_category: 'tweet_image' } });
    const id = init.data.id;
    const CHUNK = 4 * 1024 * 1024;
    for (let i = 0, seg = 0; i < buffer.length; i += CHUNK, seg++) {
      const form = new FormData();
      form.append('segment_index', String(seg));
      form.append('media', new Blob([buffer.subarray(i, i + CHUNK)], { type: mime }), 'image.png');
      await this.user('POST', `/2/media/upload/${id}/append`, { form });
    }
    const fin = await this.user('POST', `/2/media/upload/${id}/finalize`);
    let info = fin.data?.processing_info;
    while (info && (info.state === 'pending' || info.state === 'in_progress')) {
      await sleep((info.check_after_secs || 1) * 1000);
      const st = await this.user('GET', `/2/media/upload?command=STATUS&media_id=${id}`);
      info = st.data?.processing_info;
      if (info?.state === 'failed') throw new Error('X could not process the image');
    }
    return id;
  }
  async post({ text, mediaIds, replyTo }) {
    const json = {};
    if (text) json.text = text;
    if (mediaIds?.length) json.media = { media_ids: mediaIds };
    if (replyTo) json.reply = { in_reply_to_tweet_id: replyTo };
    const r = await this.user('POST', '/2/tweets', { json });
    this.onCost(replyTo ? 'reply' : 'post', 1);
    return r.data;
  }

  /* ----- live feed (filtered stream) ----- */
  async getRules() { return (await this.app('GET', '/2/tweets/search/stream/rules')).data || []; }
  async setRules(wanted) {
    // wanted: [{ value, tag }]. Keeps matching rules, removes ours that changed, adds new ones.
    const current = await this.getRules();
    const ours = current.filter(r => String(r.tag || '').startsWith('xagent:'));
    const keep = new Set(wanted.map(w => w.value));
    const remove = ours.filter(r => !keep.has(r.value)).map(r => r.id);
    if (remove.length) await this.app('POST', '/2/tweets/search/stream/rules', { delete: { ids: remove } });
    const have = new Set(ours.map(r => r.value));
    const add = wanted.filter(w => !have.has(w.value));
    if (add.length) await this.app('POST', '/2/tweets/search/stream/rules', { add });
    return { added: add.length, removed: remove.length };
  }
  // Calls onPost(post) for each matching post. Reconnects with backoff. Resolves only when stop() is called.
  async stream(onPost, { shouldRun = () => true } = {}) {
    const q = new URLSearchParams({ 'tweet.fields': 'created_at,author_id,conversation_id,referenced_tweets,lang', expansions: 'author_id', 'user.fields': 'username,name,public_metrics' });
    let backoff = 1000;
    while (shouldRun()) {
      const ctrl = new AbortController();
      let timer;
      const kick = () => { clearTimeout(timer); timer = setTimeout(() => ctrl.abort(), 45000); };
      try {
        kick();
        const res = await fetch(`${this.base}/2/tweets/search/stream?${q}`, { headers: { Authorization: `Bearer ${this.bearer}` }, signal: ctrl.signal });
        if (res.status === 429) { warn('stream: too many connections, waiting 60 s'); await sleep(60000); continue; }
        if (!res.ok) throw Object.assign(new Error(`stream HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`), { status: res.status });
        log('stream: connected'); backoff = 1000;
        const reader = res.body.getReader(); const dec = new TextDecoder(); let buf = '';
        while (shouldRun()) {
          const { value, done } = await reader.read();
          if (done) break;
          kick();
          buf += dec.decode(value, { stream: true });
          let i;
          while ((i = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
            if (!line) continue; // keep-alive
            let msg; try { msg = JSON.parse(line); } catch { continue; }
            if (!msg.data) continue;
            const users = Object.fromEntries((msg.includes?.users || []).map(u => [u.id, u]));
            this.onCost('read', 1);
            try { await onPost({ ...msg.data, author: users[msg.data.author_id], rules: msg.matching_rules || [] }); } catch (e) { warn('stream handler error', e.message); }
          }
        }
        try { ctrl.abort(); } catch { }
        if (shouldRun()) { log('stream: closed by X, reconnecting'); await sleep(2000); }
      } catch (e) {
        if (!shouldRun()) break;
        warn('stream dropped:', e.message, `- reconnecting in ${Math.round(backoff / 1000)} s`);
        await sleep(backoff); backoff = Math.min(backoff * 2, 5 * 60 * 1000);
      } finally { clearTimeout(timer); }
    }
  }
}

export const replyIntent = (postId, text) => `https://x.com/intent/tweet?in_reply_to=${postId}&text=${encodeURIComponent(text)}`;
export const postUrl = (username, id) => `https://x.com/${username || 'i'}/status/${id}`;
