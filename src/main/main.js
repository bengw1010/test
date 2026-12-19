/*
 * LingoLens desktop — main process.
 *
 * A small single-window browser. The native window chrome is an HTML
 * renderer; web pages live in a WebContentsView below it. The extension's
 * content script is injected into pages with a compatibility shim, while
 * translation and OCR run here in the main process.
 */

import { app, BrowserWindow, ipcMain, Menu, protocol, session, WebContentsView } from 'electron';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { createTranslationService } from './translation.js';
import { createOcrService, OCR_FETCH_HEADERS } from './ocr.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const APP_ROOT = path.resolve(__dirname, '..', '..');
const SRC_ROOT = path.join(APP_ROOT, 'src');
const RENDERER_INDEX = path.join(SRC_ROOT, 'renderer', 'index.html');
const UI_PRELOAD = path.join(SRC_ROOT, 'preload', 'ui-preload.cjs');
const PAGE_PRELOAD = path.join(SRC_ROOT, 'preload', 'page-preload.cjs');
const PAGES_ROOT = path.join(SRC_ROOT, 'pages');
const INJECTED_ROOT = path.join(SRC_ROOT, 'injected');
const ASSETS_ROOT = path.join(SRC_ROOT, 'assets');
const START_URL = 'lingualens://app/start.html';
const DEMO_URL = 'lingualens://app/demo.html';
const ERROR_URL = 'lingualens://app/error.html';
const PAGE_PARTITION = 'persist:lingualens-web';
const FALLBACK_CONTENT_TOP = 180;
const MOCK_TRANSLATION = process.env.LINGUALENS_MOCK_TRANSLATE === '1';
const OCR_FETCH_TOKEN = randomUUID();

app.setName('LingoLens');
if (process.env.LINGUALENS_USER_DATA) {
  const userData = path.resolve(process.env.LINGUALENS_USER_DATA);
  fs.mkdirSync(userData, { recursive: true });
  app.setPath('userData', userData);
}

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'lingualens',
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
  },
]);

// Tests run with a throwaway user-data directory, so they bypass the
// single-instance lock. Ask for the lock exactly once in normal use.
const hasSingleInstanceLock = Boolean(process.env.LINGUALENS_USER_DATA) || app.requestSingleInstanceLock();
if (!hasSingleInstanceLock) app.quit();

/** @type {BrowserWindow | null} */
let mainWindow = null;
const configuredPageSessions = new WeakSet();
/**
 * Every page lives in its own WebContentsView. Only the active view is
 * visible; switching tabs never reloads the other pages.
 * @type {Map<string, { id: string, view: WebContentsView, injected: boolean, injectionPromise: Promise<void> | null, injectionError: string | null, injectionGeneration: number }>}
 */
const tabs = new Map();
/** @type {string[]} */
let tabOrder = [];
/** @type {string | null} */
let activeTabId = null;
let nextTabId = 1;
/** @type {ReturnType<typeof import('./main.js').loadLingoLens>} */
let LL = null;
let settings = null;
let translationService = null;
let ocrService = null;
let injectionCode = '';
let contentTop = FALLBACK_CONTENT_TOP;
let settingsPath = '';
let revealWindowTimer = null;

function loadLingoLens() {
  const file = path.join(INJECTED_ROOT, 'languages.js');
  const source = fs.readFileSync(file, 'utf8');
  const sandbox = {};
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, { filename: file });
  if (!sandbox.LingoLens) throw new Error('LingoLens shared configuration did not load');
  return sandbox.LingoLens;
}

function loadSettings() {
  try {
    const stored = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    settings = LL.normalizeSettings(stored);
  } catch {
    settings = LL.normalizeSettings(LL.defaultSettingsForLocale(app.getLocale() || 'en'));
    persistSettings();
  }
  return settings;
}

function persistSettings() {
  if (!settingsPath) return;
  try {
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    fs.writeFileSync(settingsPath, `${JSON.stringify(settings, null, 2)}\n`, 'utf8');
  } catch (error) {
    console.warn('[LingoLens] Could not save settings:', error?.message || error);
  }
}

function buildInjectionCode() {
  const shim = fs.readFileSync(path.join(INJECTED_ROOT, 'shim.js'), 'utf8');
  const languages = fs.readFileSync(path.join(INJECTED_ROOT, 'languages.js'), 'utf8');
  const content = fs.readFileSync(path.join(INJECTED_ROOT, 'content.js'), 'utf8');
  // Keep all injected declarations inside one function scope. The page only
  // sees the compatibility objects that the content script explicitly needs.
  return `(() => {\n${shim}\n${languages}\n${content}\n})();\n`;
}

