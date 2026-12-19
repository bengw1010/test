import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright';

const here = path.dirname(fileURLToPath(import.meta.url));
const desktopRoot = path.resolve(here, '..');
const outDir = path.join(here, 'screenshots');
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'lingualens-e2e-'));
const DEMO_URL = 'lingualens://app/demo.html?live=0';
const START_URL = 'lingualens://app/start.html';
const startedAt = Date.now();

fs.mkdirSync(outDir, { recursive: true });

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
    }
    await delay(intervalMs);
  }
  const detail = lastError ? ` Last error: ${lastError.message}` : ` Last value: ${JSON.stringify(last)}`;
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}.${detail}`);
}

let application;
let ui;
const uiErrors = [];

try {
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

  const child = application.process();
  child.stdout?.on('data', (chunk) => process.stdout.write(`[electron] ${chunk}`));
  child.stderr?.on('data', (chunk) => process.stderr.write(`[electron] ${chunk}`));

  const getState = () => application.evaluate(() => globalThis.__lingualens.getState());
  const getStatus = () => application.evaluate(() => globalThis.__lingualens.getPageStatus());
  const getSettings = () => application.evaluate(() => globalThis.__lingualens.getSettings());
  const getNavigation = () => application.evaluate(() => globalThis.__lingualens.getNavigation());
  const pageInfo = (expression) =>
    application.evaluate((_, source) => globalThis.__lingualens.pageInfo(source), expression);

  const capturePage = async (name) => {
    const filePath = path.join(outDir, name);
    const result = await withTimeout(
      application.evaluate((_, target) => globalThis.__lingualens.capturePage(target), filePath),
      10_000,
      { ok: false, error: 'capture timeout' },
    );
    assert.equal(result?.ok, true, `Page capture failed for ${name}: ${JSON.stringify(result)}`);
    return filePath;
  };

  const captureUi = async (name) => {
    const filePath = path.join(outDir, name);
    await ui.screenshot({ path: filePath, fullPage: true });
    return filePath;
  };

  const waitForSettings = (predicate, label, timeoutMs = 10_000) =>
    poll(getSettings, predicate, label, timeoutMs);

  const waitForNavigation = (predicate, label, timeoutMs = 20_000) =>
    poll(getNavigation, predicate, label, timeoutMs);

  const waitForInjection = (timeoutMs = 20_000) =>
    poll(getState, (state) => state?.page?.injected === true, 'content injection', timeoutMs);

  const waitForStatus = (predicate, label, timeoutMs = 30_000, intervalMs = 300) =>
    poll(getStatus, predicate, label, timeoutMs, intervalMs);

  const getTabs = () => application.evaluate(() => globalThis.__lingualens.getTabs());
  const waitForTabs = (predicate, label, timeoutMs = 15_000) =>
    poll(getTabs, predicate, label, timeoutMs);

  const sendShortcut = async (keyCode) => {
    await application.evaluate((_, key) => {
      const win = globalThis.__lingualens.getWindow();
      win.webContents.focus();
      for (const type of ['keyDown', 'keyUp']) {
        win.webContents.sendInputEvent({ type, keyCode: key, modifiers: ['control'] });
      }
    }, keyCode);
  };

  const waitForH1 = (predicate, label, timeoutMs = 30_000) =>
    poll(
      () => pageInfo('document.querySelector("h1")?.innerText || ""'),
      predicate,
      label,
      timeoutMs,
    );

  const selectTarget = async (code) => {
    await ui.selectOption('#targetLang', code);
    await waitForSettings((settings) => settings?.targetLang === code, `target language ${code}`);
  };

  const toggleSwitch = async (inputSelector, expected, label) => {
    await ui.locator('label.switch').filter({ has: ui.locator(inputSelector) }).click();
    await waitForSettings((settings) => settings?.[label] === expected, `${label}=${expected}`);
  };

  const overlayTexts = async () => {
    const raw = await pageInfo(
      'JSON.stringify(Array.from(document.querySelector("#__lingualens_overlay_root__")?.shadowRoot?.querySelectorAll(".ll-box .ll-text") || []).map((el) => el.textContent))',
    );
    return JSON.parse(raw || '[]');
  };

  const overlayHostExists = async () =>
    (await pageInfo('Boolean(document.querySelector("#__lingualens_overlay_root__"))')) === true;

  const scrollGallery = async () => {
    await pageInfo(
      'document.querySelector("#image-gallery")?.scrollIntoView({ block: "center" }); "scrolled"',
    );
  };

  const bodyText = async () => pageInfo('document.body.innerText');

  log('Launching LingoLens desktop with mock translation');
  ui = await application.firstWindow({ timeout: 20_000 });
  ui.on('console', (message) => {
    if (message.type() === 'error') uiErrors.push(message.text());
  });
  ui.on('pageerror', (error) => uiErrors.push(`pageerror: ${error.message}`));
  await ui.waitForLoadState('domcontentloaded');
  await ui.waitForFunction(() => document.querySelectorAll('#targetLang option').length > 20, null, {
    timeout: 20_000,
  });

  await poll(
    getState,
    (state) => state?.page?.url === START_URL,
    'start page load',
    20_000,
  );
  const startBody = await bodyText();
  assert.match(startBody, /Read the web/i, 'Start page should explain the product');
  assert.match(startBody, /Open the live demo/i, 'Start page should link to the bundled demo');
  assert.equal(await ui.locator('#targetLang').inputValue(), 'en');
  log('Start page loaded');

  await capturePage('desktop-start-page.png');
  await captureUi('desktop-start-ui.png');

  await selectTarget('es');
  log('Target language set to Spanish through the toolbar');

  await ui.click('#address');
  await ui.fill('#address', DEMO_URL);
  await ui.press('#address', 'Enter');
  await waitForNavigation(
    (navigation) => String(navigation?.url || '').includes('demo.html'),
    'demo navigation through the address bar',
  );
  await waitForInjection();
  log('Demo page loaded and content bridge injected');

  await poll(
    getState,
    (state) =>
      state?.status?.active === true &&
      state.status.working === false &&
      state.status.targetLang === 'es' &&
      state.status.counts?.passages >= 30,
    'initial Spanish page translation',
    40_000,
  );
  await waitForH1(
    (text) => /^\[es\]\s+Every page\./i.test(text),
    'Spanish hero heading',
  );
  let status = await getStatus();
  assert.equal(status.active, true);
  assert.equal(status.working, false);
  assert.equal(status.targetLang, 'es');
  assert.ok(status.counts.passages >= 30, `Expected many translated passages, got ${status.counts.passages}`);
  assert.equal(status.counts.failures, 0, `Unexpected translation failures: ${JSON.stringify(status.counts)}`);
  assert.equal(await ui.locator('#targetLang').inputValue(), 'es');
  log(`Spanish page text settled (${status.counts.passages} passages)`);

  await scrollGallery();
  await waitForStatus(
    (current) =>
      current?.active === true &&
      current.working === false &&
      current.targetLang === 'es' &&
      current.counts?.imagesFound >= 3 &&
      current.counts?.imagesProcessed >= 3,
    'Spanish image OCR overlays',
    90_000,
  );
  status = await getStatus();
  assert.equal(status.counts.failures, 0, `Unexpected failures after images: ${JSON.stringify(status.counts)}`);
  let boxes = await overlayTexts();
  assert.ok(boxes.length >= 3, `Expected grouped image boxes, got ${boxes.length}: ${JSON.stringify(boxes)}`);
  assert.ok(
    boxes.every((text) => /^\[es\]/i.test(text || '')),
    `Every overlay should be translated: ${JSON.stringify(boxes)}`,
  );
  const groupedOverlays = boxes.map((text) => String(text || '').toUpperCase());
  for (const parts of [
    ['FRESH COFFEE', 'EVERY MORNING'],
    ['LIBRARY', 'OPEN LATE'],
    ['FARMERS MARKET', 'SATURDAY'],
  ]) {
    assert.ok(
      groupedOverlays.some((text) => parts.every((part) => text.includes(part))),
      `Expected ${parts.join(' + ')} in one image box: ${JSON.stringify(boxes)}`,
    );
  }
  const joinedOverlay = boxes.join(' | ');
  for (const pattern of [/FRESH COFFEE/i, /EVERY MORNING/i, /LIBRARY/i, /OPEN LATE/i, /FARMERS MARKET/i, /SATURDAY/i]) {
    assert.match(joinedOverlay, pattern, `Missing recognized image line ${pattern}: ${joinedOverlay}`);
  }
  log(`Spanish image overlays verified (${boxes.length} grouped boxes)`);

  await capturePage('desktop-es-page.png');
  await capturePage('desktop-es-images.png');

  await pageInfo('document.getElementById("liveUpdateBtn")?.click(); "clicked"');
  await poll(
    () => pageInfo('document.querySelector("#liveFeed h3")?.textContent || ""'),
    (text) => /^\[es\]\s+The morning crowd arrives\.?$/i.test(text || ''),
    'live Spanish headline',
    20_000,
  );
  await waitForStatus(
    (current) =>
      current?.active === true &&
      current.working === false &&
      current.targetLang === 'es' &&
      current.counts?.passages >= 45,
    'live-updated page text settle',
    30_000,
  );
  log('Live DOM update translated automatically');

  await capturePage('desktop-es-live.png');

  await selectTarget('fr');
  await waitForH1(
    (text) => /^\[fr\]\s+Every page\./i.test(text),
    'French hero heading',
  );
  await waitForStatus(
    (current) =>
      current?.active === true &&
      current.targetLang === 'fr' &&
      current.working === false &&
      current.counts?.imagesProcessed >= 3,
    'French page and image translation',
    90_000,
  );
  const frenchBody = await bodyText();
  assert.match(frenchBody, /\[fr\]/i, 'French page should contain translated text');
  assert.ok(!/\[es\]/i.test(frenchBody), 'French switch should replace Spanish translations');
  boxes = await overlayTexts();
  assert.ok(boxes.length >= 3, `Expected French image overlays, got ${JSON.stringify(boxes)}`);
  assert.ok(
    boxes.every((text) => /^\[fr\]/i.test(text || '')),
    `French overlays should be translated: ${JSON.stringify(boxes)}`,
  );
  assert.equal(await ui.locator('#targetLang').inputValue(), 'fr');
  log('Live target-language switch to French verified');

  await capturePage('desktop-fr-page.png');

  await ui.click('#restoreBtn');
  await waitForStatus(
    (current) => current?.active === false && current.working === false,
    'restore to original',
    20_000,
  );
  await waitForH1(
    (text) => /^Every page\.\s*Every sign\.\s*Your language\./s.test(text),
    'original English hero heading',
  );
  await poll(
    () => pageInfo('Boolean(document.querySelector("#__lingualens_overlay_root__"))'),
    (exists) => exists === false,
    'image overlays removed on restore',
    10_000,
  );
  const restoredBody = await bodyText();
  assert.ok(!/\[(es|fr)\]/i.test(restoredBody), 'Restore should remove translation prefixes');
  assert.equal(await ui.locator('#targetLang').inputValue(), 'fr');
  log('Restore returned the original page and removed overlays');

  await toggleSwitch('#autoTranslate', false, 'autoTranslate');
  await selectTarget('de');
  await delay(1200);
  let manualStatus = await getStatus();
  assert.equal(manualStatus.active, false, 'Changing language while Live is off should not auto-start translation');
  await waitForH1(
    (text) => /^Every page\.\s*Every sign\.\s*Your language\./s.test(text),
    'page remaining original while Live is off',
  );
  await poll(
    () =>
      ui.evaluate(() => ({
        enabled: !document.querySelector('#translateBtn')?.disabled,
        label: document.querySelector('#translateLabel')?.textContent || '',
      })),
    (button) => button.enabled === true && /^Translate page$/i.test(button.label),
    'manual Translate button',
    10_000,
  );
  log('Live mode off: page waits for the manual Translate button');

  await ui.click('#translateBtn');
  await waitForStatus(
    (current) =>
      current?.active === true &&
      current.targetLang === 'de' &&
      current.working === false &&
      current.counts?.imagesProcessed >= 3,
    'manual German page translation',
    90_000,
  );
  await waitForH1(
    (text) => /^\[de\]\s+Every page\./i.test(text),
    'German hero heading',
  );
  boxes = await overlayTexts();
  assert.ok(boxes.length >= 3, `Expected German image overlays, got ${JSON.stringify(boxes)}`);
  assert.ok(
    boxes.every((text) => /^\[de\]/i.test(text || '')),
    `German overlays should be translated: ${JSON.stringify(boxes)}`,
  );
  log('Manual Translate button translated page and images to German');

  await capturePage('desktop-manual-de.png');

  await toggleSwitch('#translateImages', false, 'translateImages');
  await waitForStatus(
    (current) =>
      current?.active === true &&
      current.working === false &&
      current.targetLang === 'de' &&
      (current.counts?.images || 0) === 0,
    'image translation disabled',
    30_000,
  );
  await poll(
    () => pageInfo('Boolean(document.querySelector("#__lingualens_overlay_root__"))'),
    (exists) => exists === false,
    'image overlays removed after turning Images off',
    10_000,
  );
  await waitForH1(
    (text) => /^\[de\]\s+Every page\./i.test(text),
    'German page text while Images is off',
  );
  log('Image switch off removed overlays while keeping translated page text');

  await ui.click('#restoreBtn');
  await waitForStatus(
    (current) => current?.active === false && current.working === false,
    'restore after manual translation',
    20_000,
  );
  await waitForH1(
    (text) => /^Every page\.\s*Every sign\.\s*Your language\./s.test(text),
    'original page after manual restore',
  );
  assert.equal(await overlayHostExists(), false);

  await ui.click('#home');
  await waitForNavigation(
    (navigation) => String(navigation?.url || '') === START_URL,
    'Home navigation to start page',
  );
  assert.match(await bodyText(), /Read the web/i);
  await ui.click('#back');
  await waitForNavigation(
    (navigation) => String(navigation?.url || '').includes('demo.html'),
    'Back navigation to the demo',
  );
  await waitForInjection();
  await delay(1200);
  const historyStatus = await getStatus();
  assert.equal(historyStatus?.active, false, 'Returning to a page with Live off should not start translation');
  await waitForH1(
    (text) => /^Every page\.\s*Every sign\.\s*Your language\./s.test(text),
    'original page after navigating back with Live off',
  );
  log('Toolbar Home and Back navigation verified');

  await ui.click('#newTab');
  await waitForTabs((tabs) => tabs.length === 2, 'new tab button');
  const newTab = (await getTabs()).find((tab) => tab.active);
  assert.ok(newTab, 'New tab button should activate the new tab');
  await poll(
    () => ui.evaluate(() => document.activeElement?.id),
    (id) => id === 'address',
    'address focus after new tab',
  );
  await waitForNavigation(
    (navigation) =>
      navigation?.activeTabId === newTab.id &&
      String(navigation?.url || '') === START_URL,
    'new tab start page',
  );
  const originalTab = (await getTabs()).find((tab) => tab.id !== newTab.id);
  assert.ok(originalTab, 'The original tab should remain open');

  await ui.locator(`.tab[data-tab-id="${originalTab.id}"]`).click();
  await waitForNavigation(
    (navigation) =>
      navigation?.activeTabId === originalTab.id &&
      String(navigation?.url || '').includes('demo.html'),
    'switch to original tab',
  );
  await waitForH1(
    (text) => /^Every page\.\s*Every sign\.\s*Your language\./s.test(text),
    'original tab after switching back',
  );

  await ui.locator(`.tab[data-tab-id="${newTab.id}"]`).click();
  await waitForNavigation(
    (navigation) =>
      navigation?.activeTabId === newTab.id &&
      String(navigation?.url || '') === START_URL,
    'switch to new tab',
  );
  await ui.locator(`.tab[data-tab-id="${newTab.id}"] .tab-close`).click();
  await waitForTabs(
    (tabs) =>
      tabs.length === 1 &&
      tabs[0].id === originalTab.id &&
      tabs[0].active === true &&
      String(tabs[0].url || '').includes('demo.html'),
    'close button returns to the original tab',
  );
  log('New tab, tab switching, and tab close-button verified');

  await sendShortcut('T');
  await waitForTabs((tabs) => tabs.length === 2, 'Ctrl+T opens a tab');
  await poll(
    () => ui.evaluate(() => document.activeElement?.id),
    (id) => id === 'address',
    'address focus after Ctrl+T',
  );
  await sendShortcut('W');
  await waitForTabs(
    (tabs) => tabs.length === 1 && tabs[0].id === originalTab.id && tabs[0].active === true,
    'Ctrl+W closes the active tab',
  );
  log('Ctrl+T and Ctrl+W tab shortcuts verified');

  assert.deepEqual(uiErrors, [], `Unexpected toolbar console errors: ${JSON.stringify(uiErrors)}`);
  log('All desktop checks passed');
} catch (error) {
  console.error('E2E FAILED', error);
  try {
    if (application) {
      await withTimeout(
        application.evaluate((_, target) => globalThis.__lingualens.capturePage(target), path.join(outDir, 'e2e-failure-page.png')),
        5_000,
        null,
      );
    }
    if (ui) await ui.screenshot({ path: path.join(outDir, 'e2e-failure-ui.png'), fullPage: true });
  } catch {
    // Best-effort failure artifacts only.
  }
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
  try {
    fs.rmSync(userData, { recursive: true, force: true });
  } catch {
    // Leave the temporary profile if a process still holds it.
  }
}
