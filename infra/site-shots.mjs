// Снимки лендинга (полная страница) для сверки прода с preview. Запуск: infra/site-shots.sh
import { chromium } from 'playwright';
const targets = [['prod', 'https://usechainmind.xyz/'], ['preview', 'https://preview.usechainmind.xyz/']];
const sizes = [[1440, 900, false], [390, 844, true]];
const browser = await chromium.launch({ args: ['--no-sandbox'] });
const out = {};
for (const [w, h, mobile] of sizes) {
  for (const [name, url] of targets) {
    const ctx = await browser.newContext({ viewport: { width: w, height: h }, deviceScaleFactor: 1, isMobile: mobile, hasTouch: mobile });
    const page = await ctx.newPage();
    const bad = [];
    page.on('response', r => { if (r.status() >= 400) bad.push(r.status() + ' ' + r.url()); });
    page.on('pageerror', e => bad.push('pageerror ' + e.message));
    await page.goto(url, { waitUntil: 'networkidle' });
    await page.waitForTimeout(1500);
    const H = await page.evaluate(() => document.documentElement.scrollHeight);
    for (let y = 0; y < H; y += 500) { await page.evaluate(y => window.scrollTo(0, y), y); await page.waitForTimeout(150); }
    await page.waitForTimeout(1500);
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.waitForTimeout(1500);
    const info = await page.evaluate(() => ({
      h: document.documentElement.scrollHeight, sw: document.documentElement.scrollWidth,
      imgs: document.images.length, broken: [...document.images].filter(i => !i.complete || i.naturalWidth === 0).map(i => i.src),
      secs: [...document.querySelectorAll('section[id]')].map(s => s.id).join(','),
      docs: [...document.querySelectorAll('a')].filter(a => /Docs|docs/.test(a.textContent)).map(a => a.href).filter((v, i, s) => s.indexOf(v) === i),
      x: [...document.querySelectorAll('a[href*="x.com"]')].length,
      launch: [...document.querySelectorAll('a')].filter(a => /Launch app/.test(a.textContent)).map(a => a.href).filter((v, i, s) => s.indexOf(v) === i),
    }));
    info.bad = bad;
    await page.screenshot({ path: `/out/${name}-${w}-top.png` });
    await page.screenshot({ path: `/out/${name}-${w}-full.png`, fullPage: true });
    out[`${name}-${w}`] = info;
    await ctx.close();
  }
}
await browser.close();
console.log(JSON.stringify(out, null, 1));