function mimeFor(filePath) {
  const extension = path.extname(filePath).toLowerCase();
  const types = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.svg': 'image/svg+xml',
    '.ico': 'image/x-icon',
    '.woff2': 'font/woff2',
    '.txt': 'text/plain; charset=utf-8',
  };
  return types[extension] || 'application/octet-stream';
}

function registerBundledPages() {
  const handleBundledRequest = async (request) => {
    try {
      const url = new URL(request.url);
      if (url.host !== 'app') return new Response('Not found', { status: 404 });
      let pathname = decodeURIComponent(url.pathname);
      if (pathname === '/' || pathname === '') pathname = '/start.html';
      if (pathname === '/favicon.ico') {
        const icon = await fs.promises.readFile(path.join(ASSETS_ROOT, 'icon.png'));
        return new Response(icon, { headers: { 'Content-Type': 'image/png' } });
      }
      const relative = pathname.replace(/^[/\\]+/, '');
      const resolved = path.resolve(PAGES_ROOT, relative);
      const rootPrefix = PAGES_ROOT.endsWith(path.sep) ? PAGES_ROOT : `${PAGES_ROOT}${path.sep}`;
      if (!resolved.startsWith(rootPrefix)) {
        return new Response('Not found', { status: 404 });
      }
      const data = await fs.promises.readFile(resolved);
      return new Response(data, {
        headers: {
          'Content-Type': mimeFor(resolved),
          'Cache-Control': 'no-cache',
        },
      });
    } catch {
      return new Response('Not found', { status: 404 });
    }
  };

  protocol.handle('lingualens', handleBundledRequest);
  try {
    // protocol.handle() is session-scoped. The page view uses a persistent
    // partition, so its session needs its own registration or every
    // lingualens:// page fails with ERR_FAILED.
    session.fromPartition(PAGE_PARTITION).protocol.handle('lingualens', handleBundledRequest);
  } catch (error) {
    console.warn('[LingoLens] Could not register the page protocol:', error?.message || error);
  }
}

function isTranslatablePage(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:' || parsed.protocol === 'file:') {
      return true;
    }
    return parsed.protocol === 'lingualens:'
      && parsed.host === 'app'
      && parsed.pathname !== '/start.html'
      && parsed.pathname !== '/error.html';
  } catch {
    return false;
  }
}

function isBuiltInPage(url) {
  return url.startsWith('lingualens://app/');
}

function isAllowedBrowserTarget(target, currentUrl) {
  let parsed;
  try {
    parsed = new URL(target);
  } catch {
    return false;
  }
  if (parsed.protocol === 'http:' || parsed.protocol === 'https:') return true;
  if (parsed.protocol === 'lingualens:' && parsed.host === 'app') return true;
  if (parsed.protocol === 'file:') {
    try {
      return new URL(currentUrl).protocol === 'file:';
    } catch {
      return false;
    }
  }
  return false;
}

function normalizeAddressInput(raw) {
  let text = String(raw || '').trim();
  if (!text) return { error: 'Enter a web address or search.' };
  if (/^[a-zA-Z]:[\\/]/.test(text)) {
    try {
      return { url: pathToFileURL(text).href };
    } catch {
      return { error: 'That file path could not be opened.' };
    }
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(text)) {
    if (/^(https?|file):/i.test(text)) {
      try {
        return { url: new URL(text).href };
      } catch {
        return { error: 'That address is not valid.' };
      }
    }
    if (/^lingualens:\/\//i.test(text)) {
      try {
        const parsed = new URL(text);
        if (parsed.host !== 'app') return { error: 'That is not a LingoLens page.' };
        return { url: parsed.href };
      } catch {
        return { error: 'That address is not valid.' };
      }
    }
    return { error: 'LingoLens can only open web, file, and bundled pages.' };
  }
  if (/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?(\/.*)?$/i.test(text)) {
    return { url: `http://${text}` };
  }
  if (/\s/.test(text) || !/[./]/.test(text)) {
    return { url: `https://duckduckgo.com/?q=${encodeURIComponent(text)}` };
  }
  try {
    return { url: new URL(`https://${text}`).href };
  } catch {
    return { error: 'That address is not valid.' };
  }
}

function activeTab() {
  return activeTabId ? tabs.get(activeTabId) || null : null;
}

function tabSnapshot(tab) {
  const empty = {
    id: tab.id,
    url: '',
    title: 'LingoLens',
    loading: false,
    canGoBack: false,
    canGoForward: false,
    supported: false,
    active: tab.id === activeTabId,
    injected: false,
    injectionError: tab.injectionError || null,
  };
  if (!tab.view || tab.view.webContents.isDestroyed()) return empty;
  const webContents = tab.view.webContents;
  const history = webContents.navigationHistory;
  const url = urlOrEmpty(webContents.getURL());
  return {
    ...empty,
    url,
    title: webContents.getTitle() || 'LingoLens',
    loading: webContents.isLoadingMainFrame(),
    canGoBack: history ? history.canGoBack() : webContents.canGoBack(),
    canGoForward: history ? history.canGoForward() : webContents.canGoForward(),
    supported: isTranslatablePage(url),
    injected: Boolean(tab.injected),
  };
}

