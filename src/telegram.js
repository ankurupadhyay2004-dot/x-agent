import { log, warn, sleep } from './util.js';

// Minimal Telegram Bot API client using long polling (no public server needed).
export class Telegram {
  // ownerStore: { get(), set(id) } keeps the owner claimed with the setup link (t.me/<bot>?start=<TELEGRAM_CLAIM_CODE>)
  constructor(env, { ownerStore } = {}) {
    const api = (env.TELEGRAM_API_BASE || 'https://api.telegram.org').replace(/\/$/, '');
    this.base = `${api}/bot${env.TELEGRAM_BOT_TOKEN}`;
    this.fileBase = `${api}/file/bot${env.TELEGRAM_BOT_TOKEN}`;
    this.envOwner = env.TELEGRAM_OWNER_ID ? String(env.TELEGRAM_OWNER_ID) : '';
    this.claimCode = env.TELEGRAM_CLAIM_CODE || '';
    this.ownerStore = ownerStore || { get: () => this._o, set: v => { this._o = v; } };
    this.offset = 0;
  }
  get owner() { return this.envOwner || String(this.ownerStore.get() || ''); }
  async call(method, params = {}, form) {
    const res = await fetch(`${this.base}/${method}`, form
      ? { method: 'POST', body: form }
      : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(params) });
    const data = await res.json().catch(() => ({}));
    if (!data.ok) throw new Error(`Telegram ${method} failed: ${data.description || res.status}`);
    return data.result;
  }
  text(chatId, text, buttons, { silent = false } = {}) {
    return this.call('sendMessage', { chat_id: chatId || this.owner, text: text.slice(0, 4000), disable_web_page_preview: true, disable_notification: silent || undefined, reply_markup: buttons ? { inline_keyboard: buttons } : undefined });
  }
  html(chatId, html, buttons) {
    return this.call('sendMessage', { chat_id: chatId || this.owner, text: html.slice(0, 4000), parse_mode: 'HTML', disable_web_page_preview: true, reply_markup: buttons ? { inline_keyboard: buttons } : undefined });
  }
  // Download a file you sent to the bot (for example a screenshot).
  async download(fileId) {
    const f = await this.call('getFile', { file_id: fileId });
    const res = await fetch(`${this.fileBase}/${f.file_path}`);
    if (!res.ok) throw new Error(`Telegram file download failed (${res.status})`);
    return Buffer.from(await res.arrayBuffer());
  }
  photo(chatId, png, caption, buttons, { html = false } = {}) {
    const form = new FormData();
    form.append('chat_id', chatId || this.owner);
    form.append('photo', new Blob([png], { type: 'image/png' }), 'post.png');
    if (caption) form.append('caption', caption.slice(0, 1000));
    if (html) form.append('parse_mode', 'HTML');
    if (buttons) form.append('reply_markup', JSON.stringify({ inline_keyboard: buttons }));
    return this.call('sendPhoto', {}, form);
  }
  setButtons(chatId, messageId, buttons) {
    return this.call('editMessageReplyMarkup', { chat_id: chatId || this.owner, message_id: messageId, reply_markup: { inline_keyboard: buttons || [] } }).catch(e => warn(e.message));
  }
  answer(callbackId, text) { return this.call('answerCallbackQuery', { callback_query_id: callbackId, text: text ? text.slice(0, 190) : undefined }).catch(() => {}); }

  // Calls onUpdate for each message/callback from the owner. Messages from anyone else get a short reply.
  async poll(onUpdate, { shouldRun = () => true } = {}) {
    while (shouldRun()) {
      try {
        const updates = await this.call('getUpdates', { offset: this.offset, timeout: 50, allowed_updates: ['message', 'callback_query'] });
        for (const u of updates) {
          this.offset = u.update_id + 1;
          const from = String((u.message || u.callback_query)?.from?.id || '');
          const chat = String((u.message || u.callback_query?.message)?.chat?.id || '');
          if (!this.owner) {
            const txt = (u.message?.text || '').trim();
            if (this.claimCode && (txt.replace(/\s+/g, ' ').trim() === `/start ${this.claimCode}` || txt.trim() === this.claimCode)) {
              this.ownerStore.set(from);
              await this.text(chat, 'Done: this bot now answers only you. Send /help to see what I can do.');
            } else if (u.message) {
              await this.text(chat, this.claimCode ? 'Open the setup link the installer printed to claim this bot.' : `Your Telegram user id is ${from}. Put it in .env as TELEGRAM_OWNER_ID and restart the agent.`);
            }
            continue;
          }
          if (from !== this.owner) { if (u.message) await this.text(chat, 'This is a private bot.').catch(() => {}); continue; }
          try { await onUpdate(u); } catch (e) { warn('telegram handler error', e.message); }
        }
      } catch (e) {
        warn('telegram poll error:', e.message); await sleep(5000);
      }
    }
  }
}
