import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT } from './util.js';

// Turns a tier list into a PNG using the HTML template and a headless browser.
const COLORS = ['#2E9E6B', '#3B82D6', '#8B5CC7', '#E09B2D', '#D2513F', '#6B7280'];
const TEMPLATE = pathToFileURL(path.join(ROOT, 'templates', 'tierlist.html')).href;

export function toCardData(draft, cfg) {
  return {
    title: draft.hook,
    subtitle: draft.subtitle || '',
    stamp: 'Save this',
    tiers: (draft.tiers || []).slice(0, 6).map((t, i) => ({ name: t.name, note: t.note || '', color: COLORS[i % COLORS.length], items: (t.items || []).slice(0, 8) })),
    footer: 'Follow for one of these every day',
    handle: cfg.handle || ''
  };
}

export async function renderTierList(data, { executablePath = process.env.CHROME_PATH } = {}) {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ executablePath: executablePath || undefined, args: ['--no-sandbox'] });
  try {
    const page = await browser.newPage({ viewport: { width: 1600, height: 900 }, deviceScaleFactor: 1 });
    await page.addInitScript(`window.DATA = ${JSON.stringify(data)};`);
    await page.goto(TEMPLATE);
    await page.waitForSelector('#card .tier');
    return await page.locator('#card').screenshot({ type: 'png' });
  } finally {
    await browser.close();
  }
}