function listTabSnapshots() {
  return tabOrder.map((id) => tabs.get(id)).filter(Boolean).map(tabSnapshot);
}

function navigationSnapshot() {
  const active = activeTab();
  const base = active
    ? tabSnapshot(active)
    : {
        id: null,
        url: '',
        title: 'LingoLens',
        loading: false,
        canGoBack: false,
        canGoForward: false,
        supported: false,
        active: false,
        injected: false,
        injectionError: null,
      };
  return { ...base, active: Boolean(active), tabs: listTabSnapshots(), activeTabId };
}

function updateWindowTitle(tab = activeTab()) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const webContents = tab?.view?.webContents;
  const label = webContents && !webContents.isDestroyed() ? String(webContents.getTitle() || '').trim() : '';
  mainWindow.setTitle(label && !/LingoLens/i.test(label) ? `${label} — LingoLens` : label || 'LingoLens');
}

function urlOrEmpty(value) {
  return typeof value === 'string' ? value : '';
}

function notifyNavigation() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.webContents.isDestroyed()) return;
  mainWindow.webContents.send('ll:ui-navigation', navigationSnapshot());
}

function notifyUiError(message) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send('ll:ui-error', String(message || 'Something went wrong.'));
}

function setPageBounds() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const [width, height] = mainWindow.getContentSize();
  const top = Math.max(0, Math.round(contentTop));
  const bounds = {
    x: 0,
    y: top,
    width: Math.max(0, width),
    height: Math.max(0, height - top),
  };
  for (const tab of tabs.values()) {
    const webContents = tab.view.webContents;
    if (webContents.isDestroyed()) continue;
    tab.view.setBounds(bounds);
    tab.view.setVisible(tab.id === activeTabId);
  }
}

function withTimeout(promise, timeoutMs) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function executeInPage(script, timeoutMs = 2500, tab = activeTab()) {
  if (!tab || !tab.view || tab.view.webContents.isDestroyed()) return null;
  try {
    return await withTimeout(tab.view.webContents.executeJavaScript(script, true), timeoutMs);
  } catch (error) {
    console.warn('[LingoLens] Page evaluation failed:', error?.message || error);
    return null;
  }
}

function dispatchScript(message) {
  return `(() => {
    const dispatch = globalThis.__lingualensDispatch;
    if (typeof dispatch !== 'function') return null;
    return dispatch(${JSON.stringify(message)});
  })()`;
}

async function dispatchPage(message, timeoutMs = 10_000, tab = activeTab()) {
  if (!tab) return null;
  if (tab.injectionPromise) {
    try {
      await tab.injectionPromise;
    } catch {
      // The injection sets its own error state.
    }
  }
  if (!tab.injected) return null;
  return executeInPage(dispatchScript(message), timeoutMs, tab);
}

async function getPageStatus(tab = activeTab()) {
  if (!tab || !tab.injected) return null;
  const response = await executeInPage(dispatchScript({ type: 'lingualens:getStatus' }), 1600, tab);
  return response && typeof response === 'object' ? response : null;
}

async function getUiState() {
  const nav = navigationSnapshot();
  const tab = activeTab();
  const status = await getPageStatus(tab);
  return {
    settings: { ...settings },
    languages: {
      targets: LL.TARGET_LANGUAGES,
      ocr: LL.OCR_LANGUAGES,
    },
    navigation: nav,
    page: {
      ...nav,
      injected: Boolean(tab?.injected),
      injectionError: tab?.injectionError || null,
      demoUrl: DEMO_URL,
      startUrl: START_URL,
    },
    status,
  };
}

async function applySettingsChange(previous, next) {
  for (const tab of tabs.values()) {
    if (!tab.injected || tab.view.webContents.isDestroyed()) continue;
    if (!isTranslatablePage(urlOrEmpty(tab.view.webContents.getURL()))) continue;
    if (next.autoTranslate) {
      if (LL.settingsSignature(previous) === LL.settingsSignature(next)) continue;
      await dispatchPage(
        {
          type: 'lingualens:apply',
          settings: next,
          manual: false,
          force: false,
        },
        10_000,
        tab,
      );
      continue;
    }
    // Switching Live off leaves the current page as it is, matching the
    // extension's popup behaviour. In manual mode a configuration change does
    // update a page that is already translated, but does not start a new one.
    if (previous.autoTranslate) continue;
    const status = await getPageStatus(tab);
    if (!status?.active) continue;
    await dispatchPage(
      {
        type: 'lingualens:apply',
        settings: next,
        manual: false,
        force: false,
      },
      10_000,
      tab,
    );
  }
}

