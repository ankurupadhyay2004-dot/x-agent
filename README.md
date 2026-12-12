# X Agent

An open-source agent that makes your X (Twitter) posts and sends them to you on Telegram.

## Two modes

- **Manual (default, no X costs):** the agent makes the posts and sends them to Telegram at their time, ready to post. You post them on X yourself in about 20 seconds. No X developer keys or X API credit needed.
- **API:** the agent also posts for you, watches accounts and handles mentions through the paid X API. Set `AGENT_MODE=api` in `.env`.

## What it does (both modes)

- **Writes 5 tier-list posts a day on any comparison people love to argue about** (study methods, cities, apps, snacks, careers, inventions, gadgets under a budget…) and draws the image for each one.
- **Morning preview:** at 7:00 you get the day's drafts with New version, Edit text and Skip buttons.
- **Ready to post at each time slot (manual):** the image, the text as tap-to-copy, an **Open X with the text** button, **I posted it**, and **30 min later**.
- **Replies for you (manual):** send the bot a screenshot of any X post (or paste its text) and it writes a reply in your voice. Turn on the bell 🔔 on big accounts in the X app to get alerted when they post.
- **Learns what works:** in manual mode it asks a day after each post how it did (Great / Okay / Flop); in API mode it reads the post's numbers. About 70% of new posts come from the best topic families and 30% test new ones.
- **Keeps a bank of ideas** that the AI refills when it runs low. Add your own with `/idea`; yours go first.
- **Never posts no-go topics:** politics, religion or caste, ranking groups of people, crypto or stock picks, medical claims, war and tragedies.
- **Daily trending ideas** and a **weekly report**.

## API mode extras

- Posts approved drafts at their time slot.
- **Fast replies:** watches the accounts you choose and sends you each new post with a reply and a **Reply on X** button.
- **Mentions:** drafts a reply to each mention; tap Approve and it replies. After X approves your AI reply bot, set `mentions.auto_reply` to `true`.
- **Budget cap** so X API costs can never run away.

## What X allows (API mode)

- Since February 2026, X only accepts an API reply when the original author has @mentioned you or quoted your post. So the agent can reply to your mentions itself, but replies to other people's posts must be posted by you. The agent does everything up to that last tap.
- X permanently suspends accounts that use scraping or browser automation. This agent only uses the official API.
- Because you approve every post, you are a person using a tool. If you ever change it to post with no approval, turn on X's "automated account" label first.
- AI reply bots need X's written approval. Mention replies wait for your tap unless you set `mentions.auto_reply` after approval.
- X bans automated posts about trending topics, so trend ideas are posted by you.

## What it costs

**Manual mode:** a small always-on server (about $5 to $7 a month, or your own computer while it is on) and Gemini (free tier works; a paid key adds web research for product and price topics, usually a few dollars a month). No X API costs.

**API mode** adds X API charges:

| Thing | Price | Typical month |
| --- | --- | --- |
| Posting (per post, no link) | $0.015 | 150 posts ≈ $2.25 |
| Reading watched posts (live feed) | $0.005 per post | 300 posts a day ≈ $45 |
| Reading your own posts, mentions, followers | $0.001 each | under $1 |
| Replying to a mention | $0.01 | under $1 |
| Gemini (writing) | free tier, then pay as you go | $0 to a few dollars |
| Server (always on) | any small Ubuntu server | about $5 |

X prices change; check console.x.com. The daily cap in `config.json` (`budget.daily_usd_cap`, default $2) pauses the live feed when reached. Watch fewer, more relevant accounts to spend less.

## Setup (about 20 minutes)

### Manual mode
1. **Telegram bot:** in Telegram, message **@BotFather**, send `/newbot`, pick a name and a username ending in `bot`. Keep the token.
2. **Gemini key:** get one at **aistudio.google.com/apikey**.
3. **Server:** rent a small Ubuntu 24.04 server with 2 GB of RAM (for example Hetzner Cloud) and sign in from your computer's terminal: `ssh root@<server ip>`. Run:
   ```bash
   curl -fsSL https://raw.githubusercontent.com/ankurupadhyay2004-dot/x-agent/main/scripts/install.sh | bash
   ```
   Answer `n` to the X API question and paste your Gemini key and bot token.
4. Open the link it prints (`t.me/<your bot>?start=…`) on your phone and tap **Start**. Done: drafts arrive at 7:00 and each post arrives ready at its time.

### API mode
#### 1. X developer app
1. At **console.x.com**, open **Apps** and your app. Under **Settings > User authentication settings** choose **Read and write**, type **Web app, automated app or bot**, and set the callback URL to your copy of `callback.html` (for example `https://<you>.github.io/x-agent/callback.html`).
2. Copy the **OAuth 2.0 Client ID and Client Secret** shown when you save (use **Regenerate** if you missed them).
3. Under **Keys & Tokens**, **Generate** the **Bearer Token** (used for the live feed).
4. Under **Billing > Credits**, buy a little credit ($5 to $10) and set a spending limit.

X apps created on or after 1 December 2026 cannot use OAuth 1.0a keys, so this agent signs in with OAuth 2.0: you tap Authorize once from Telegram (`/connect`) and it refreshes its token by itself. Older apps can still put OAuth 1.0a keys in `.env` instead.

