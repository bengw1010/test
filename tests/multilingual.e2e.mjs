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
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'lingualens-multilingual-'));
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
  log('Starting local fixture server');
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

  const capturePage = async (name) => {
    const filePath = path.join(screenshotsDir, name);
    const result = await application.evaluate(
      (_, target) => globalThis.__lingualens.capturePage(target),
      filePath,
    );
    assert.equal(result?.ok, true, `Page capture failed for ${name}: ${JSON.stringify(result)}`);
    return filePath;
  };

  const setTarget = async (code) => {
    await ui.selectOption('#targetLang', code);
    await poll(getSettings, (settings) => settings?.targetLang === code, `target ${code}`);
  };

  const navigate = async (url, pageNeedle) => {
    await ui.click('#address');
    await ui.fill('#address', url);
    await ui.press('#address', 'Enter');
    await poll(
      getNavigation,
      (navigation) => String(navigation?.url || '').includes(pageNeedle),
      `navigation to ${pageNeedle}`,
      20_000,
    );
    await poll(
      getState,
      (state) => state?.page?.injected === true,
      'content injection',
      20_000,
    );
  };

  const waitForTranslatedImage = (label, expectedOcrLanguage, timeoutMs = 90_000) => {
    return poll(
      getStatus,
      (current) =>
        current?.active === true &&
        current?.working === false &&
        current?.ocrLanguage === expectedOcrLanguage &&
        current?.counts?.imagesProcessed >= 1 &&
        current?.counts?.images >= 1 &&
        current?.counts?.failures === 0,
      label,
      timeoutMs,
      500,
    );
  };

  const inspectOverlay = async () => {
    const raw = await pageInfo(`JSON.stringify(Array.from(document.querySelector('#__lingualens_overlay_root__')?.shadowRoot?.querySelectorAll('.ll-box') || []).map((box) => {
      const text = box.querySelector('.ll-text');
      const boxRect = box.getBoundingClientRect();
      const textRect = text?.getBoundingClientRect();
      const style = text ? getComputedStyle(text) : null;
      return {
        text: text?.textContent || '',
        box: { x: boxRect.x, y: boxRect.y, width: boxRect.width, height: boxRect.height },
        textRect: textRect ? { x: textRect.x, y: textRect.y, width: textRect.width, height: textRect.height } : null,
        fontSize: style?.fontSize || '',
        lineHeight: style?.lineHeight || '',
        transform: style?.transform || '',
        scrollWidth: text?.scrollWidth || 0,
        scrollHeight: text?.scrollHeight || 0,
        clientWidth: text?.clientWidth || 0,
        clientHeight: text?.clientHeight || 0,
      };
    }))`);
    return JSON.parse(raw || '[]');
  };

  const assertFittedOverlay = (label, box, expectedPrefix) => {
    assert.ok(box && box.textRect, `${label}: missing overlay text geometry`);
    assert.ok(box.text.startsWith(expectedPrefix), `${label}: unexpected overlay text ${box.text}`);
    assert.equal(box.transform, 'none', `${label}: text should fit by font size, not a CSS scale`);
    assert.ok(
      parseFloat(box.fontSize) > 0 && parseFloat(box.fontSize) <= 26.5,
      `${label}: image overlay type should stay compact (${box.fontSize})`,
    );
    assert.ok(box.textRect.x >= box.box.x - 2, `${label}: text starts left of its box`);
    assert.ok(box.textRect.y >= box.box.y - 2, `${label}: text starts above its box`);
    assert.ok(
      box.textRect.x + box.textRect.width <= box.box.x + box.box.width + 2,
      `${label}: text overflows right of its box`,
    );
    assert.ok(
      box.textRect.y + box.textRect.height <= box.box.y + box.box.height + 2,
      `${label}: text overflows below its box`,
    );
  };

  await setTarget('zh-CN');
  await navigate(`${origin}/ja-auto.html`, 'ja-auto.html');
  await pageInfo(
    'document.querySelector("#image-gallery img")?.scrollIntoView({ block: "center" }); "scrolled"',
  );
  await waitForTranslatedImage('Japanese image OCR', 'jpn');
  const jaBoxes = await poll(inspectOverlay, (boxes) => boxes.length > 0, 'Japanese overlay boxes');
  assertFittedOverlay('Japanese-to-Chinese', jaBoxes.find((box) => box.text.startsWith('[zh-CN]')), '[zh-CN]');
  await capturePage('multilingual-ja.png');
  log('Japanese automatic OCR and fitted overlay verified');

  await setTarget('en');
  await navigate(`${origin}/zh-auto.html`, 'zh-auto.html');
  await pageInfo(
    'document.querySelector("#image-gallery img")?.scrollIntoView({ block: "center" }); "scrolled"',
  );
  await waitForTranslatedImage('Simplified Chinese image OCR', 'chi_sim');
  const zhBoxes = await poll(inspectOverlay, (boxes) => boxes.length > 0, 'Simplified Chinese overlay boxes');
  assertFittedOverlay('Simplified-to-English', zhBoxes.find((box) => box.text.startsWith('[en]')), '[en]');
  await capturePage('multilingual-zh.png');
  log('Simplified Chinese automatic OCR and fitted overlay verified');

  await navigate(`${origin}/zh-tw.html`, 'zh-tw.html');
  await pageInfo(
    'document.querySelector("#image-gallery img")?.scrollIntoView({ block: "center" }); "scrolled"',
  );
  await waitForTranslatedImage('Traditional Chinese image OCR', 'chi_tra');
  const zhTwBoxes = await poll(inspectOverlay, (boxes) => boxes.length > 0, 'Traditional Chinese overlay boxes');
  assertFittedOverlay('Traditional-to-English', zhTwBoxes.find((box) => box.text.startsWith('[en]')), '[en]');
  await capturePage('multilingual-zh-tw.png');
  log('Traditional Chinese automatic OCR and fitted overlay verified');

  assert.deepEqual(uiErrors, [], `Unexpected renderer console errors: ${JSON.stringify(uiErrors)}`);
  log('All multilingual checks passed');
} catch (error) {
  console.error('MULTILINGUAL E2E FAILED', error);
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