async function updateSettings(rawPatch) {
  const previous = settings;
  const next = LL.normalizeSettings({ ...settings, ...(rawPatch || {}) });
  settings = next;
  persistSettings();
  await applySettingsChange(previous, next);
  return settings;
}

async function translateCurrentPage() {
  const response = await dispatchPage({
    type: 'lingualens:apply',
    settings,
    manual: true,
    force: true,
  });
  return response || { ok: true, status: await getPageStatus() };
}

async function restoreCurrentPage() {
  const response = await dispatchPage({ type: 'lingualens:stop' });
  return response || { ok: true, status: await getPageStatus() };
}

function createTab(url) {
  if (!mainWindow || mainWindow.isDestroyed()) return null;
  const id = `tab-${nextTabId}`;
  nextTabId += 1;
  let view;
  try {
    view = new WebContentsView({
      webPreferences: {
        preload: PAGE_PRELOAD,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        partition: PAGE_PARTITION,
      },
    });
  } catch (error) {
    console.error('[LingoLens] Could not create a page view:', error);
    return null;
  }
  configurePageSession(view.webContents);
  const tab = {
    id,
    view,
    injected: false,
    injectionPromise: null,
    injectionError: null,
    injectionGeneration: 0,
  };
  tabs.set(id, tab);
  tabOrder.push(id);
  mainWindow.contentView.addChildView(view);
  view.setVisible(false);
  bindPageEvents(tab);
  view.webContents.on('before-input-event', (event, input) => handleShortcut(event, input, tab));
  tab.loadPromise = view.webContents.loadURL(url).catch((error) => {
    // Load failures are displayed by the did-fail-load handler. This catch
    // only prevents an unhandled rejection while the tab is closing.
    if (tabs.has(id)) console.warn('[LingoLens] Could not load a tab:', url, error?.message || error);
  });
  return tab;
}

function openNewTab(rawUrl = START_URL, options = {}) {
  if (!mainWindow || mainWindow.isDestroyed()) return { ok: false, error: 'The window is not ready yet.' };
  const { focusAddress = false, focus = false } = options;
  const normalized = normalizeAddressInput(rawUrl || START_URL);
  if (normalized.error) return { ok: false, error: normalized.error };
  const { url } = normalized;
  if (!/^(https?|file|lingualens):/i.test(url)) {
    return { ok: false, error: 'That address cannot be opened.' };
  }
  if (url.startsWith('lingualens://') && !url.startsWith('lingualens://app/')) {
    return { ok: false, error: 'That internal page cannot be opened.' };
  }
  const tab = createTab(url);
  if (!tab) return { ok: false, error: 'The page view could not be created.' };
  setActiveTab(tab.id, { focus: focus && !focusAddress });
  if (focusAddress) focusAddressBar();
  return { ok: true, tabId: tab.id };
}

function setActiveTab(id, options = {}) {
  const tab = tabs.get(id);
  if (!tab) return false;
  const { focus = true } = options;
  activeTabId = id;
  setPageBounds();
  if (focus && !tab.view.webContents.isDestroyed()) tab.view.webContents.focus();
  updateWindowTitle(tab);
  notifyNavigation();
  return true;
}

function selectTab(id) {
  if (!tabs.has(String(id || ''))) return { ok: false, error: 'That tab is no longer open.' };
  setActiveTab(String(id), { focus: true });
  return { ok: true };
}

function closeTab(id) {
  const key = String(id || '');
  const tab = tabs.get(key);
  if (!tab) return { ok: false, error: 'That tab is no longer open.' };
  const index = tabOrder.indexOf(key);
  tabs.delete(key);
  tabOrder = tabOrder.filter((tabId) => tabId !== key);
  if (mainWindow && !mainWindow.isDestroyed()) {
    try {
      mainWindow.contentView.removeChildView(tab.view);
    } catch {
      // The view may already be gone while the window is closing.
    }
  }
  const webContents = tab.view.webContents;
  if (!webContents.isDestroyed()) {
    try {
      webContents.close({ waitForBeforeUnload: false });
    } catch {
      try {
        webContents.destroy();
      } catch {
        // Nothing else can be done for an already-closed view.
      }
    }
  }
  if (activeTabId === key) {
    activeTabId = null;
    const nextId = tabOrder[index] || tabOrder[index - 1] || null;
    if (nextId) {
      setActiveTab(nextId, { focus: true });
    } else {
      openNewTab(START_URL, { focusAddress: true, focus: true });
    }
  } else {
    notifyNavigation();
  }
  return { ok: true };
}

