import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright';
import { createDemoServer, listen } from './helpers/static-server.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(here, '..');
const outDir = path.join(here, 'screenshots');
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'lingualens-canvas-e2e-'));
const startedAt = Date.now();

fs.mkdirSync(outDir, { recursive: true });

function log(message) {
  console.log(`[${((Date.now() - startedAt) / 1000).toFixed(1)}s] ${message}`);
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
    }
    await delay(intervalMs);
  }
  const detail = lastError ? ` Last error: ${lastError.message}` : ` Last value: ${JSON.stringify(last)}`;
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}.${detail}`);
}

function overlapArea(a, b) {
  const left = Math.max(a.x, b.x);
  const top = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  return Math.max(0, right - left) * Math.max(0, bottom - top);
}

function area(rect) {
  return Math.max(0, rect.width) * Math.max(0, rect.height);
}

function centerInside(inner, outer, tolerance = 3) {
  const cx = inner.x + inner.width / 2;
  const cy = inner.y + inner.height / 2;
  return (
    cx >= outer.x - tolerance &&
    cy >= outer.y - tolerance &&
    cx <= outer.x + outer.width + tolerance &&
    cy <= outer.y + outer.height + tolerance
  );
}

let application;
const servers = [];

try {
  log('Starting canvas fixture servers');
  const fixtureDir = path.join(here, 'fixtures');
  const pageServer = createDemoServer(fixtureDir);
  const taintServer = createDemoServer(fixtureDir);
  servers.push(pageServer, taintServer);
  const pageAddress = await listen(pageServer);
  const taintAddress = await listen(taintServer);
  const taintUrl = `http://127.0.0.1:${taintAddress.port}/canvas-taint.png`;
  const pageUrl = `http://127.0.0.1:${pageAddress.port}/canvas.html?taint=${encodeURIComponent(taintUrl)}`;

  log('Launching LingoLens desktop with mock translation');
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

  const ui = await application.firstWindow({ timeout: 20_000 });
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

  await poll(getState, (state) => Boolean(state?.page?.url), 'start page load', 20_000);

  await application.evaluate(
    (_, patch) => globalThis.__lingualens.setSettings(patch),
    {
      autoTranslate: false,
      targetLang: 'es',
      translatePage: true,
      translateImages: true,
      ocrLang: 'eng',
      overlayStyle: 'blend',
    },
  );
  await poll(
    getSettings,
    (settings) =>
      settings?.targetLang === 'es' &&
      settings?.autoTranslate === false &&
      settings?.translateImages === true,
    'manual canvas test settings',
    10_000,
  );

  log('Opening the fixture page in manual mode');
  await ui.click('#address');
  await ui.fill('#address', pageUrl);
  await ui.press('#address', 'Enter');
  await poll(
    getNavigation,
    (navigation) => String(navigation?.url || '').includes('canvas.html'),
    'fixture navigation through the address bar',
    20_000,
  );
  await poll(
    getState,
    (state) => state?.page?.injected === true,
    'canvas content injection',
    20_000,
  );
  await poll(
    () =>
      pageInfo(
        'document.getElementById("manga-page")?.dataset.tainted === "true" && document.getElementById("manga-page")?.dataset.drawn === "true"',
      ),
    (value) => value === true,
    'tainted canvas fixture to draw',
    15_000,
    150,
  );
  const tainted = await pageInfo(
    '(() => { const c = document.getElementById("manga-page"); try { c.toDataURL(); return false; } catch { return true; } })()',
  );
  assert.equal(tainted, true, 'fixture canvas should be tainted by the cross-origin image');

  log('Starting translation after the canvas is tainted');
  await application.evaluate(() => globalThis.__lingualens.translate());

  const status = await poll(
    getStatus,
    (current) =>
      current?.active === true &&
      current.working === false &&
      current.targetLang === 'es' &&
      current.counts?.imagesProcessed >= 1,
    'desktop canvas OCR and translation',
    90_000,
    300,
  );
  assert.equal(status.counts.failures, 0, `Unexpected canvas failures: ${JSON.stringify(status.counts)}`);

  const overlay = JSON.parse(
    (await pageInfo(
      'JSON.stringify((() => { const toRect = (r) => ({ x: r.x, y: r.y, width: r.width, height: r.height }); const canvas = document.getElementById("manga-page"); const root = document.querySelector("#__lingualens_overlay_root__")?.shadowRoot; return { canvas: toRect(canvas.getBoundingClientRect()), layers: root ? [...root.querySelectorAll(".ll-layer")].map((layer) => ({ text: (layer.textContent || "").trim(), rect: toRect(layer.getBoundingClientRect()), boxes: [...layer.querySelectorAll(".ll-box")].map((box) => ({ text: (box.textContent || "").trim(), rect: toRect(box.getBoundingClientRect()) })) })) : [] }; })())',
    )) || '{}',
  );
  assert.ok(overlay.canvas.width > 0, 'Canvas should have a visible size');
  const canvasLayers = overlay.layers
    .filter((layer) => (area(layer.rect) ? overlapArea(layer.rect, overlay.canvas) / area(layer.rect) : 0) >= 0.9)
    .sort((a, b) => b.rect.width * b.rect.height - a.rect.width * a.rect.height);
  assert.ok(canvasLayers.length >= 1, 'Expected an overlay layer over the canvas');
  const canvasLayer = canvasLayers[0];
  assert.ok(canvasLayer.boxes.length >= 1, 'Canvas overlay should contain translated boxes');
  for (const box of canvasLayer.boxes) {
    assert.match(box.text || '', /^\[es\]/i, `Canvas box should be translated: ${box.text}`);
    assert.ok(centerInside(box.rect, canvasLayer.rect), 'Canvas box should remain inside its layer');
  }
  assert.match(canvasLayer.text, /FRESH COFFEE/i, 'Canvas OCR should include the first sign line');
  assert.match(canvasLayer.text, /EVERY MORNING/i, 'Canvas OCR should include the second sign line');
  log(`Canvas overlay verified: ${JSON.stringify(canvasLayer.text)}`);

  const screenshot = path.join(outDir, 'canvas-desktop-mock.png');
  const result = await application.evaluate(
    (_, target) => globalThis.__lingualens.capturePage(target),
    screenshot,
  );
  assert.equal(result?.ok, true, `Page capture failed: ${JSON.stringify(result)}`);
  log(`Saved canvas screenshot: ${screenshot}`);
  log('All desktop canvas checks passed');
} finally {
  await application?.close().catch(() => {});
  for (const server of servers) {
    await new Promise((resolve) => server.close(resolve));
  }
  fs.rmSync(userData, { recursive: true, force: true });
}