#### 2. Telegram bot
In Telegram, message **@BotFather**, send `/newbot`, pick a name and a username ending in `bot`. Keep the token it gives you.

#### 3. Gemini key
Get a key at **aistudio.google.com/apikey**. Turn on billing if you want web research for product and price topics.

#### 4. Server (one command)
1. Rent a small Ubuntu 24.04 server with 2 GB of RAM (for example Hetzner Cloud). Sign in to it from your computer's terminal: `ssh root@<server ip>`.
2. Run:
   ```bash
   curl -fsSL https://raw.githubusercontent.com/ankurupadhyay2004-dot/x-agent/main/scripts/install.sh | bash
   ```
   Answer `y` to the X API question. It installs everything, asks you to paste your keys, and starts the agent as a service.
3. Open the link it prints (`t.me/<your bot>?start=…`) on your phone and tap **Start**. The bot now answers only you.
4. Send `/connect` to the bot, tap **Authorize on X**, approve, copy the `/code …` line the page shows and send it to the bot.
5. Send `/watch @account1 @account2` with the accounts you want fast replies on.

Run the same command again later to update the agent; your keys and data stay.

To try only the post maker first (no X or Telegram needed): add `GEMINI_API_KEY` to `.env`, run `npm install`, then `npm run preview -- "ranking study methods by how much they stick"`. It writes `data/preview.png`.

Web research for product and price topics uses Google Search through Gemini, which needs a paid Gemini key (billing on; the first 5,000 searches a month are free).

## Telegram commands

| Command | What it does |
| --- | --- |
| `/connect` | Link your X account (once) |
| `/new ranking programming languages by job value` | Make a post on that topic now |
| `/new` | Make a post from the topic bank |
| `/idea ranking chai styles by how much they wake you up` | Add your idea; it is drafted next |
| `/topics` | Scores per topic family and ideas left in the bank |
| `/today` | Today's posts and their status |
| `/watch @a @b` / `/unwatch @a` / `/list` | Accounts for fast replies |
| `/ideas` | Trending post ideas, each with a button to draft it |
| `/scout` | Check today's trends now and queue the best tier-list ideas |
| Screenshot captioned `trends` | Reads X's Trending tab from your screenshot and queues ideas from it |
| `/report` | Weekly report now |
| `/spend` | Today's X spend |
| `/pause` / `/resume` | Stop or restart posting and alerts |

## Post formats

The bot rotates four formats and learns which one you rate best:

- **Tier list**: S tier to worst, 4 or 5 rows.
- **Bell curve**: the "ranked by IQ" meme. Left tail = what beginners fall for, middle = solid mainstream advice, right tail = what experts do.
- **2x2 graph**: things plotted on two axes (for example effort vs payoff) with four named boxes.
- **Iceberg**: five levels, from what everyone knows down to what almost nobody knows.

Each morning it keeps 2 tier lists and tests the other formats; once each has a couple of ratings it leans toward the ones you rate Great. Your own idea can pick its format in words ("... ranked S tier", "... iceberg", "... on a 2x2 graph", "... ranked by IQ"), and `/new curve <topic>`, `/new graph <topic>` or `/new iceberg <topic>` make one on demand. If a new format comes out broken, the bot falls back to a tier list. Settings: `formats` in `config.json`.

## Trend scout

Every morning at 6:30 (before the 7:00 drafts) the bot reads Google Trends' public "Trending now" feeds for India and the US, drops anything on the no-go list (politics, tragedies, people's private lives and so on), and turns the best trends into 2 tier-list ideas. They go into the queue right after your own `/idea` topics, and you get a short silent report of what's hot and what it left out.

X's own trends need the paid X API, and scraping X is against its rules, so the scout doesn't read X directly. To use what's trending on X itself, take a screenshot of X's Explore or Trending tab and send it to the bot with the caption `trends`.

Settings: `scout` in `config.json` (`at`, `geos`, `ideas_per_day`, `silent`).

## Settings (`config.json`)

- `handle`: shown in the corner of every image.
- `post_times`: when approved posts go out (in `timezone`).
- `drafts_at`: when the day's drafts are made.
- `topics.families`: a guide for the idea bank, not a limit. `topics.criteria`: ways to rank things. `topics.no_go`: subjects it never posts. `topics.explore_share`: share of posts that test new families (0.3).
- `mode`: `manual` or `api` (or set `AGENT_MODE` in `.env`). Put your own setting changes in `config.local.json`; they are kept when you update.
- `watch.keywords`: optional words such as `["ranking", "best"]`; only watched posts containing one of them are delivered and billed.
- `mentions.auto_reply`: `false` until X approves your AI reply bot.
- `reply_voice`: how your replies should sound.
- `watch.accounts`: starting watch list (you can also use `/watch`).
- `budget.daily_usd_cap`: daily spending cap for the X API.

## Always check before approving

Product posts come with sources and a "Check:" line. Prices and stock change, and AI can get things wrong, so glance at them before you approve.

## Development

- `npm test` runs an end-to-end test against fake X, Telegram and Gemini servers.
- Code: `src/agent.js` (all the jobs), `src/topics.js` (topic bank and learning), `src/x.js` (X API and OAuth 2.0), `src/telegram.js`, `src/ai.js` (prompts), `src/render.js` + `templates/tierlist.html` (the image), `callback.html` (the page X sends you to after Authorize), `scripts/install.sh` (server install).

MIT licensed.