function switchTab(direction) {
  if (tabOrder.length < 2) return;
  const index = tabOrder.indexOf(activeTabId);
  const nextIndex = (Math.max(0, index) + direction + tabOrder.length) % tabOrder.length;
  setActiveTab(tabOrder[nextIndex], { focus: true });
}

function focusAddressBar() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.show();
  mainWindow.focus();
  mainWindow.webContents.focus();
  mainWindow.webContents.send('ll:ui-focus-address');
}

function revealMainWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  // A short topmost pulse makes a freshly launched window visible even if
  // Windows declines to hand it foreground focus.
  mainWindow.setAlwaysOnTop(true);
  mainWindow.show();
  mainWindow.moveTop();
  mainWindow.focus();
  if (revealWindowTimer) clearTimeout(revealWindowTimer);
  revealWindowTimer = setTimeout(() => {
    revealWindowTimer = null;
    if (!mainWindow || mainWindow.isDestroyed()) return;
    mainWindow.setAlwaysOnTop(false);
  }, 2000);
}

function isPageSender(event) {
  for (const tab of tabs.values()) {
    if (!tab.view.webContents.isDestroyed() && event.sender === tab.view.webContents) return true;
  }
  return false;
}

function isUiSender(event) {
  return Boolean(mainWindow && !mainWindow.isDestroyed() && event.sender === mainWindow.webContents);
}

function handleShortcut(event, input, tab = activeTab()) {
  if (input.type !== 'keyDown') return;
  const key = String(input.key || '').toLowerCase();
  const control = Boolean(input.control || input.meta);
  if (control && key === 'tab') {
    event.preventDefault();
    switchTab(input.shift ? -1 : 1);
    return;
  }
  if (control && key === 't') {
    event.preventDefault();
    openNewTab(START_URL, { focusAddress: true, focus: false });
    return;
  }
  if (control && key === 'w') {
    event.preventDefault();
    if (tab) closeTab(tab.id);
    return;
  }
  if (control && !input.alt && /^[1-9]$/.test(key)) {
    const nextId = tabOrder[Number(key) - 1];
    if (nextId) {
      event.preventDefault();
      setActiveTab(nextId, { focus: true });
    }
    return;
  }
  if (control && key === 'l') {
    event.preventDefault();
    focusAddressBar();
    return;
  }
  if ((control && key === 'r') || key === 'f5') {
    event.preventDefault();
    if (tab && !tab.view.webContents.isDestroyed()) tab.view.webContents.reload();
    return;
  }
  if (input.alt && key === 'arrowleft') {
    event.preventDefault();
    goBack(tab);
    return;
  }
  if (input.alt && key === 'arrowright') {
    event.preventDefault();
    goForward(tab);
    return;
  }
  if (control && key === 'home') {
    event.preventDefault();
    goHome();
    return;
  }
}

function goBack(tab = activeTab()) {
  if (!tab || tab.view.webContents.isDestroyed()) return;
  const webContents = tab.view.webContents;
  const history = webContents.navigationHistory;
  if (history ? history.canGoBack() : webContents.canGoBack()) {
    if (history) history.goBack();
    else webContents.goBack();
  }
}

function goForward(tab = activeTab()) {
  if (!tab || tab.view.webContents.isDestroyed()) return;
  const webContents = tab.view.webContents;
  const history = webContents.navigationHistory;
  if (history ? history.canGoForward() : webContents.canGoForward()) {
    if (history) history.goForward();
    else webContents.goForward();
  }
}

function reloadPage(tab = activeTab()) {
  if (!tab || tab.view.webContents.isDestroyed()) return;
  tab.view.webContents.reload();
}

function goHome() {
  void navigate(START_URL);
}

async function navigate(rawInput, tab = activeTab()) {
  const normalized = normalizeAddressInput(rawInput);
  if (normalized.error) return { ok: false, error: normalized.error };
  const { url } = normalized;
  if (!/^(https?|file|lingualens):/i.test(url)) {
    return { ok: false, error: 'That address cannot be opened.' };
  }
  if (!tab || tab.view.webContents.isDestroyed()) {
    return { ok: false, error: 'The page view is not ready yet.' };
  }
  tab.injectionError = null;
  try {
    await tab.view.webContents.loadURL(url);
  } catch (error) {
    // Network errors are shown by the did-fail-load handler. Synchronous
    // validation happened above.
    console.warn('[LingoLens] Page navigation failed:', url, error?.message || error);
  }
  return { ok: true, url };
}

