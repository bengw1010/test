import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const packagedExe = path.join(appRoot, 'dist', 'LingoLens-win32-x64', 'LingoLens.exe');
const screenshotsDir = path.join(here, 'screenshots');
const fixturesRoot = path.join(here, 'fixtures');

if (!existsSync(packagedExe)) {
  throw new Error(`Packaged executable not found: ${packagedExe}. Run "node scripts/package.mjs" first.`);
}
mkdirSync(screenshotsDir, { recursive: true });

const port = await new Promise((resolve, reject) => {
  const server = net.createServer();
  server.once('error', reject);
  server.listen(0, '127.0.0.1', () => {
    const { port: freePort } = server.address();
    server.close(() => resolve(freePort));
  });
});

const userData = mkdtempSync(path.join(os.tmpdir(), 'lingualens-packaged-'));
const appEnv = {
  ...process.env,
  LINGUALENS_MOCK_TRANSLATE: '1',
  LINGUALENS_USER_DATA: userData,
};
delete appEnv.ELECTRON_RUN_AS_NODE;

let stderr = '';
let browser = null;
let uiPage = null;
let pageView = null;
let fixtureServer = null;
let startedAt = Date.now();
const child = spawn(packagedExe, [`--remote-debugging-port=${port}`, '--remote-allow-origins=*'], {
  env: appEnv,
  stdio: ['ignore', 'pipe', 'pipe'],
  windowsHide: false,
});
child.stdout.on('data', (chunk) => { process.stdout.write(chunk); });
child.stderr.on('data', (chunk) => {
  stderr += chunk.toString();
  if (process.env.LINGUALENS_VERBOSE) process.stderr.write(chunk);
});

function log(message) {
  console.log(`[${((Date.now() - startedAt) / 1000).toFixed(1)}s] ${message}`);
}

