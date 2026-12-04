// Runs the browser-based test pages in headless Chromium and fails (exit 1) if any check fails.
//   npm i --no-save playwright && npx playwright install chromium   (once)
//   node scripts/browser-tests.mjs
// Pages load three.js from jsDelivr, so this needs network access.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json', '.md': 'text/plain' };

const server = createServer(async (req, res) => {
  try {
    const path = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/^([/\\])+/, '');
    if (path.includes('..')) { res.writeHead(403).end(); return; }
    let body = await readFile(join(root, path));
    // THREE_VERSION=0.187.0 re-points the pages' import map at another three.js release (to check newer versions).
    if (process.env.THREE_VERSION && path.endsWith('.html')) body = Buffer.from(body.toString('utf8').replaceAll('three@0.186.0', `three@${process.env.THREE_VERSION}`));
    res.writeHead(200, { 'content-type': MIME[extname(path)] || 'application/octet-stream' }).end(body);
  } catch (_) { res.writeHead(404).end('not found'); }
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

const { chromium } = await import('playwright');
// PW_CHANNEL=chrome (or msedge) uses an already-installed browser instead of Playwright's own download.
const browser = await chromium.launch({ channel: process.env.PW_CHANNEL || undefined });
let failed = 0;

async function run(name, page_, waitFn, report) {
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.goto(`${base}/examples/${page_}`);
  try { await page.waitForFunction(waitFn, null, { timeout: 60000 }); }
  catch (e) { console.error(`FAIL ${name}: timed out waiting for results`, errors); failed++; await page.close(); return; }
  const out = await page.evaluate(report);
  const rev = await page.evaluate(async () => (await import('three')).REVISION);
  const bad = out.bad || [];
  console.log(`${bad.length ? 'FAIL' : 'ok  '} ${name}: ${out.summary} (three r${rev})`);
  for (const b of bad) console.error('   -', b);
  if (bad.length || errors.length) { failed++; for (const e of errors) console.error('   page error:', e); }
  await page.close();
}

await run('unit-tests.html', 'unit-tests.html', () => Array.isArray(window.__tests), () => {
  const t = window.__tests;
  return { summary: `${t.filter((x) => x.ok).length}/${t.length} passed`, bad: t.filter((x) => !x.ok).map((x) => `${x.n}: ${x.d || ''}`) };
});

await run('matrix-skip-test.html', 'matrix-skip-test.html', () => window.__result !== undefined, () => {
  const r = window.__result;
  return { summary: `${r.total} comparisons, ${Array.isArray(r.bad) ? r.bad.length : r.bad} mismatches`, bad: Array.isArray(r.bad) ? r.bad.map(String) : (r.bad ? [`${r.bad} mismatches`] : []) };
});

// BENCH=1 also runs the CPU-only matrix-skip benchmark and prints its table (informational, never fails the run).
if (process.env.BENCH) {
  const page = await browser.newPage();
  await page.goto(`${base}/examples/bench-matrix-skip.html`, { waitUntil: 'commit' });   // the module blocks 'load' while it measures
  await page.waitForFunction(() => window.__bench !== undefined, null, { timeout: 180000 });
  console.log('\n' + await page.evaluate(() => document.getElementById('out').textContent));
  await page.close();
}

await browser.close();
server.close();
process.exit(failed ? 1 : 0);