async function showErrorPage(tab, failedUrl, description) {
  if (!tab || tab.view.webContents.isDestroyed()) return;
  const original = String(failedUrl || '').slice(0, 1800);
  const reason = String(description || 'The page could not be loaded.').slice(0,400);
  const url = `${ERROR_URL}?url=${encodeURIComponent(original)}&description=${encodeURIComponent(reason)}`;
  try {
    await tab.view.webContents.loadURL(url);
  } catch {
    // There is nowhere else to go if even our own error page cannot load.
  }
}

function maybeInjectPage(tab = activeTab()) {
  if (!tab || tab.view.webContents.isDestroyed()) return;
  const webContents = tab.view.webContents;
  const url = webContents.getURL();
  if (!isTranslatablePage(url)) {
    tab.injected = false;
    return;
  }
  const generation = tab.injectionGeneration;
  tab.injected = false;
  tab.injectionError = null;
  const promise = (async () => {
    try {
      await webContents.executeJavaScript(injectionCode, true);
      if (tabs.has(tab.id) && generation === tab.injectionGeneration) tab.injected = true;
    } catch (error) {
      if (tabs.has(tab.id) && generation === tab.injectionGeneration) {
        tab.injectionError = 'LingoLens could not attach to this page.';
        console.warn('[LingoLens] Could not inject the page helper:', error?.message || error);
      }
    }
  })();
  tab.injectionPromise = promise;
}

function bindPageEvents(tab) {
  const webContents = tab.view.webContents;
  const isLive = () => tabs.has(tab.id) && !webContents.isDestroyed();

  webContents.on('did-start-navigation', (_event, _url, isInPlace, isMainFrame) => {
    if (!isLive() || !isMainFrame || isInPlace) return;
    tab.injectionGeneration += 1;
    tab.injectionPromise = null;
    tab.injected = false;
    tab.injectionError = null;
    notifyNavigation();
  });

  webContents.on('dom-ready', () => {
    if (!isLive()) return;
    maybeInjectPage(tab);
    notifyNavigation();
  });

  webContents.on('did-navigate', () => {
    if (isLive()) notifyNavigation();
  });

  webContents.on('did-navigate-in-page', () => {
    if (isLive()) notifyNavigation();
  });

  webContents.on('did-start-loading', () => {
    if (isLive()) notifyNavigation();
  });

  webContents.on('did-stop-loading', () => {
    if (isLive()) notifyNavigation();
  });

  webContents.on('page-title-updated', () => {
    if (!isLive()) return;
    updateWindowTitle(activeTab());
    notifyNavigation();
  });

  webContents.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
    if (!isLive() || !isMainFrame || errorCode === -3) return;
    console.warn('[LingoLens] Page failed to load:', validatedURL, errorCode, errorDescription);
    if (String(validatedURL || '').startsWith(ERROR_URL)) return;
    void showErrorPage(tab, validatedURL, errorDescription);
  });

  webContents.on('render-process-gone', (_event, details) => {
    if (!isLive() || details?.reason === 'clean-exit') return;
    void showErrorPage(tab, webContents.getURL(), 'The page stopped responding.');
  });

  webContents.on('will-navigate', (event, targetUrl) => {
    if (!isAllowedBrowserTarget(targetUrl, webContents.getURL())) {
      event.preventDefault();
      notifyUiError('LingoLens blocked a link with an unsupported address.');
    }
  });

  webContents.on('will-redirect', (event, targetUrl) => {
    if (!isAllowedBrowserTarget(targetUrl, webContents.getURL())) {
      event.preventDefault();
      notifyUiError('LingoLens blocked a redirect to an unsupported address.');
    }
  });

  webContents.setWindowOpenHandler(({ url }) => {
    if (isAllowedBrowserTarget(url, webContents.getURL())) {
      const result = openNewTab(url, { focus: true });
      if (!result.ok) notifyUiError(result.error);
    } else {
      notifyUiError('LingoLens blocked a link with an unsupported address.');
    }
    return { action: 'deny' };
  });
}