async function startFixtureServer() {
  fixtureServer = http.createServer((request, response) => {
    try {
      const requestPath = new URL(request.url, 'http://127.0.0.1').pathname;
      const filePath = path.resolve(fixturesRoot, decodeURIComponent(requestPath).replace(/^\/+/, ''));
      if (!filePath.startsWith(fixturesRoot + path.sep) || !existsSync(filePath)) {
        response.writeHead(404);
        response.end('Not found');
        return;
      }
      const extension = path.extname(filePath).toLowerCase();
      response.writeHead(200, {
        'Content-Type': extension === '.html'
          ? 'text/html; charset=utf-8'
          : extension === '.png' ? 'image/png' : 'application/octet-stream',
        'Cache-Control': 'no-store',
      });
      response.end(readFileSync(filePath));
    } catch {
      response.writeHead(500);
      response.end('Server error');
    }
  });
  await new Promise((resolve) => fixtureServer.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${fixtureServer.address().port}`;
}

async function waitForDevTools(timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Packaged app exited before starting (code ${child.exitCode}).`);
    }
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`);
      if (response.ok) return;
    } catch {
      // The app is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error('Timed out waiting for the packaged app remote-debugging port.');
}

async function findPages(context, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const pages = context.pages();
    const ui = pages.find((page) => page.url().startsWith('file:'));
    const view = pages.find((page) => page.url().startsWith('lingualens://app/'));
    if (ui && view) return { ui, view };
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
  throw new Error(`Could not find both app windows. Pages: ${JSON.stringify(context.pages().map((page) => page.url()))}`);
}

async function captureFailureScreenshots() {
  try {
    if (uiPage) await uiPage.screenshot({ path: path.join(screenshotsDir, 'packaged-failure-ui.png'), timeout: 5000 });
  } catch { /* best effort */ }
  try {
    if (pageView) await pageView.screenshot({ path: path.join(screenshotsDir, 'packaged-failure-page.png'), timeout: 5000 });
  } catch { /* best effort */ }
}

try {
  startedAt = Date.now();
  await waitForDevTools(25000);
  log('Packaged app launched with remote debugging');

  browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  const context = browser.contexts()[0];
  if (!context) throw new Error('No browser context exposed by the packaged app.');
  ({ ui: uiPage, view: pageView } = await findPages(context, 20000));
  uiPage.setDefaultTimeout(15000);
  pageView.setDefaultTimeout(15000);
  log('App toolbar and page view discovered');

  await uiPage.waitForFunction(() => document.querySelectorAll('#targetLang option').length > 30, null, { timeout: 15000 });
  await pageView.waitForLoadState('domcontentloaded');
  log(`Start page loaded: ${await pageView.title()}`);

  await uiPage.selectOption('#targetLang', 'es');
  await uiPage.waitForFunction(() => document.querySelector('#targetLang')?.value === 'es', null, { timeout: 10000 });
  await uiPage.waitForTimeout(700);
  if ((await uiPage.inputValue('#targetLang')) !== 'es') {
    throw new Error('Target language did not stay selected in the toolbar.');
  }
  log('Target language set to Spanish through the packaged toolbar');

  const demoLink = pageView.locator('a.button', { hasText: 'Open the live demo' });
  await demoLink.click();
  await pageView.waitForURL((url) => url.protocol === 'lingualens:' && url.pathname.endsWith('/demo.html'), { timeout: 20000 });
  await pageView.waitForFunction(() => document.querySelector('h1')?.textContent?.includes('[es]'), null, { timeout: 30000 });
  log('Bundled demo loaded and live Spanish text rendered');
  await uiPage.waitForFunction(
    () => /Translated \d+ text passages/.test(document.querySelector('#statusText')?.textContent || ''),
    null,
    { timeout: 30000 },
  );

  await pageView.evaluate(() => document.getElementById('image-gallery')?.scrollIntoView({ block: 'start' }));
  await pageView.waitForTimeout(400);
  for (let index = 0; index < 3; index++) {
    await pageView.evaluate((imageIndex) => {
      document.querySelectorAll('#image-gallery img')[imageIndex]?.scrollIntoView({ block: 'center' });
    }, index);
    await pageView.waitForTimeout(450);
  }

  await pageView.waitForFunction(() => {
    const host = document.getElementById('__lingualens_overlay_root__');
    return Boolean(host?.shadowRoot) && host.shadowRoot.querySelectorAll('.ll-box').length >= 3;
  }, null, { timeout: 60000 });

  const overlay = await pageView.evaluate(() => {
    const host = document.getElementById('__lingualens_overlay_root__');
    const boxes = [...host.shadowRoot.querySelectorAll('.ll-box')];
    return { count: boxes.length, texts: boxes.map((box) => box.querySelector('.ll-text')?.textContent || '') };
  });
  const upperTexts = overlay.texts.map((text) => text.toUpperCase());
  for (const expected of ['FRESH COFFEE', 'EVERY MORNING', 'LIBRARY', 'OPEN LATE', 'FARMERS MARKET']) {
    if (!upperTexts.some((text) => text.includes(expected))) {
      throw new Error(`Missing translated image line "${expected}" in packaged app. Got: ${JSON.stringify(overlay.texts)}`);
    }
  }
  for (const parts of [
    ['FRESH COFFEE', 'EVERY MORNING'],
    ['LIBRARY', 'OPEN LATE'],
    ['FARMERS MARKET', 'SATURDAY'],
  ]) {
    if (!upperTexts.some((text) => parts.every((part) => text.includes(part)))) {
      throw new Error(`Expected ${parts.join(' + ')} in one image box in packaged app. Got: ${JSON.stringify(overlay.texts)}`);
    }
  }
  log(`Spanish image overlays verified (${overlay.count} grouped boxes)`);

  await pageView.screenshot({ path: path.join(screenshotsDir, 'packaged-demo-es.png') });
  await uiPage.screenshot({ path: path.join(screenshotsDir, 'packaged-ui-es.png') });

  const liveCountBefore = await pageView.locator('#liveFeed h3').count();
  await pageView.locator('#liveUpdateBtn').click();
  await pageView.waitForFunction(
    (previous) => document.querySelectorAll('#liveFeed h3').length > previous,
    liveCountBefore,
    { timeout: 12000 },
  );
  await pageView.waitForFunction(
    () => [...document.querySelectorAll('#liveFeed h3')].some((heading) => heading.textContent?.includes('[es]')),
    null,
    { timeout: 20000 },
  );
  log('Live DOM update translated automatically in packaged app');

  await uiPage.locator('#restoreBtn').click();
  await pageView.waitForFunction(() => !document.querySelector('h1')?.textContent?.includes('[es]'), null, { timeout: 20000 });
  await pageView.waitForFunction(() => !document.getElementById('__lingualens_overlay_root__'), null, { timeout: 15000 });
  await uiPage.waitForFunction(() => Boolean(document.querySelector('#restoreBtn')?.disabled), null, { timeout: 15000 });
  log('Restore returned original text and removed overlays');

  log('Checking packaged PP-OCRv6_manga engine');
  const fixtureOrigin = await startFixtureServer();
  await uiPage.fill('#address', `${fixtureOrigin}/manga-bubbles.html`);
  await uiPage.press('#address', 'Enter');
  await pageView.waitForURL((url) => url.href.startsWith(fixtureOrigin), { timeout: 20000 });
  await pageView.waitForFunction(() => {
    const host = document.getElementById('__lingualens_overlay_root__');
    return Boolean(host?.shadowRoot) && host.shadowRoot.querySelectorAll('.ll-box').length >= 2;
  }, null, { timeout: 90000 });
  const mangaBoxes = await pageView.evaluate(() => (
    [...document.getElementById('__lingualens_overlay_root__').shadowRoot.querySelectorAll('.ll-box')]
      .map((box) => (box.textContent || '').trim())
  ));
  if (!mangaBoxes.some((text) => text.startsWith('[es]') && /ラーメン|道場/.test(text))) {
    throw new Error(`Packaged app missing the ramen manga overlay. Got: ${JSON.stringify(mangaBoxes)}`);
  }
  if (!mangaBoxes.some((text) => text.startsWith('[es]') && /来週|土曜/.test(text))) {
    throw new Error(`Packaged app missing the Saturday manga overlay. Got: ${JSON.stringify(mangaBoxes)}`);
  }
  log(`Packaged manga OCR overlays verified (${mangaBoxes.length} boxes)`);
  await pageView.screenshot({ path: path.join(screenshotsDir, 'packaged-manga-es.png') });

  log('All packaged-app checks passed');
} catch (error) {
  console.error('PACKAGED E2E FAILED', error);
  if (stderr) console.error('APP STDERR', stderr.slice(-6000));
  await captureFailureScreenshots();
  process.exitCode = 1;
} finally {
  try { await browser?.close(); } catch { /* app may already be closing */ }
  try { execFileSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' }); } catch { /* already gone */ }
  await new Promise((resolve) => setTimeout(resolve, 400));
  if (fixtureServer) await new Promise((resolve) => fixtureServer.close(resolve));
  try { rmSync(userData, { recursive: true, force: true }); } catch { /* Windows may still hold a file briefly */ }
  if (process.env.LINGUALENS_VERBOSE && stderr) console.error('APP STDERR', stderr.slice(-6000));
}
