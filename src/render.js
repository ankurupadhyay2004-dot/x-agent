import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT } from './util.js';
import { imageTitle } from './formats.js';

// Turns a post (tier list, bell curve, 2x2 graph or iceberg) into a PNG using an HTML template and a headless browser.
const COLORS = ['#2E9E6B', '#3B82D6', '#8B5CC7', '#E09B2D', '#D2513F', '#6B7280'];
const TEMPLATE = pathToFileURL(path.join(ROOT, 'templates', 'tierlist.html')).href;
const CURVE = pathToFileURL(path.join(ROOT, 'templates', 'curve.html')).href;
const MATRIX = pathToFileURL(path.join(ROOT, 'templates', 'matrix.html')).href;
const ICEBERG = pathToFileURL(path.join(ROOT, 'templates', 'iceberg.html')).href;

export function toCardData(draft, cfg) {
  const base = { title: imageTitle(draft.title, draft.hook), subtitle: draft.subtitle || '', stamp: 'Save this', footer: 'Follow for one of these every day', handle: cfg.handle || '' };
  if (draft.format === 'matrix') return { ...base, kind: 'matrix', ...(draft.matrix || {}) };
  if (draft.format === 'iceberg') return { ...base, kind: 'iceberg', levels: draft.levels || [] };
  if (draft.format === 'curve') return {
    kind: 'curve',
    title: imageTitle(draft.title, draft.hook),
    subtitle: draft.subtitle || '',
    stamp: 'Save this',
    zones: (draft.zones || []).slice(0, 3).map(z => ({ verdict: z.verdict || '', items: (z.items || []).slice(0, 12) })),
    footer: 'Follow for one of these every day',
    handle: cfg.handle || '',
    seed: draft.id || draft.hook
  };
  return {
    title: imageTitle(draft.title, draft.hook),
    subtitle: draft.subtitle || '',
    stamp: 'Save this',
    tiers: (draft.tiers || []).slice(0, 6).map((t, i) => ({ name: t.name, note: t.note || '', color: COLORS[i % COLORS.length], items: (t.items || []).slice(0, 6) })),
    footer: 'Follow for one of these every day',
    handle: cfg.handle || ''
  };
}

export async function renderTierList(data, { executablePath = process.env.CHROME_PATH } = {}) {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ executablePath: executablePath || undefined, args: ['--no-sandbox'] });
  try {
    const T = { curve: [CURVE, '#card .zone', 1000], matrix: [MATRIX, '#plot[data-ready]', 1400], iceberg: [ICEBERG, '#card[data-ready]', 1100] }[data.kind] || [TEMPLATE, '#card .tier', 1100];
    const page = await browser.newPage({ viewport: { width: data.kind && data.kind !== 'matrix' ? 1600 : 1200, height: T[2] }, deviceScaleFactor: 1 });
    await page.addInitScript(`window.DATA = ${JSON.stringify(data)};`);
    await page.goto(T[0]);
    await page.waitForSelector(T[1], { state: 'attached' });
    return await page.locator('#card').screenshot({ type: 'png' });
  } finally {
    await browser.close();
  }
}