function registerIpc() {
  ipcMain.handle('ll:ui-state', async (event) => {
    if (!isUiSender(event)) return null;
    return getUiState();
  });

  ipcMain.handle('ll:ui-navigate', async (event, text) => {
    if (!isUiSender(event)) return { ok: false, error: 'Unauthorized request.' };
    return navigate(text);
  });

  ipcMain.handle('ll:ui-new-tab', async (event) => {
    if (!isUiSender(event)) return { ok: false, error: 'Unauthorized request.' };
    return openNewTab(START_URL, { focusAddress: true, focus: false });
  });

  ipcMain.handle('ll:ui-select-tab', async (event, id) => {
    if (!isUiSender(event)) return { ok: false, error: 'Unauthorized request.' };
    return selectTab(id);
  });

  ipcMain.handle('ll:ui-close-tab', async (event, id) => {
    if (!isUiSender(event)) return { ok: false, error: 'Unauthorized request.' };
    return closeTab(id);
  });

  ipcMain.handle('ll:ui-command', async (event, command) => {
    if (!isUiSender(event)) return { ok: false, error: 'Unauthorized request.' };
    if (command === 'back') goBack();
    else if (command === 'forward') goForward();
    else if (command === 'reload') reloadPage();
    else if (command === 'home') goHome();
    else return { ok: false, error: 'Unknown browser command.' };
    return { ok: true };
  });

  ipcMain.handle('ll:ui-set-settings', async (event, patch) => {
    if (!isUiSender(event)) return { ok: false, error: 'Unauthorized request.' };
    const next = await updateSettings(patch);
    return { ok: true, settings: next };
  });

  ipcMain.handle('ll:ui-translate', async (event) => {
    if (!isUiSender(event)) return { ok: false, error: 'Unauthorized request.' };
    const response = await translateCurrentPage();
    return { ok: true, response };
  });

  ipcMain.handle('ll:ui-restore', async (event) => {
    if (!isUiSender(event)) return { ok: false, error: 'Unauthorized request.' };
    const response = await restoreCurrentPage();
    return { ok: true, response };
  });

  ipcMain.on('ll:ui-content-top', (event, value) => {
    if (!isUiSender(event)) return;
    const numeric = Number(value);
    if (!Number.isFinite(numeric)) return;
    contentTop = Math.min(1000, Math.max(0, Math.round(numeric)));
    setPageBounds();
  });

  ipcMain.handle('ll:page-translate', async (event, message) => {
    if (!isPageSender(event)) {
      return { ok: false, error: 'Unauthorized translation request.', code: 'FORBIDDEN' };
    }
    return translationService.translateMessage(message);
  });

  ipcMain.handle('ll:page-ocr', async (event, payload) => {
    if (!isPageSender(event)) {
      return { ok: false, error: 'Unauthorized OCR request.', code: 'FORBIDDEN' };
    }
    const sender = event.sender;
    return ocrService.ocr(
      {
        ...(payload && typeof payload === 'object' ? payload : {}),
        pageUrl: payload?.pageUrl || sender.getURL(),
      },
      {
        session: sender.session,
        userAgent: sender.getUserAgent(),
        capturePage: () => sender.capturePage(),
      },
    );
  });

  ipcMain.handle('ll:page-settings', async (event) => {
    if (!isPageSender(event)) return null;
    return { ...settings };
  });
}

function applyOcrFetchReferrer(requestHeaders) {
  if (!requestHeaders || typeof requestHeaders !== 'object') return requestHeaders;
  const keys = Object.keys(requestHeaders);
  const tokenKey = keys.find((key) => key.toLowerCase() === OCR_FETCH_HEADERS.token);
  if (!tokenKey || String(requestHeaders[tokenKey]) !== OCR_FETCH_TOKEN) return requestHeaders;
  const pageKey = keys.find((key) => key.toLowerCase() === OCR_FETCH_HEADERS.pageUrl);
  const pageUrl = pageKey ? requestHeaders[pageKey] : '';
  delete requestHeaders[tokenKey];
  if (pageKey) delete requestHeaders[pageKey];
  if (typeof pageUrl === 'string' && /^https?:\/\//i.test(pageUrl)) {
    requestHeaders.Referer = pageUrl;
  }
  return requestHeaders;
}

