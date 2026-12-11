// ياخد 3 سكرين شوت للوحة من جلسة محلية شغالة. بيستخدم Chrome المثبت على الجهاز.
import { chromium } from 'playwright';

const BASE = process.env.BASE || 'http://127.0.0.1:8787';
const TOKEN = process.env.ADMIN_TOKEN;
const OUT = process.env.OUT_DIR || '/downloads/llm-gateway/docs';

const browser = await chromium.launch({ channel: 'chrome' });
const ctx = await browser.newContext({ viewport: { width: 1280, height: 860 }, deviceScaleFactor: 2 });
const page = await ctx.newPage();

await page.goto(`${BASE}/admin?token=${encodeURIComponent(TOKEN)}`, { waitUntil: 'networkidle' });
await page.waitForSelector('#app', { state: 'visible', timeout: 15000 });
await page.waitForTimeout(800);

async function shot(tab, file, height) {
  if (tab) {
    await page.click(`nav button[data-t="${tab}"]`);
    await page.waitForTimeout(500);
  }
  if (height) await page.setViewportSize({ width: 1280, height });
  await page.screenshot({ path: `${OUT}/${file}`, fullPage: false });
  console.log('saved', file);
}

await shot(null, 'panel-keys.png', 900);
await shot('chain', 'panel-chain.png', 780);
await shot('logs', 'panel-logs.png', 760);

await browser.close();
