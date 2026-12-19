import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright';

const here = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(here, '..');
const fixturesRoot = path.join(here, 'fixtures');
const screenshotsDir = path.join(here, 'screenshots');
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'lingualens-manga-'));
const startedAt = Date.now();
const mime = {
  '.html': 'text/html; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
};
let server;
let application;
let ui;
const uiErrors = [];
fs.mkdirSync(screenshotsDir, { recursive: true });

function log(message) {
  console.log(`[${((Date.now() - startedAt) / 1000).toFixed(1)}s] ${message}`);
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withTimeout(promise, timeoutMs, fallback) {
  return Promise.race([
    promise,
    new Promise((resolve) => setTimeout(() => resolve(fallback), timeoutMs)),
  ]);
}

async function poll(read, predicate, label, timeoutMs = 30_000, intervalMs = 250) {
  const started = Date.now();
  let last;
  let lastError = null;
  while (Date.now() - started < timeoutMs) {
    try {
      last = await read();
      if (predicate(last)) return last;
    } catch (error) {
      lastError = error;
      last = `error: ${error.message}`;
    }
    await delay(intervalMs);
  }
  const detail = lastError ? ` Last error: ${lastError.message}` : ` Last value: ${JSON.stringify(last)}`;
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}.${detail}`);
}

async function startFixtureServer() {
  server = http.createServer((request, response) => {
    try {
      const url = new URL(request.url, 'http://127.0.0.1');
      const resolved = path.resolve(fixturesRoot, decodeURIComponent(url.pathname).replace(/^\/+/, ''));
      if (
        !resolved.startsWith(fixturesRoot + path.sep) ||
        !fs.existsSync(resolved) ||
        !fs.statSync(resolved).isFile()
      ) {
        response.writeHead(404);
        response.end('Not found');
        return;
      }
      response.writeHead(200, {
        'Content-Type': mime[path.extname(resolved).toLowerCase()] || 'application/octet-stream',
        'Cache-Control': 'no-store',
      });
      fs.createReadStream(resolved).pipe(response);
    } catch {
      response.writeHead(500);
      response.end('Server error');
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${server.address().port}`;
}

try {
  log('Starting manga fixture server');
  const origin = await startFixtureServer();
  application = await electron.launch({
    args: [desktopRoot],
    cwd: desktopRoot,
    env: {
      ...process.env,
      LINGUALENS_USER_DATA: userData,
      LINGUALENS_MOCK_TRANSLATE: '1',
      ELECTRON_DISABLE_SECURITY_WARNINGS: 'true',
    },
    timeout: 30_000,
  });
  application.process().stderr?.on('data', (chunk) => process.stderr.write(`[electron] ${chunk}`));
  ui = await application.firstWindow({ timeout: 20_000 });
  ui.on('console', (message) => {
    if (message.type() === 'error') uiErrors.push(message.text());
  });
  ui.on('pageerror', (error) => uiErrors.push(`pageerror: ${error.message}`));
  await ui.waitForLoadState('domcontentloaded');
  await ui.waitForFunction(() => document.querySelectorAll('#targetLang option').length > 20, null, {
    timeout: 20_000,
  });

  const getState = () => application.evaluate(() => globalThis.__lingualens.getState());
  const getStatus = () => application.evaluate(() => globalThis.__lingualens.getPageStatus());
  const getSettings = () => application.evaluate(() => globalThis.__lingualens.getSettings());
  const getNavigation = () => application.evaluate(() => globalThis.__lingualens.getNavigation());
  const pageInfo = (expression) =>
    application.evaluate((_, source) => globalThis.__lingualens.pageInfo(source), expression);

  await ui.selectOption('#targetLang', 'en');
  await poll(getSettings, (settings) => settings?.targetLang === 'en', 'target en');

  log('Opening the Japanese manga bubble page');
  await ui.click('#address');
  await ui.fill('#address', `${origin}/manga-bubbles.html`);
  await ui.press('#address', 'Enter');
  await poll(
    getNavigation,
    (navigation) => String(navigation?.url || '').includes('manga-bubbles.html'),
    'manga page navigation',
    20_000,
  );
  await poll(getState, (state) => state?.page?.injected === true, 'content injection', 20_000);

  const status = await poll(
    getStatus,
    (current) =>
      current?.active === true &&
      current?.working === false &&
      current?.ocrLanguage === 'jpn' &&
      current?.counts?.images >= 2 &&
      current?.counts?.imagesProcessed >= 2 &&
      current?.counts?.failures === 0,
    'Japanese manga images to translate',
    90_000,
    500,
  );
  assert.equal(status.ocrLanguage, 'jpn', `Expected Japanese OCR, got ${status.ocrLanguage}`);

  const raw = await pageInfo(`JSON.stringify(Array.from(document.querySelector('#__lingualens_overlay_root__')?.shadowRoot?.querySelectorAll('.ll-box') || []).map((box) => (box.textContent || '').trim()))`);
  const texts = JSON.parse(raw || '[]');
  assert.ok(texts.length >= 2, `Expected translated boxes for both bubbles, got: ${JSON.stringify(texts)}`);
  // Tesseract returns no lines for these small vertical-text crops, so the
  // overlays only exist when the PP-OCRv6_manga engine handled them.
  assert.ok(
    texts.some((text) => text.startsWith('[en]') && /ラーメン|道場/.test(text)),
    `Expected the ramen bubble to be OCR'd and mock-translated: ${JSON.stringify(texts)}`,
  );
  assert.ok(
    texts.some((text) => text.startsWith('[en]') && /来週|土曜/.test(text)),
    `Expected the Saturday bubble to be OCR'd and mock-translated: ${JSON.stringify(texts)}`,
  );
  log(`Japanese manga overlays translated: ${JSON.stringify(texts)}`);

  const screenshotPath = path.join(screenshotsDir, 'manga-desktop-mock.png');
  const capture = await application.evaluate(
    (_, target) => globalThis.__lingualens.capturePage(target),
    screenshotPath,
  );
  assert.equal(capture?.ok, true, `Page capture failed: ${JSON.stringify(capture)}`);
  assert.deepEqual(uiErrors, [], `Unexpected renderer console errors: ${JSON.stringify(uiErrors)}`);
  log('All desktop manga checks passed');
} catch (error) {
  console.error('MANGA E2E FAILED', error);
  process.exitCode = 1;
} finally {
  if (application) {
    const closed = await withTimeout(
      application.close().then(() => true, () => false),
      5_000,
      false,
    );
    if (!closed) application.process().kill();
  }
  if (server) {
    await new Promise((resolve) => server.close(resolve));
  }
  try {
    fs.rmSync(userData, { recursive: true, force: true });
  } catch {
    // Leave the temporary profile if a process still holds it.
  }
}