function configurePageSession(webContents) {
  try {
    const pageSession = webContents.session;
    pageSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
    pageSession.setPermissionCheckHandler(() => false);
    if (!configuredPageSessions.has(pageSession)) {
      configuredPageSessions.add(pageSession);
      pageSession.webRequest.onBeforeSendHeaders((details, callback) => {
        try {
          applyOcrFetchReferrer(details.requestHeaders);
        } catch (error) {
          console.warn('[LingoLens] Could not set image referrer:', error?.message || error);
        }
        callback({ requestHeaders: details.requestHeaders });
      });
    }
  } catch (error) {
    console.warn('[LingoLens] Could not configure page permissions:', error?.message || error);
  }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1360,
    height: 900,
    minWidth: 1080,
    minHeight: 680,
    show: false,
    backgroundColor: '#f7f4ed',
    autoHideMenuBar: true,
    title: 'LingoLens',
    icon: path.join(ASSETS_ROOT, 'icon.ico'),
    webPreferences: {
      preload: UI_PRELOAD,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  mainWindow.setMenuBarVisibility(false);

  mainWindow.on('resize', setPageBounds);
  mainWindow.on('focus', () => setPageBounds());
  mainWindow.on('closed', () => {
    if (revealWindowTimer) {
      clearTimeout(revealWindowTimer);
      revealWindowTimer = null;
    }
    const remaining = Array.from(tabs.values());
    tabs.clear();
    tabOrder = [];
    activeTabId = null;
    for (const tab of remaining) {
      const webContents = tab.view.webContents;
      if (webContents.isDestroyed()) continue;
      try {
        webContents.close({ waitForBeforeUnload: false });
      } catch {
        try {
          webContents.destroy();
        } catch {
          // The window already destroyed the view.
        }
      }
    }
    mainWindow = null;
  });
  mainWindow.webContents.on('before-input-event', (event, input) => handleShortcut(event, input, activeTab()));
  mainWindow.once('ready-to-show', () => {
    revealMainWindow();
  });

  mainWindow.webContents.on('did-finish-load', () => {
    if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isDestroyed()) return;
    mainWindow.webContents.send('ll:ui-navigation', navigationSnapshot());
  });

  openNewTab(START_URL, { focus: false, focusAddress: false });
  mainWindow.loadFile(RENDERER_INDEX).catch((error) => {
    console.error('[LingoLens] Could not load the app window:', error);
  });
}

function installTestHooks() {
  // These are main-process helpers used by the Playwright suite and by
  // screenshot/QA tooling. They are not exposed to pages or to the renderer.
  globalThis.__lingualens = {
    getState: () => getUiState(),
    getNavigation: () => navigationSnapshot(),
    getPageStatus: () => getPageStatus(),
    navigate: (input) => navigate(input),
    back: () => goBack(),
    forward: () => goForward(),
    reload: () => reloadPage(),
    home: () => goHome(),
    setSettings: (patch) => updateSettings(patch),
    translate: () => translateCurrentPage(),
    restore: () => restoreCurrentPage(),
    dispatch: (message) => dispatchPage(message),
    newTab: async (input) => {
      const result = openNewTab(input || START_URL, { focusAddress: false, focus: false });
      if (!result.ok) return result;
      const tab = tabs.get(result.tabId);
      if (tab?.loadPromise) await tab.loadPromise;
      return result;
    },
    selectTab: (id) => selectTab(id),
    closeTab: (id) => closeTab(id),
    getTabs: () => listTabSnapshots(),
    pageInfo: (expression) => executeInPage(String(expression), 5000),
    inject: () => {
      const tab = activeTab();
      if (!tab) return null;
      tab.injected = false;
      maybeInjectPage(tab);
      return tab.injectionPromise;
    },
    capturePage: async (filePath) => {
      const tab = activeTab();
      if (!tab || tab.view.webContents.isDestroyed()) return { ok: false, error: 'Page view is unavailable.' };
      let lastError = null;
      // capturePage() throws UnknownVizError until Chromium has produced a
      // first frame, which can trail the page's load event slightly. Retry
      // briefly rather than depending on arbitrary sleeps in callers.
      for (let attempt = 0; attempt < 16; attempt += 1) {
        try {
          const image = await tab.view.webContents.capturePage();
          const size = image.getSize();
          if (size.width > 0 && size.height > 0) {
            await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
            await fs.promises.writeFile(filePath, image.toPNG());
            return { ok: true, filePath };
          }
          lastError = new Error('Chromium returned an empty frame.');
        } catch (error) {
          lastError = error;
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      return { ok: false, error: lastError?.message || 'Chromium did not produce a page frame.' };
    },
    getWindow: () => mainWindow,
    getPageView: () => activeTab()?.view || null,
    getSettings: () => ({ ...settings }),
  };
}

async function startApp() {
  Menu.setApplicationMenu(null);
  LL = loadLingoLens();
  settingsPath = path.join(app.getPath('userData'), 'settings.json');
  loadSettings();
  injectionCode = buildInjectionCode();
  translationService = createTranslationService(LL, { mock: MOCK_TRANSLATION });
  ocrService = createOcrService({
    langDir: path.join(ASSETS_ROOT, 'ocr-lang'),
    mangaModelDir: path.join(ASSETS_ROOT, 'ocr-manga'),
    cacheDir: path.join(app.getPath('userData'), 'ocr-cache'),
    userAgent: app.userAgentFallback,
    fetchToken: OCR_FETCH_TOKEN,
  });
  registerBundledPages();
  registerIpc();
  installTestHooks();
  createWindow();
}

if (hasSingleInstanceLock) {
  app.on('second-instance', () => {
    revealMainWindow();
  });

  app.whenReady().then(() => {
    startApp().catch((error) => {
      console.error('[LingoLens] Failed to start:', error);
      app.quit();
    });
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) void startApp();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });
} else {
  app.quit();
}
