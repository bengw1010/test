/* global chrome, LingoLens */
(() => {
  'use strict';

  if (globalThis.__lingualensContentLoaded) return;
  globalThis.__lingualensContentLoaded = true;

  const LL = globalThis.LingoLens;
  if (!LL) return;

  const SETTINGS_KEY = 'lingualensSettings';
  const PAGE_CONCURRENCY = 6;
  const IMAGE_QUEUE_CONCURRENCY = 2;
  const IMAGE_GROUP_CONCURRENCY = 6;
  const PREFETCH_IMAGES = 1;
  const MAX_IMAGES = 80;
  const CANVAS_MIN_WIDTH = 160;
  const CANVAS_MIN_HEIGHT = 120;
  const CANVAS_SCAN_DELAY = 160;
  const MIN_LINE_CONFIDENCE = 30;
  const CJK_NO_SPACE = /[\u3040-\u30ff\u31f0-\u31ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
  const CJK_MATCH = /[\u3040-\u30ff\u31f0-\u31ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g;
  const OVERLAY_ID = '__lingualens_overlay_root__';
  const TOAST_ID = '__lingualens_toast_root__';
  // Image overlays sit inside the original text area without taking over the
  // artwork. Keep the backing opaque so the source text stays covered, but
  // shrink the fitted type and tighten spacing so the words use less room.
  const IMAGE_OVERLAY_FONT_FACTOR = 0.8;
  const IMAGE_OVERLAY_MAX_FONT = 26;
  const FONT_STACK =
    '"Segoe UI", "Helvetica Neue", Arial, "Noto Sans", "Noto Sans Arabic", "Yu Gothic", Meiryo, "Microsoft YaHei", "PingFang SC", "Malgun Gothic", sans-serif';
  const SKIP_TEXT_TAGS = new Set([
    'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'CODE', 'PRE', 'KBD', 'SAMP',
    'TEXTAREA', 'INPUT', 'SELECT', 'OPTION', 'OPTGROUP', 'CANVAS', 'SVG', 'MATH',
    'IFRAME', 'OBJECT', 'EMBED', 'VIDEO', 'AUDIO', 'TITLE', 'META', 'LINK',
    'HEAD', 'BR', 'HR', 'IMG', 'PICTURE', 'SOURCE', 'TRACK',
  ]);

  const state = {
    runId: 0,
    active: false,
    manual: false,
    skipped: false,
    skipMessage: '',
    settings: null,
    effective: null,
    requestedBehavior: null,
    signature: '',
    restored: false,
    page: { total: 0, done: 0, translated: 0, failed: 0 },
    images: createImageCounters(),
    pageQueue: [],
    pagePumping: false,
    pageVisited: new WeakSet(),
    attrVisited: new WeakMap(),
    textRecords: new Map(),
    attrRecords: new Map(),
    imageQueue: [],
    imageWorkers: 0,
    imageProcessing: false,
    imageProgress: null,
    imageRecords: new Map(),
    imageObserver: null,
    imageResizeObserver: null,
    mutationObserver: null,
    refreshTimer: null,
    canvasScanTimer: null,
    overlayRoot: null,
    overlayShadow: null,
    ocrPort: null,
    ocrJobs: new Map(),
    jobCounter: 0,
    autoTimer: null,
    positionFrame: 0,
    toast: {
      host: null,
      el: null,
      textEl: null,
      hideTimer: null,
      finished: false,
    },
  };

  function createImageCounters() {
    return {
      discovered: 0,
      processed: 0,
      translated: 0,
      failed: 0,
      empty: 0,
      seen: new WeakSet(),
      processedSet: new WeakSet(),
      queuedSet: new WeakSet(),
      sources: new WeakMap(),
    };
  }

  /* ------------------------------------------------------------------ */
  /* Small helpers                                                       */
  /* ------------------------------------------------------------------ */

  function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
  }

  function setStyles(element, styles) {
    for (const [key, value] of Object.entries(styles)) {
      element.style[key] = value;
    }
  }

  function createJobId() {
    try {
      if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
    } catch {
      // randomUUID requires a secure context; fall through.
    }
    state.jobCounter += 1;
    return `ll-${Date.now().toString(36)}-${state.jobCounter}-${Math.random()
      .toString(36)
      .slice(2, 8)}`;
  }

  function targetLanguageName(code) {
    return LL.TARGET_LANGUAGES.find((language) => language.code === code)?.name || code;
  }

  function comparableText(text) {
    return String(text || '')
      .toLowerCase()
      .replace(/[’‘]/g, "'")
      .replace(/\s+/g, ' ')
      .replace(/^[\s\p{P}]+|[\s\p{P}]+$/gu, '')
      .trim();
  }

  function hexToRgb(value) {
    const match = /^#([0-9a-f]{6})$/i.exec(String(value || '').trim());
    if (!match) return null;
    const numeric = parseInt(match[1], 16);
    return {
      red: (numeric >> 16) & 255,
      green: (numeric >> 8) & 255,
      blue: numeric & 255,
    };
  }

  function rgbToHex(color) {
    return `#${[color.red, color.green, color.blue]
      .map((value) => clamp(Math.round(value), 0, 255).toString(16).padStart(2, '0'))
      .join('')}`;
  }

  function colorDistance(left, right) {
    const dr = left.red - right.red;
    const dg = left.green - right.green;
    const db = left.blue - right.blue;
    return Math.sqrt(dr * dr + dg * dg + db * db);
  }

  function colorLuminance(color) {
    const channel = (value) => {
      const normalized = value / 255;
      return normalized <= 0.04045
        ? normalized / 12.92
        : ((normalized + 0.055) / 1.055) ** 2.4;
    };
    return 0.2126 * channel(color.red) + 0.7152 * channel(color.green) + 0.0722 * channel(color.blue);
  }

  function foregroundForBackground(color) {
    const luminance = colorLuminance(color);
    const whiteContrast = 1.05 / (luminance + 0.05);
    const dark = { red: 17, green: 20, blue: 24 };
    const darkContrast = (luminance + 0.05) / (colorLuminance(dark) + 0.05);
    return whiteContrast >= darkContrast ? '#ffffff' : '#111418';
  }

  function behaviorOf(settings) {
    return {
      targetLang: settings.targetLang,
      translatePage: settings.translatePage,
      translateImages: settings.translateImages,
      ocrLang: settings.ocrLang,
    };
  }

  function sameBehavior(left, right) {
    return Boolean(
      left &&
        right &&
        left.targetLang === right.targetLang &&
        left.translatePage === right.translatePage &&
        left.translateImages === right.translateImages &&
        left.ocrLang === right.ocrLang,
    );
  }

  function splitWhitespace(value) {
    const core = value.trim();
    if (!core) return null;
    const start = value.indexOf(core);
    return {
      original: value,
      core,
      leading: value.slice(0, start),
      trailing: value.slice(start + core.length),
    };
  }

  function isTranslatableText(text) {
    return /[\p{L}]/u.test(text);
  }

  function getDeclaredLocale() {
    const candidates = [
      document.documentElement?.getAttribute('lang'),
      document.documentElement?.getAttribute('xml:lang'),
      document.body?.getAttribute('lang'),
    ];
    for (const candidate of candidates) {
      if (candidate && candidate.trim().length >= 2) return candidate.trim();
    }
    const meta = document.querySelector('meta[http-equiv="content-language" i]');
    if (meta?.content) {
      const first = meta.content.split(',')[0].trim();
      if (first.length >= 2) return first;
    }
    const ogLocale = document.querySelector('meta[property="og:locale"]');
    if (ogLocale?.content) {
      const first = ogLocale.content.split(',')[0].trim();
      if (first.length >= 2) return first;
    }
    return '';
  }

  // Cheap page-level language sample used only when a page declares no locale.
  // Weighted title/headings/alt text plus a short body excerpt handle raw manga
  // and gallery pages that omit lang attributes without an extra OCR pass.
  function collectOcrLanguageSamples() {
    const samples = [];
    const seen = new Set();
    const add = (value, weight) => {
      const text = String(value || '').replace(/\s+/g, ' ').trim().slice(0, 320);
      if (!text || seen.has(text)) return;
      seen.add(text);
      samples.push({ text, weight });
    };

    add(document.title, 5);
    add(document.querySelector('meta[property="og:title"]')?.content, 4);
    add(document.querySelector('meta[name="description"]')?.content, 3);
    const headings = document.querySelectorAll('h1, h2, h3');
    for (let index = 0; index < Math.min(headings.length, 14); index += 1) {
      add(headings[index]?.textContent, 3);
    }
    for (let index = 0; index < Math.min(document.images.length, 30); index += 1) {
      add(document.images[index]?.alt, 1);
    }
    const bodyText = document.body?.innerText || '';
    if (bodyText) add(bodyText.slice(0, 2400), 1);
    return samples;
  }

  function resolveOcrLanguage(settings, declaredLocale) {
    if (settings.ocrLang !== 'auto') return settings.ocrLang;
    const declaredOcr = LL.tessForLocale(declaredLocale);
    if (declaredOcr) return declaredOcr;
    return LL.detectOcrLanguage({
      declaredLocale,
      url: location.href,
      samples: collectOcrLanguageSamples(),
    }) || 'eng';
  }

  function arrayBufferToBase64(buffer) {
    const bytes = new Uint8Array(buffer);
    const chunk = 0x8000;
    let binary = '';
    for (let index = 0; index < bytes.length; index += chunk) {
      binary += String.fromCharCode.apply(null, bytes.subarray(index, index + chunk));
    }
    return btoa(binary);
  }

  async function blobToDataUrl(blob) {
    return `data:${blob.type || 'image/jpeg'};base64,${arrayBufferToBase64(await blob.arrayBuffer())}`;
  }

  /* ------------------------------------------------------------------ */
  /* Translation requests                                                */
  /* ------------------------------------------------------------------ */

  async function translateCore(text, targetLang, sourceLang, context) {
    let response;
    try {
      response = await chrome.runtime.sendMessage({
        type: 'lingualens:translate',
        text,
        targetLang,
        ...(sourceLang ? { sourceLang } : {}),
        ...(context ? { context } : {}),
      });
    } catch (error) {
      throw new Error(error?.message || 'Translation connection failed');
    }
    if (!response?.ok) throw new Error(response?.error || 'Translation failed');
    return response.text;
  }

  /* ------------------------------------------------------------------ */
  /* Page text                                                           */
  /* ------------------------------------------------------------------ */

  function shouldSkipSubtree(element) {
    if (!element) return false;
    if (SKIP_TEXT_TAGS.has(element.tagName)) return true;
    if (element.getAttribute('translate') === 'no') return true;
    if (element.classList?.contains('notranslate')) return true;
    if (element.isContentEditable) return true;
    if (element.getAttribute('contenteditable') === '' || element.getAttribute('contenteditable') === 'true') return true;
    return false;
  }

  function insideSkippedAncestor(element) {
    if (!element) return true;
    if (element.closest('script, style, noscript, template, code, pre, kbd, samp, textarea, select, option, svg, math, canvas, iframe, object, embed, video, audio, [translate="no"], .notranslate')) {
      return true;
    }
    if (element.closest('[contenteditable=""], [contenteditable="true"]')) return true;
    return false;
  }

  function collectPageTasks() {
    const tasks = [];
    if (!document.body) return tasks;

    const rootDocument = document.documentElement;
    if (
      rootDocument?.getAttribute('translate') === 'no' ||
      rootDocument?.classList?.contains('notranslate') ||
      document.body.getAttribute('translate') === 'no' ||
      document.body.classList?.contains('notranslate') ||
      document.body.isContentEditable
    ) {
      return tasks;
    }

    const walker = document.createTreeWalker(
      document.body,
      NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
      {
        acceptNode(node) {
          if (node.nodeType === Node.ELEMENT_NODE) {
            return shouldSkipSubtree(node) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP;
          }
          return NodeFilter.FILTER_ACCEPT;
        },
      },
    );

    let node;
    while ((node = walker.nextNode())) {
      if (node.nodeType !== Node.TEXT_NODE) continue;
      if (state.pageVisited.has(node)) continue;
      const value = node.nodeValue || '';
      const parts = splitWhitespace(value);
      if (!parts) continue;
      if (!isTranslatableText(parts.core)) continue;
      if (parts.core.length > 60_000) continue;
      state.pageVisited.add(node);
      tasks.push({
        kind: 'text',
        node,
        ...parts,
      });
    }

    const attributeSelector =
      'input[type="submit"][value], input[type="button"][value], input[type="reset"][value], input[placeholder], textarea[placeholder]';
    for (const element of document.body.querySelectorAll(attributeSelector)) {
      if (insideSkippedAncestor(element)) continue;
      const attributeNames = [];
      if (element.hasAttribute('placeholder')) attributeNames.push('placeholder');
      if (element.hasAttribute('value') && element.tagName === 'INPUT') {
        const type = (element.getAttribute('type') || '').toLowerCase();
        if (type === 'submit' || type === 'button' || type === 'reset') {
          attributeNames.push('value');
        }
      }
      if (!attributeNames.length) continue;
      let seen = state.attrVisited.get(element);
      for (const attributeName of attributeNames) {
        if (seen?.has(attributeName)) continue;
        const original = element.getAttribute(attributeName) || '';
        const parts = splitWhitespace(original);
        if (!parts) continue;
        if (!isTranslatableText(parts.core)) continue;
        if (parts.core.length > 4000) continue;
        if (!seen) {
          seen = new Set();
          state.attrVisited.set(element, seen);
        }
        seen.add(attributeName);
        tasks.push({
          kind: 'attr',
          element,
          attributeName,
          ...parts,
        });
      }
    }

    return tasks;
  }

  function enqueuePageTasks(tasks, runId) {
    if (runId !== state.runId || !tasks.length) return;
    state.page.total += tasks.length;
    state.pageQueue.push(...tasks);
    pumpPageTasks(runId);
  }

  async function processPageTask(task, runId) {
    const pageLocale = getDeclaredLocale();
    const sourceLanguage = LL.isoForOcr(LL.tessForLocale(pageLocale));
    const result = await translateCore(
      task.core,
      state.settings.targetLang,
      sourceLanguage,
    );
    if (runId !== state.runId) return;
    const translatedCore = String(result || '').trim();
    if (!translatedCore) return;
    if (comparableText(translatedCore) === comparableText(task.core)) return;
    const newValue = task.leading + translatedCore + task.trailing;

    if (task.kind === 'text') {
      if (!task.node.isConnected || task.node.nodeValue !== task.original) return;
      task.node.nodeValue = newValue;
      state.textRecords.set(task.node, {
        original: task.original,
        translated: newValue,
      });
      state.page.translated += 1;
    } else {
      if (!task.element.isConnected || task.element.getAttribute(task.attributeName) !== task.original) return;
      task.element.setAttribute(task.attributeName, newValue);
      let records = state.attrRecords.get(task.element);
      if (!records) {
        records = new Map();
        state.attrRecords.set(task.element, records);
      }
      records.set(task.attributeName, {
        original: task.original,
        translated: newValue,
      });
      state.page.translated += 1;
    }
  }

  function pumpPageTasks(runId) {
    if (state.pagePumping || runId !== state.runId) return;
    state.pagePumping = true;

    const worker = async () => {
      while (runId === state.runId) {
        const task = state.pageQueue.shift();
        if (!task) break;
        try {
          await processPageTask(task, runId);
        } catch (error) {
          if (runId === state.runId) state.page.failed += 1;
        } finally {
          if (runId === state.runId) {
            state.page.done += 1;
            updateUi();
          }
        }
      }
    };

    Promise.all(Array.from({ length: PAGE_CONCURRENCY }, () => worker())).finally(() => {
      if (runId !== state.runId) return;
      state.pagePumping = false;
      if (state.pageQueue.length) {
        pumpPageTasks(runId);
      } else {
        updateUi();
      }
    });
  }

  function restorePageText() {
    for (const [node, record] of state.textRecords) {
      if (node.isConnected && node.nodeValue === record.translated) {
        node.nodeValue = record.original;
      }
    }
    for (const [element, records] of state.attrRecords) {
      if (!element.isConnected) continue;
      for (const [attributeName, record] of records) {
        if (element.getAttribute(attributeName) === record.translated) {
          element.setAttribute(attributeName, record.original);
        }
      }
    }
    state.textRecords = new Map();
    state.attrRecords = new Map();
  }

  /* ------------------------------------------------------------------ */
  /* Image OCR connection                                                */
  /* ------------------------------------------------------------------ */

  function handleOcrPortMessage(message) {
    if (!message || typeof message.jobId !== 'string') return;
    const job = state.ocrJobs.get(message.jobId);
    if (!job) return;
    if (message.type === 'ocrProgress') {
      job.onProgress?.(message);
    } else if (message.type === 'ocrResult') {
      state.ocrJobs.delete(message.jobId);
      job.resolve(message);
    } else if (message.type === 'ocrError') {
      state.ocrJobs.delete(message.jobId);
      const error = new Error(message.message || 'Text recognition failed');
      error.code = message.code || 'OCR_FAILED';
      job.reject(error);
    }
  }

  function ensureOcrPort() {
    if (state.ocrPort) return state.ocrPort;
    try {
      const port = chrome.runtime.connect({ name: 'lingualens-page' });
      state.ocrPort = port;
      port.onMessage.addListener(handleOcrPortMessage);
      port.onDisconnect.addListener(() => {
        if (state.ocrPort === port) state.ocrPort = null;
        const error = new Error('The image reader connection closed');
        error.code = 'OCR_PORT_CLOSED';
        for (const job of state.ocrJobs.values()) job.reject(error);
        state.ocrJobs.clear();
      });
      return port;
    } catch {
      return null;
    }
  }

  function requestOcrJob(payload, runId) {
    return new Promise((resolve, reject) => {
      const port = ensureOcrPort();
      if (!port) {
        const error = new Error('The image reader is unavailable');
        error.code = 'OCR_PORT_UNAVAILABLE';
        reject(error);
        return;
      }
      const jobId = createJobId();
      state.ocrJobs.set(jobId, {
        resolve,
        reject,
        onProgress(message) {
          if (runId !== state.runId) return;
          state.imageProgress = {
            status: typeof message.status === 'string' ? message.status : '',
            progress: Number.isFinite(message.progress) ? message.progress : 0,
          };
          updateUi();
        },
      });
      try {
        port.postMessage({ ...payload, jobId });
      } catch (error) {
        state.ocrJobs.delete(jobId);
        reject(error);
      }
    });
  }

  function requestOcrFromUrl(url, lang, runId) {
    return requestOcrJob({ type: 'ocrUrl', url, lang, pageUrl: location.href }, runId);
  }

  function requestOcrFromData(image, width, height, lang, runId) {
    return requestOcrJob({ type: 'ocrData', image, width, height, lang }, runId);
  }

  function requestOcrFromCapture(rect, viewport, lang, runId) {
    return requestOcrJob({ type: 'ocrCapture', rect, viewport, lang }, runId);
  }

  async function prepareImageInPage(img) {
    const naturalWidth = img.naturalWidth;
    const naturalHeight = img.naturalHeight;
    if (!naturalWidth || !naturalHeight) return null;
    const longest = Math.max(naturalWidth, naturalHeight);
    let scale = 1;
    if (longest > 2000) scale = 2000 / longest;
    else if (longest < 900) scale = Math.min(2, 900 / longest);
    const width = Math.max(1, Math.round(naturalWidth * scale));
    const height = Math.max(1, Math.round(naturalHeight * scale));
    try {
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext('2d');
      if (!context) return null;
      context.fillStyle = '#ffffff';
      context.fillRect(0, 0, width, height);
      context.drawImage(img, 0, 0, width, height);
      const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.9));
      if (!blob) return null;
      const dataUrl = await blobToDataUrl(blob);
      if (dataUrl.length > 12 * 1024 * 1024) return null;
      return { dataUrl, width, height };
    } catch {
      // A cross-origin image without CORS access taints the canvas.
      return null;
    }
  }

  /* ------------------------------------------------------------------ */
  /* Image overlays                                                      */
  /* ------------------------------------------------------------------ */

  function isAxisAligned(element) {
    const transform = getComputedStyle(element).transform;
    if (!transform || transform === 'none') return true;
    try {
      if (transform.startsWith('matrix(')) {
        const values = transform.slice(7, -1).split(',').map(Number);
        return Math.abs(values[1]) < 0.001 && Math.abs(values[2]) < 0.001;
      }
      if (transform.startsWith('matrix3d(')) {
        const values = transform.slice(9, -1).split(',').map(Number);
        return (
          Math.abs(values[1]) < 0.001 &&
          Math.abs(values[4]) < 0.001 &&
          Math.abs(values[2]) < 0.001 &&
          Math.abs(values[6]) < 0.001
        );
      }
    } catch {
      return false;
    }
    return false;
  }

  function ensureOverlayRoot() {
    if (state.overlayRoot?.isConnected) return state.overlayRoot;
    const previous = document.getElementById(OVERLAY_ID);
    if (previous) previous.remove();
    const host = document.createElement('div');
    host.id = OVERLAY_ID;
    host.setAttribute('data-lingualens', 'overlay-root');
    host.setAttribute('aria-hidden', 'true');
    host.style.cssText =
      'all: initial !important; position: absolute !important; top: 0 !important; left: 0 !important; ' +
      'width: 0 !important; height: 0 !important; margin: 0 !important; padding: 0 !important; ' +
      'border: 0 !important; overflow: visible !important; pointer-events: none !important; ' +
      'display: block !important; visibility: visible !important; opacity: 1 !important; ' +
      'transform: none !important; z-index: 2147483000 !important;';
    const shadow = host.attachShadow({ mode: 'open' });
    (document.documentElement || document.body).appendChild(host);
    state.overlayRoot = host;
    state.overlayShadow = shadow;
    return host;
  }

  function themeFor(item) {
    const overlayStyle = state.settings?.overlayStyle || 'blend';
    if (overlayStyle === 'dark') return { background: '#0f1a17', foreground: '#f7f3e8' };
    if (overlayStyle === 'light') return { background: '#fff7e6', foreground: '#14211b' };
    const appearance = item.appearance;
    if (
      appearance &&
      /^#[0-9a-f]{6}$/i.test(appearance.background || '') &&
      /^#[0-9a-f]{6}$/i.test(appearance.foreground || '')
    ) {
      return { background: appearance.background, foreground: appearance.foreground };
    }
    return { background: '#101820', foreground: '#ffffff' };
  }

  function applyBoxTheme(item) {
    const theme = themeFor(item);
    item.box.style.backgroundColor = theme.background;
    item.box.style.color = theme.foreground;
  }

  function applyAllOverlayThemes() {
    for (const record of state.imageRecords.values()) {
      for (const item of record.boxes) applyBoxTheme(item);
    }
  }

  function parseObjectPositionOffset(token, freeSpace) {
    if (!token) return freeSpace * 0.5;
    const lower = token.toLowerCase();
    if (lower === 'center') return freeSpace * 0.5;
    if (lower === 'left' || lower === 'top') return 0;
    if (lower === 'right' || lower === 'bottom') return freeSpace;
    if (lower.endsWith('%')) {
      const value = parseFloat(lower);
      return Number.isFinite(value) ? (freeSpace * value) / 100 : freeSpace * 0.5;
    }
    if (lower.endsWith('px')) {
      const value = parseFloat(lower);
      return Number.isFinite(value) ? value : freeSpace * 0.5;
    }
    const numeric = parseFloat(lower);
    return Number.isFinite(numeric) ? numeric : freeSpace * 0.5;
  }

  function getElementContentBox(element) {
    if (!element?.isConnected) return null;
    const style = getComputedStyle(element);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) {
      return null;
    }
    const rect = element.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const offsetWidth = element.offsetWidth;
    const offsetHeight = element.offsetHeight;
    if (!offsetWidth || !offsetHeight) return null;
    const scaleX = rect.width / offsetWidth;
    const scaleY = rect.height / offsetHeight;
    const px = (value) => parseFloat(value) || 0;
    const contentCssWidth = element.clientWidth - px(style.paddingLeft) - px(style.paddingRight);
    const contentCssHeight = element.clientHeight - px(style.paddingTop) - px(style.paddingBottom);
    if (contentCssWidth <= 0 || contentCssHeight <= 0) return null;
    return {
      style,
      scaleX,
      scaleY,
      left: rect.left + (px(style.borderLeftWidth) + px(style.paddingLeft)) * scaleX,
      top: rect.top + (px(style.borderTopWidth) + px(style.paddingTop)) * scaleY,
      width: contentCssWidth * scaleX,
      height: contentCssHeight * scaleY,
    };
  }

  function computeImageGeometry(img) {
    const box = getElementContentBox(img);
    if (!box) return null;
    if (img instanceof HTMLCanvasElement) {
      return {
        layer: {
          left: box.left + window.scrollX,
          top: box.top + window.scrollY,
          width: box.width,
          height: box.height,
        },
        scene: {
          left: 0,
          top: 0,
          width: box.width,
          height: box.height,
        },
        layoutKey: `canvas|${box.width.toFixed(2)}x${box.height.toFixed(2)}`,
      };
    }
    const { style, scaleX, scaleY, width: contentWidth, height: contentHeight } = box;
    const naturalWidth = img.naturalWidth;
    const naturalHeight = img.naturalHeight;
    if (!naturalWidth || !naturalHeight) return null;

    const fit = style.objectFit || 'fill';
    let drawnWidth;
    let drawnHeight;
    if (fit === 'contain') {
      const scale = Math.min(contentWidth / naturalWidth, contentHeight / naturalHeight);
      drawnWidth = naturalWidth * scale;
      drawnHeight = naturalHeight * scale;
    } else if (fit === 'cover') {
      const scale = Math.max(contentWidth / naturalWidth, contentHeight / naturalHeight);
      drawnWidth = naturalWidth * scale;
      drawnHeight = naturalHeight * scale;
    } else if (fit === 'none') {
      drawnWidth = naturalWidth * scaleX;
      drawnHeight = naturalHeight * scaleY;
    } else if (fit === 'scale-down') {
      const scale = Math.min(1, contentWidth / naturalWidth, contentHeight / naturalHeight);
      drawnWidth = naturalWidth * scale;
      drawnHeight = naturalHeight * scale;
    } else {
      drawnWidth = contentWidth;
      drawnHeight = contentHeight;
    }
    if (!(drawnWidth > 0) || !(drawnHeight > 0)) return null;

    const tokens = (style.objectPosition || '50% 50%').trim().split(/\s+/).filter(Boolean);
    let xToken = '50%';
    let yToken = '50%';
    if (tokens.length >= 2) {
      if (/^(top|bottom)$/i.test(tokens[0]) && /^(left|right)$/i.test(tokens[1])) {
        yToken = tokens[0];
        xToken = tokens[1];
      } else {
        xToken = tokens[0];
        yToken = tokens[1];
      }
    } else if (tokens.length === 1) {
      if (/^(top|bottom)$/i.test(tokens[0])) yToken = tokens[0];
      else xToken = tokens[0];
    }
    const offsetX = parseObjectPositionOffset(xToken, contentWidth - drawnWidth);
    const offsetY = parseObjectPositionOffset(yToken, contentHeight - drawnHeight);

    return {
      layer: {
        left: box.left + window.scrollX,
        top: box.top + window.scrollY,
        width: contentWidth,
        height: contentHeight,
      },
      scene: {
        left: offsetX,
        top: offsetY,
        width: drawnWidth,
        height: drawnHeight,
      },
      layoutKey: `${contentWidth.toFixed(2)}x${contentHeight.toFixed(2)}|${drawnWidth.toFixed(2)}x${drawnHeight.toFixed(2)}`,
    };
  }

  function fitBox(box, textElement) {
    textElement.style.transform = 'none';
    textElement.style.fontSize = '';
    const boxWidth = box.clientWidth;
    const boxHeight = box.clientHeight;
    if (!boxWidth || !boxHeight) return;
    box.style.borderRadius = `${clamp(boxHeight * 0.08, 2, 6).toFixed(1)}px`;

    const isCjk = CJK_NO_SPACE.test(textElement.textContent || '');
    // CJK glyphs need a slightly taller line box to stay legible at small sizes.
    textElement.style.lineHeight = isCjk ? '1.12' : '1.02';
    const minFont = 6;
    const maxFont = clamp(
      boxHeight * IMAGE_OVERLAY_FONT_FACTOR,
      minFont,
      IMAGE_OVERLAY_MAX_FONT,
    );
    const fitsAt = (size) => {
      textElement.style.fontSize = `${size}px`;
      return (
        textElement.scrollWidth <= boxWidth + 1 &&
        textElement.scrollHeight <= boxHeight + 1
      );
    };

    // Fit the largest readable font instead of stepping down by a fixed scale.
    // Binary search is monotonic for wrapped text and needs far fewer reflows.
    if (fitsAt(maxFont)) return;
    if (!fitsAt(minFont)) {
      const neededWidth = Math.max(1, textElement.scrollWidth);
      const neededHeight = Math.max(1, textElement.scrollHeight);
      const scale = Math.min(1, boxWidth / neededWidth, boxHeight / neededHeight);
      if (scale < 1) textElement.style.transform = `scale(${scale})`;
      return;
    }
    let low = minFont;
    let high = maxFont;
    while (high - low > 0.25) {
      const middle = (low + high) / 2;
      if (fitsAt(middle)) low = middle;
      else high = middle;
    }
    textElement.style.fontSize = `${Math.floor(low * 4) / 4}px`;
  }

  function fitImageBoxes(record) {
    for (const item of record.boxes) {
      fitBox(item.box, item.textElement);
    }
  }

  function positionImageRecord(record) {
    if (!record.img.isConnected) {
      removeImageRecord(record.img);
      return;
    }
    const geometry = computeImageGeometry(record.img);
    if (!geometry) {
      record.layer.style.display = 'none';
      record.lastLayoutKey = '';
      return;
    }
    record.layer.style.display = 'block';
    setStyles(record.layer, {
      left: `${geometry.layer.left}px`,
      top: `${geometry.layer.top}px`,
      width: `${geometry.layer.width}px`,
      height: `${geometry.layer.height}px`,
    });
    setStyles(record.scene, {
      left: `${geometry.scene.left}px`,
      top: `${geometry.scene.top}px`,
      width: `${geometry.scene.width}px`,
      height: `${geometry.scene.height}px`,
    });
    if (record.lastLayoutKey !== geometry.layoutKey) {
      record.lastLayoutKey = geometry.layoutKey;
      requestAnimationFrame(() => {
        if (record.img.isConnected) fitImageBoxes(record);
      });
    }
  }

  function createImageBox(line) {
    const direction = LL.isRtlTarget(state.settings.targetLang) ? 'rtl' : 'ltr';
    const box = document.createElement('div');
    box.className = 'll-box';
    box.setAttribute('data-ll-block', '');
    setStyles(box, {
      position: 'absolute',
      left: `${line.x0 * 100}%`,
      top: `${line.y0 * 100}%`,
      width: `${Math.max(0.001, line.x1 - line.x0) * 100}%`,
      height: `${Math.max(0.001, line.y1 - line.y0) * 100}%`,
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      boxSizing: 'border-box',
      overflow: 'hidden',
      margin: '0',
      padding: '0 0.05em',
      border: '0',
      borderRadius: '3px',
      background: '#101820',
      color: '#ffffff',
      fontFamily: FONT_STACK,
      fontWeight: '600',
      fontStyle: 'normal',
      lineHeight: '1.02',
      letterSpacing: '0',
      textAlign: 'center',
      textTransform: 'none',
      textDecoration: 'none',
      textShadow: 'none',
      whiteSpace: 'normal',
      direction,
      unicodeBidi: 'isolate',
      pointerEvents: 'none',
    });
    const textElement = document.createElement('span');
    textElement.className = 'll-text';
    textElement.textContent = line.translation;
    setStyles(textElement, {
      display: 'block',
      width: '100%',
      minWidth: '0',
      maxWidth: '100%',
      overflow: 'hidden',
      whiteSpace: 'normal',
      // Keep Latin words intact so fitted text does not split "ramen" or
      // "sábado" across lines. CJK still wraps naturally between glyphs.
      overflowWrap: 'normal',
      wordBreak: 'normal',
      lineHeight: '1.02',
      fontWeight: 'inherit',
      fontStyle: 'inherit',
      fontFamily: 'inherit',
      fontSize: '12px',
      textAlign: 'center',
      transformOrigin: 'center center',
    });
    box.appendChild(textElement);
    return {
      box,
      textElement,
      appearance: line.appearance || null,
    };
  }

  function appendImageBox(record, line) {
    const item = createImageBox(line);
    record.scene.appendChild(item.box);
    record.boxes.push(item);
    applyBoxTheme(item);
    return item;
  }

  function createImageRecord(img, lines) {
    ensureOverlayRoot();
    const shadow = state.overlayShadow;
    if (!shadow) return null;
    const layer = document.createElement('div');
    layer.className = 'll-layer';
    layer.setAttribute('aria-hidden', 'true');
    setStyles(layer, {
      position: 'absolute',
      overflow: 'hidden',
      display: 'block',
      boxSizing: 'border-box',
      margin: '0',
      padding: '0',
      border: '0',
      background: 'transparent',
      pointerEvents: 'none',
    });
    const scene = document.createElement('div');
    scene.className = 'll-scene';
    setStyles(scene, {
      position: 'absolute',
      display: 'block',
      pointerEvents: 'none',
    });

    const record = {
      img,
      layer,
      scene,
      boxes: [],
      lastLayoutKey: '',
    };
    for (const line of lines) appendImageBox(record, line);

    layer.appendChild(scene);
    shadow.appendChild(layer);
    state.imageRecords.set(img, record);
    if (state.imageResizeObserver) state.imageResizeObserver.observe(img);
    positionImageRecord(record);
    // If layout is not available until the next frame, this gives fitting a
    // second chance without blocking the OCR queue.
    requestAnimationFrame(() => {
      if (record.img.isConnected && state.imageRecords.get(img) === record) {
        positionImageRecord(record);
        fitImageBoxes(record);
      }
    });
    return record;
  }

  function removeImageRecord(img) {
    const record = state.imageRecords.get(img);
    if (!record) return;
    record.layer.remove();
    state.imageRecords.delete(img);
    state.imageResizeObserver?.unobserve(img);
  }

  function schedulePositionAll() {
    if (state.positionFrame) return;
    state.positionFrame = requestAnimationFrame(() => {
      state.positionFrame = 0;
      for (const record of [...state.imageRecords.values()]) positionImageRecord(record);
    });
  }

  /* ------------------------------------------------------------------ */
  /* Image scanning and processing                                       */
  /* ------------------------------------------------------------------ */

  function isCandidateImage(img) {
    if (!(img instanceof HTMLImageElement)) return false;
    const source = img.currentSrc || img.src;
    if (!source) return false;
    if (source.startsWith('chrome-extension:') || source.startsWith('chrome:')) return false;
    if (source.startsWith('data:image/svg')) return false;
    if (img.closest('svg, math, [translate="no"], .notranslate')) return false;
    const style = getComputedStyle(img);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) {
      return false;
    }
    if (!img.complete) return false;
    if (img.naturalWidth < 90 || img.naturalHeight < 28) return false;
    const rect = img.getBoundingClientRect();
    if (rect.width < 64 || rect.height < 24) return false;
    if (!isAxisAligned(img)) return false;
    return true;
  }

  function isEligibleImage(img) {
    if (state.images.seen.has(img)) return false;
    if (state.imageRecords.has(img) || state.images.processedSet.has(img) || state.images.queuedSet.has(img)) {
      return false;
    }
    return isCandidateImage(img);
  }

  function getCanvasCaptureRequest(canvas) {
    if (document.visibilityState !== 'visible') return null;
    const box = getElementContentBox(canvas);
    if (!box) return null;
    const viewWidth = document.documentElement?.clientWidth || window.innerWidth;
    const viewHeight = document.documentElement?.clientHeight || window.innerHeight;
    const tolerance = 1;
    if (
      box.left < -tolerance ||
      box.top < -tolerance ||
      box.left + box.width > viewWidth + tolerance ||
      box.top + box.height > viewHeight + tolerance
    ) {
      return null;
    }
    return {
      rect: { x: box.left, y: box.top, width: box.width, height: box.height },
      viewport: { width: window.innerWidth || viewWidth, height: window.innerHeight || viewHeight },
    };
  }

  function isCandidateCanvas(canvas) {
    if (!(canvas instanceof HTMLCanvasElement)) return false;
    if (canvas.width < CANVAS_MIN_WIDTH || canvas.height < CANVAS_MIN_HEIGHT) return false;
    if (canvas.closest('svg, math, [translate="no"], .notranslate')) return false;
    const style = getComputedStyle(canvas);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) {
      return false;
    }
    if (!isAxisAligned(canvas)) return false;
    const capture = getCanvasCaptureRequest(canvas);
    if (!capture) return false;
    return capture.rect.width >= CANVAS_MIN_WIDTH && capture.rect.height >= CANVAS_MIN_HEIGHT;
  }

  function isEligibleCanvas(canvas) {
    if (state.images.seen.has(canvas)) return false;
    if (state.imageRecords.has(canvas) || state.images.processedSet.has(canvas) || state.images.queuedSet.has(canvas)) {
      return false;
    }
    return isCandidateCanvas(canvas);
  }

  function isPrefetchableImage(img) {
    return state.images.seen.has(img) && img.naturalHeight >= 600 && isCandidateImage(img);
  }

  function setupImageObservers(runId) {
    if (!state.imageResizeObserver && 'ResizeObserver' in window) {
      state.imageResizeObserver = new ResizeObserver((entries) => {
        for (const entry of entries) {
          const record = state.imageRecords.get(entry.target);
          if (record) positionImageRecord(record);
        }
      });
    }
    if (!state.imageObserver && 'IntersectionObserver' in window) {
      state.imageObserver = new IntersectionObserver(
        (entries) => {
          if (runId !== state.runId) return;
          for (const entry of entries) {
            if (!entry.isIntersecting) continue;
            const img = entry.target;
            state.imageObserver?.unobserve(img);
            queueImage(img, runId);
            prefetchNextImage(img, runId);
          }
        },
        { rootMargin: '600px 0px', threshold: 0.01 },
      );
    }
  }

  function scanImages(runId) {
    if (runId !== state.runId || !state.effective?.translateImages) return;
    for (const img of Array.from(document.images)) {
      if (state.images.discovered >= MAX_IMAGES) break;
      if (!isEligibleImage(img)) continue;
      state.images.seen.add(img);
      state.images.sources.set(img, img.currentSrc || img.src);
      state.images.discovered += 1;
      if (state.imageObserver) state.imageObserver.observe(img);
      else queueImage(img, runId);
    }
  }

  function scanCanvases(runId) {
    if (runId !== state.runId || !state.effective?.translateImages) return;
    if (document.visibilityState !== 'visible') return;
    for (const canvas of document.querySelectorAll('canvas')) {
      if (state.images.discovered >= MAX_IMAGES) break;
      if (!isEligibleCanvas(canvas)) continue;
      state.images.seen.add(canvas);
      state.images.sources.set(canvas, 'canvas');
      state.images.discovered += 1;
      queueImage(canvas, runId);
    }
  }

  function scheduleCanvasScan(runId) {
    if (runId !== state.runId || !state.active || !state.effective?.translateImages) return;
    if (state.canvasScanTimer) return;
    state.canvasScanTimer = setTimeout(() => {
      state.canvasScanTimer = null;
      if (runId !== state.runId) return;
      scanCanvases(runId);
    }, CANVAS_SCAN_DELAY);
  }

  function queueImage(img, runId) {
    if (runId !== state.runId || !state.effective?.translateImages) return false;
    if (!img.isConnected) return false;
    if (
      state.images.queuedSet.has(img) ||
      state.images.processedSet.has(img) ||
      state.imageRecords.has(img)
    ) {
      return false;
    }
    state.images.queuedSet.add(img);
    state.imageQueue.push(img);
    kickImageQueue(runId);
    updateUi();
    return true;
  }

  function prefetchNextImage(img, runId) {
    if (runId !== state.runId || !state.effective?.translateImages) return;
    const images = Array.from(document.images);
    const index = images.indexOf(img);
    if (index < 0) return;
    let prefetched = 0;
    for (let i = index + 1; i < images.length && prefetched < PREFETCH_IMAGES; i += 1) {
      const candidate = images[i];
      if (!isPrefetchableImage(candidate)) continue;
      // Stop at the first image already ahead in the queue/pipeline; do not
      // keep chasing further images just because that one is already queued.
      if (!queueImage(candidate, runId)) return;
      prefetched += 1;
    }
  }

  function kickImageQueue(runId) {
    if (runId !== state.runId) return;
    while (state.imageWorkers < IMAGE_QUEUE_CONCURRENCY && state.imageQueue.length) {
      const img = state.imageQueue.shift();
      if (!img) break;
      state.imageWorkers += 1;
      state.imageProcessing = true;
      (async () => {
        try {
          await processImage(img, runId);
        } catch (error) {
          console.warn('[LingoLens] Image translation skipped:', error?.message || error);
        } finally {
          if (runId === state.runId) {
            state.imageWorkers = Math.max(0, state.imageWorkers - 1);
            if (state.imageWorkers === 0 && state.imageQueue.length === 0) {
              state.imageProcessing = false;
              state.imageProgress = null;
            }
            if (state.imageQueue.length) kickImageQueue(runId);
            updateUi();
          }
        }
      })();
    }
    if (state.imageWorkers === 0 && state.imageQueue.length === 0) {
      state.imageProcessing = false;
    }
    updateUi();
  }

  function repairOcrText(value) {
    const text = String(value || '').replace(/\s+/g, ' ').trim();
    const latinLetters = (text.match(/[A-Za-z]/g) || []).length;
    if (latinLetters < 2) return text;
    return text.replace(/(^|\s)\|(?=\s|$)/g, '$1I');
  }

  function finishOcrText(lines) {
    let text = '';
    for (const line of lines) {
      const part = String(line.text || '').trim();
      if (!part) continue;
      if (!text) {
        text = part;
        continue;
      }
      const previous = text[text.length - 1];
      const next = part[0];
      text += CJK_NO_SPACE.test(previous) || CJK_NO_SPACE.test(next) ? part : ` ${part}`;
    }
    return text.replace(/\s+/g, ' ').trim();
  }

  function normalizeOcrLines(lines, width, height) {
    const imageWidth = Number(width);
    const imageHeight = Number(height);
    if (!(imageWidth > 0) || !(imageHeight > 0)) return [];
    const output = [];
    for (const line of Array.isArray(lines) ? lines : []) {
      if (!line || !line.bbox) continue;
      const text = repairOcrText(line.text);
      if (!text) continue;
      const letterCount = (text.match(/\p{L}/gu) || []).length;
      if (letterCount < 2 && !CJK_NO_SPACE.test(text)) continue;
      if (!Number.isFinite(line.confidence) || line.confidence < MIN_LINE_CONFIDENCE) continue;
      const bbox = line.bbox;
      const rawX0 = Number(bbox.x0);
      const rawY0 = Number(bbox.y0);
      const rawX1 = Number(bbox.x1);
      const rawY1 = Number(bbox.y1);
      if (![rawX0, rawY0, rawX1, rawY1].every(Number.isFinite)) continue;
      const x0 = clamp(Math.min(rawX0, rawX1), 0, imageWidth);
      const y0 = clamp(Math.min(rawY0, rawY1), 0, imageHeight);
      const x1 = clamp(Math.max(rawX0, rawX1), 0, imageWidth);
      const y1 = clamp(Math.max(rawY0, rawY1), 0, imageHeight);
      if (x1 - x0 < 4 || y1 - y0 < 6) continue;
      const lineHeight = y1 - y0;
      const padX = Math.max(2, Math.min(10, lineHeight * 0.1));
      const padY = Math.max(1, Math.min(6, lineHeight * 0.08));
      const px0 = Math.max(0, x0 - padX);
      const py0 = Math.max(0, y0 - padY);
      const px1 = Math.min(imageWidth, x1 + padX);
      const py1 = Math.min(imageHeight, y1 + padY);
      output.push({
        text,
        confidence: line.confidence,
        x0: px0 / imageWidth,
        y0: py0 / imageHeight,
        x1: px1 / imageWidth,
        y1: py1 / imageHeight,
        appearance: line.appearance || null,
      });
    }
    return output;
  }

  function groupOcrLines(lines, width, height) {
    const imageWidth = Number(width);
    const imageHeight = Number(height);
    if (!(imageWidth > 0) || !(imageHeight > 0)) return [];
    const candidates = [];
    for (const line of Array.isArray(lines) ? lines : []) {
      if (!line) continue;
      const text = repairOcrText(line.text);
      if (!text || !/[\p{L}\p{N}]/u.test(text)) continue;
      if (!Number.isFinite(line.confidence) || line.confidence < MIN_LINE_CONFIDENCE) continue;
      const px0 = line.x0 * imageWidth;
      const py0 = line.y0 * imageHeight;
      const px1 = line.x1 * imageWidth;
      const py1 = line.y1 * imageHeight;
      if (![px0, py0, px1, py1].every(Number.isFinite) || px1 <= px0 || py1 <= py0) continue;
      const color = hexToRgb(line.appearance?.background);
      const uniformity = Number.isFinite(line.appearance?.uniformity)
        ? line.appearance.uniformity
        : 0;
      candidates.push({
        ...line,
        text,
        color,
        uniformity,
        px0,
        py0,
        px1,
        py1,
      });
    }
    candidates.sort((left, right) => left.py0 - right.py0 || left.px0 - right.px0);

    const makeGroup = (line) => ({
      lines: [line],
      x0: line.px0,
      y0: line.py0,
      x1: line.px1,
      y1: line.py1,
      last: line,
      color: line.color ? { ...line.color } : null,
      colorSum: line.color ? { ...line.color } : null,
      colorCount: line.color ? 1 : 0,
    });
    const addLine = (group, line) => {
      group.lines.push(line);
      group.x0 = Math.min(group.x0, line.px0);
      group.y0 = Math.min(group.y0, line.py0);
      group.x1 = Math.max(group.x1, line.px1);
      group.y1 = Math.max(group.y1, line.py1);
      group.last = line;
      if (line.color) {
        if (!group.colorSum) group.colorSum = { ...line.color };
        else {
          group.colorSum.red += line.color.red;
          group.colorSum.green += line.color.green;
          group.colorSum.blue += line.color.blue;
        }
        group.colorCount += 1;
        group.color = {
          red: group.colorSum.red / group.colorCount,
          green: group.colorSum.green / group.colorCount,
          blue: group.colorSum.blue / group.colorCount,
        };
      }
    };

    const groups = [];
    for (const line of candidates) {
      const lineHeight = line.py1 - line.py0;
      let best = null;
      for (const group of groups) {
        const last = group.last;
        const lastHeight = last.py1 - last.py0;
        const gap = line.py0 - last.py1;
        const distance =
          line.color && group.color ? colorDistance(line.color, group.color) : 0;
        const flatSurface =
          line.color &&
          last.color &&
          line.uniformity >= 0.9 &&
          last.uniformity >= 0.9 &&
          distance <= 10;
        const gapLimit = flatSurface
          ? Math.max(8, 1.35 * Math.min(lineHeight, lastHeight))
          : Math.max(8, 0.85 * Math.max(lineHeight, lastHeight));
        if (gap > gapLimit) continue;
        if (gap < -0.6 * Math.min(lineHeight, lastHeight)) continue;

        const overlap = Math.min(line.px1, group.x1) - Math.max(line.px0, group.x0);
        const minWidth = Math.min(line.px1 - line.px0, group.x1 - group.x0);
        if (minWidth <= 0 || overlap / minWidth < 0.30) continue;

        const lineCenter = (line.px0 + line.px1) / 2;
        const groupCenter = (group.x0 + group.x1) / 2;
        const align = Math.min(
          Math.abs(lineCenter - groupCenter),
          Math.abs(line.px0 - last.px0),
          Math.abs(line.px1 - last.px1),
        );
        const maxWidth = Math.max(line.px1 - line.px0, group.x1 - group.x0);
        if (align > Math.max(12, 0.30 * maxWidth)) continue;

        if (line.color && group.color) {
          const maxColorDistance = gap <= 20 ? 160 : 60;
          if (distance > maxColorDistance) continue;
        }
        const score = Math.max(0, gap) * 1.2 + align + distance * 0.1;
        if (!best || score < best.score) best = { group, score };
      }
      if (best) addLine(best.group, line);
      else groups.push(makeGroup(line));
    }

    const output = [];
    for (const group of groups) {
      const text = finishOcrText(group.lines);
      if (!text) continue;
      const letters = (text.match(/\p{L}/gu) || []).length;
      const alnum = (text.match(/[\p{L}\p{N}]/gu) || []).length;
      const compactLength = text.replace(/\s+/g, '').length;
      const quality = compactLength ? alnum / compactLength : 0;
      const cjk = (text.match(CJK_MATCH) || []).length;
      const charCount = group.lines.reduce(
        (sum, line) => sum + Math.max(1, line.text.length),
        0,
      );
      const confidence = group.lines.reduce(
        (sum, line) => sum + line.confidence * Math.max(1, line.text.length),
        0,
      ) / Math.max(1, charCount);
      const uniformityValues = group.lines
        .map((line) => line.uniformity)
        .filter(Number.isFinite);
      const maxUniformity = uniformityValues.length ? Math.max(...uniformityValues) : 0;
      const avgUniformity = uniformityValues.length
        ? uniformityValues.reduce((sum, value) => sum + value, 0) / uniformityValues.length
        : 0;
      const lineHeights = group.lines.map((line) => line.py1 - line.py0);
      const minLineHeight = Math.min(...lineHeights);
      const maxLineHeight = Math.max(...lineHeights);
      const lineHeightRatio = minLineHeight > 0 ? maxLineHeight / minLineHeight : Infinity;
      let maxColorSpread = 0;
      for (let left = 0; left < group.lines.length; left += 1) {
        if (!group.lines[left].color) continue;
        for (let right = left + 1; right < group.lines.length; right += 1) {
          if (!group.lines[right].color) continue;
          maxColorSpread = Math.max(
            maxColorSpread,
            colorDistance(group.lines[left].color, group.lines[right].color),
          );
        }
      }
      const isSingle = group.lines.length === 1;
      const hasLongWord = /[\p{L}]{3,}/u.test(text);
      const textAccepted = isSingle
        ? (letters >= 3 && alnum >= 4 && hasLongWord) || (cjk >= 1 && compactLength >= 2)
        : (letters >= 3 && alnum >= 6) || cjk >= 2;
      const qualityAccepted = cjk > 0 ? quality >= 0.45 : quality >= (isSingle ? 0.55 : 0.50);
      // Large title/caption lettering often sits on patterned or illustrated
      // backgrounds, so its background sample is not uniform even though the
      // OCR read is clean. Allow those lines when the read is long and very
      // confident, without opening the gate to short low-confidence art noise.
      const highConfidenceCaption =
        isSingle &&
        confidence >= 70 &&
        cjk >= 4 &&
        compactLength >= 6 &&
        quality >= 0.70;
      const accepted = isSingle
        ? confidence >= 45 &&
          (maxUniformity >= 0.40 || highConfidenceCaption) &&
          textAccepted &&
          qualityAccepted
        : confidence >= 35 &&
          maxUniformity >= 0.30 &&
          avgUniformity >= 0.20 &&
          lineHeightRatio <= 2.5 &&
          textAccepted &&
          qualityAccepted;
      if (!accepted) continue;

      const appearance = group.color
        ? {
            background: rgbToHex(group.color),
            foreground: foregroundForBackground(group.color),
            uniformity: avgUniformity,
          }
        : null;
      output.push({
        text,
        confidence,
        x0: group.x0 / imageWidth,
        y0: group.y0 / imageHeight,
        x1: group.x1 / imageWidth,
        y1: group.y1 / imageHeight,
        appearance,
      });
    }
    return output;
  }

  function buildImageTranslationContext(groups, targetIndex) {
    const lines = [];
    const radius = 12;
    const wide = groups.length <= 26;
    const start = wide ? 0 : Math.max(0, targetIndex - radius);
    const end = wide ? groups.length - 1 : Math.min(groups.length - 1, targetIndex + radius);
    for (let index = start; index <= end; index += 1) {
      if (index === targetIndex) continue;
      const line = String(groups[index]?.text || '').replace(/\s+/g, ' ').trim();
      if (line) lines.push(line);
    }
    return { kind: 'image', lines };
  }

  async function translateGroupsToRecord(element, groups, sourceLanguage, runId, stillValid) {
    let record = null;
    let cursor = 0;
    const workers = Array.from(
      { length: Math.min(IMAGE_GROUP_CONCURRENCY, groups.length) },
      async () => {
        while (runId === state.runId) {
          const index = cursor;
          cursor += 1;
          if (index >= groups.length) break;
          const group = groups[index];
          if (sourceLanguage && LL.localeMatchesTarget(sourceLanguage, state.settings.targetLang)) {
            continue;
          }
          try {
            const translated = await translateCore(
              group.text,
              state.settings.targetLang,
              sourceLanguage,
              buildImageTranslationContext(groups, index),
            );
            if (runId !== state.runId) return;
            const translatedText = String(translated || '').trim();
            if (!translatedText) continue;
            if (comparableText(translatedText) === comparableText(group.text)) continue;
            if (!element.isConnected || !stillValid()) return;
            const renderedGroup = { ...group, translation: translatedText };
            if (!record) {
              record = createImageRecord(element, [renderedGroup]);
              continue;
            }
            const item = appendImageBox(record, renderedGroup);
            fitBox(item.box, item.textElement);
          } catch {
            // A failed group simply keeps its original text visible.
          }
        }
      },
    );
    await Promise.all(workers);
    return record;
  }

  async function processCanvas(canvas, runId) {
    try {
      const capture = getCanvasCaptureRequest(canvas);
      if (!capture) {
        state.images.queuedSet.delete(canvas);
        if (state.images.seen.delete(canvas)) {
          state.images.discovered = Math.max(0, state.images.discovered - 1);
        }
        state.images.sources.delete(canvas);
        scheduleCanvasScan(runId);
        return;
      }
      const lang = state.ocrLanguage || resolveOcrLanguage(state.settings, getDeclaredLocale());
      const result = await requestOcrFromCapture(capture.rect, capture.viewport, lang, runId);
      if (runId !== state.runId) return;
      state.images.processed += 1;
      state.images.processedSet.add(canvas);

      const lines = normalizeOcrLines(result.lines, result.width, result.height);
      const groups = groupOcrLines(lines, result.width, result.height);
      if (!groups.length) {
        state.images.empty += 1;
        return;
      }

      const sourceLanguage = LL.isoForOcr(lang);
      const record = await translateGroupsToRecord(
        canvas,
        groups,
        sourceLanguage,
        runId,
        () => canvas.isConnected,
      );
      if (runId !== state.runId) return;
      if (!record) {
        state.images.empty += 1;
        return;
      }
      if (!canvas.isConnected) return;
      state.images.translated += 1;
    } catch (error) {
      if (runId !== state.runId) return;
      state.images.processedSet.add(canvas);
      state.images.failed += 1;
      console.warn('[LingoLens] Image translation skipped:', error?.message || error);
    } finally {
      if (runId === state.runId) {
        if (state.imageWorkers <= 1) state.imageProgress = null;
        updateUi();
      }
    }
  }

  async function processImage(img, runId) {
    if (img instanceof HTMLCanvasElement) return processCanvas(img, runId);
    if (!img.isConnected) {
      state.images.failed += 1;
      state.images.processedSet.add(img);
      return;
    }
    const source = img.currentSrc || img.src;
    if (!source) {
      state.images.failed += 1;
      state.images.processedSet.add(img);
      return;
    }
    try {
      const lang = state.ocrLanguage || resolveOcrLanguage(state.settings, getDeclaredLocale());
      let result;
      try {
        result = await requestOcrFromUrl(source, lang, runId);
      } catch (error) {
        if (runId !== state.runId) return;
        if (error?.code !== 'IMAGE_FETCH_FAILED') throw error;
        const prepared = await prepareImageInPage(img);
        if (!prepared) throw error;
        if (runId !== state.runId) return;
        result = await requestOcrFromData(prepared.dataUrl, prepared.width, prepared.height, lang, runId);
      }
      if (runId !== state.runId) return;
      state.images.processed += 1;
      state.images.processedSet.add(img);

      const lines = normalizeOcrLines(result.lines, result.width, result.height);
      const groups = groupOcrLines(lines, result.width, result.height);
      if (!groups.length) {
        state.images.empty += 1;
        return;
      }

      const sourceLanguage = LL.isoForOcr(lang);
      const record = await translateGroupsToRecord(
        img,
        groups,
        sourceLanguage,
        runId,
        () => (img.currentSrc || img.src) === source,
      );
      if (runId !== state.runId) return;
      if (!record) {
        state.images.empty += 1;
        return;
      }
      if (!img.isConnected) return;
      if ((img.currentSrc || img.src) !== source) {
        // A lazy loader swapped the bitmap while OCR/translation was running.
        // Drop boxes for the old bitmap and let the refreshed scan process the new one.
        removeImageRecord(img);
        if (state.images.seen.delete(img)) {
          state.images.discovered = Math.max(0, state.images.discovered - 1);
        }
        state.images.processedSet.delete(img);
        state.images.queuedSet.delete(img);
        state.images.processed = Math.max(0, state.images.processed - 1);
        state.images.sources.set(img, img.currentSrc || img.src);
        scheduleRefresh(runId);
        return;
      }
      state.images.translated += 1;
    } catch (error) {
      if (runId !== state.runId) return;
      state.images.processedSet.add(img);
      state.images.failed += 1;
      console.warn('[LingoLens] Image translation skipped:', error?.message || error);
    } finally {
      if (runId === state.runId) {
        if (state.imageWorkers <= 1) state.imageProgress = null;
        updateUi();
      }
    }
  }

  /* ------------------------------------------------------------------ */
  /* Live DOM watching                                                   */
  /* ------------------------------------------------------------------ */

  function scheduleRefresh(runId) {
    if (runId !== state.runId || !state.active) return;
    clearTimeout(state.refreshTimer);
    state.refreshTimer = setTimeout(() => {
      state.refreshTimer = null;
      if (runId !== state.runId || !state.active) return;
      if (state.effective?.translatePage) {
        const tasks = collectPageTasks();
        if (tasks.length) enqueuePageTasks(tasks, runId);
      }
      if (state.effective?.translateImages) {
        scanImages(runId);
        scanCanvases(runId);
      }
      if (state.imageRecords.size) schedulePositionAll();
      updateUi();
    }, 140);
  }

  function setupMutationObserver(runId) {
    if (!document.body || state.mutationObserver) return;
    const observer = new MutationObserver((mutations) => {
      if (runId !== state.runId) return;
      let meaningful = false;
      for (const mutation of mutations) {
        if (mutation.type === 'characterData') {
          const record = state.textRecords.get(mutation.target);
          if (record && mutation.target.nodeValue === record.translated) continue;
          if (record) {
            state.textRecords.delete(mutation.target);
            state.pageVisited.delete(mutation.target);
          }
          meaningful = true;
        } else if (mutation.type === 'childList') {
          if (mutation.addedNodes.length || mutation.removedNodes.length) meaningful = true;
        }
      }
      if (meaningful) scheduleRefresh(runId);
    });
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    state.mutationObserver = observer;
  }

  /* ------------------------------------------------------------------ */
  /* Toast                                                               */
  /* ------------------------------------------------------------------ */

  function disposeToast() {
    const toast = state.toast;
    clearTimeout(toast.hideTimer);
    toast.hideTimer = null;
    if (toast.host) toast.host.remove();
    toast.host = null;
    toast.el = null;
    toast.textEl = null;
  }

  function ensureToast() {
    if (state.toast.host?.isConnected && state.toast.el) return state.toast.el;
    disposeToast();
    const host = document.createElement('div');
    host.id = TOAST_ID;
    host.setAttribute('data-lingualens', 'toast-root');
    host.style.cssText =
      'all: initial !important; position: fixed !important; right: 20px !important; bottom: 20px !important; ' +
      'z-index: 2147483647 !important; margin: 0 !important; padding: 0 !important; border: 0 !important; ' +
      'background: transparent !important; width: auto !important; height: auto !important; ' +
      'overflow: visible !important; pointer-events: none !important; display: block !important;';
    const shadow = host.attachShadow({ mode: 'open' });
    const toast = document.createElement('div');
    toast.className = 'll-toast';
    toast.setAttribute('role', 'status');
    toast.setAttribute('aria-live', 'polite');
    setStyles(toast, {
      display: 'flex',
      alignItems: 'center',
      gap: '11px',
      boxSizing: 'border-box',
      maxWidth: 'min(370px, calc(100vw - 32px))',
      padding: '11px 12px 11px 13px',
      borderRadius: '14px',
      backgroundColor: '#13221c',
      color: '#f8f3e7',
      boxShadow: '0 16px 40px rgba(8,18,14,0.28), 0 2px 8px rgba(8,18,14,0.18)',
      fontFamily: FONT_STACK,
      fontSize: '13px',
      lineHeight: '1.35',
      pointerEvents: 'auto',
      direction: 'ltr',
    });

    const mark = document.createElement('div');
    mark.textContent = '文';
    setStyles(mark, {
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      width: '28px',
      height: '28px',
      flex: '0 0 28px',
      borderRadius: '9px',
      background: 'linear-gradient(135deg, #227a62, #e47a4e)',
      color: '#ffffff',
      fontFamily: FONT_STACK,
      fontSize: '13px',
      fontWeight: '700',
      lineHeight: '1',
    });

    const body = document.createElement('div');
    setStyles(body, {
      display: 'flex',
      flexDirection: 'column',
      gap: '1px',
      minWidth: '0',
      flex: '1 1 auto',
    });
    const title = document.createElement('div');
    title.textContent = 'LINGOLENS';
    setStyles(title, {
      fontFamily: FONT_STACK,
      fontSize: '9.5px',
      fontWeight: '700',
      letterSpacing: '0.1em',
      color: '#9db8a9',
      lineHeight: '1.3',
    });
    const textElement = document.createElement('div');
    textElement.className = 'll-toast-text';
    setStyles(textElement, {
      fontFamily: FONT_STACK,
      fontSize: '12.5px',
      fontWeight: '500',
      color: '#f8f3e7',
      lineHeight: '1.4',
    });
    body.appendChild(title);
    body.appendChild(textElement);

    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'll-toast-undo';
    button.textContent = 'Show original';
    setStyles(button, {
      appearance: 'none',
      border: '0',
      background: 'transparent',
      color: '#f0b38f',
      fontFamily: FONT_STACK,
      fontSize: '11.5px',
      fontWeight: '600',
      padding: '5px 2px',
      margin: '0',
      cursor: 'pointer',
      textDecoration: 'underline',
      textUnderlineOffset: '2px',
      whiteSpace: 'nowrap',
      flex: '0 0 auto',
    });
    button.addEventListener('click', () => {
      try {
        stopAll();
        updateUi();
      } catch {
        // Extension context may have been invalidated.
      }
    });

    toast.appendChild(mark);
    toast.appendChild(body);
    toast.appendChild(button);
    shadow.appendChild(toast);
    (document.documentElement || document.body).appendChild(host);

    state.toast.host = host;
    state.toast.el = toast;
    state.toast.textEl = textElement;
    if (typeof toast.animate === 'function') {
      toast.animate(
        [
          { opacity: 0, transform: 'translateY(8px)' },
          { opacity: 1, transform: 'translateY(0)' },
        ],
        { duration: 190, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)' },
      );
    }
    return toast;
  }

  function updateToast() {
    const toast = state.toast;
    if (toast.finished) return;
    if (!state.manual || !state.active) {
      if (toast.host) disposeToast();
      return;
    }
    const status = buildStatus();
    ensureToast();
    toast.textEl.textContent = status.message;
    if (status.working) {
      clearTimeout(toast.hideTimer);
      toast.hideTimer = null;
    } else {
      toast.finished = true;
      toast.hideTimer = setTimeout(() => {
        toast.hideTimer = null;
        if (state.toast === toast) disposeToast();
      }, 3600);
    }
  }

  /* ------------------------------------------------------------------ */
  /* Status                                                              */
  /* ------------------------------------------------------------------ */

  function buildStatus() {
    const pages = state.page;
    const images = state.images;
    const working =
      state.active &&
      (pages.done < pages.total || state.imageProcessing || state.imageQueue.length > 0);
    let message;
    let tone;

    if (state.skipped) {
      message = state.skipMessage;
      tone = 'idle';
    } else if (!state.active) {
      message = state.restored ? 'Showing the original page.' : 'Live translation is ready.';
      tone = 'idle';
    } else if (working) {
      tone = 'working';
      if (pages.done < pages.total) {
        message = `Translating live… ${pages.done} of ${pages.total}`;
      } else {
        const progress = state.imageProgress;
        const percent = progress ? Math.round(clamp(Number(progress.progress) || 0, 0, 1) * 100) : 0;
        const phase = String(progress?.status || '').toLowerCase();
        if (phase.includes('recogniz')) {
          message = `Reading text in images… ${percent}%`;
        } else if (percent > 0) {
          message = `Reading image text… ${percent}%`;
        } else {
          message = 'Reading text in images…';
        }
      }
    } else {
      tone = 'done';
      const parts = [];
      if (pages.translated) {
        parts.push(`${pages.translated} text passage${pages.translated === 1 ? '' : 's'}`);
      }
      if (images.translated) {
        parts.push(`${images.translated} image${images.translated === 1 ? '' : 's'}`);
      }
      if (parts.length) {
        message = `Translated ${parts.join(' + ')}.`;
      } else {
        message = 'No translatable text found on this page.';
      }
      if (state.skipMessage) message = `${state.skipMessage} ${message}`;
      const failures = pages.failed + images.failed;
      if (failures > 0) message += ` ${failures} skipped.`;
      const pendingImages = Math.max(0, images.discovered - images.processed - images.failed);
      if (pendingImages > 0) message += ' Scroll to translate more images.';
    }

    return {
      active: state.active,
      working,
      skipped: state.skipped,
      message,
      tone,
      targetLang: state.settings?.targetLang || null,
      ocrLanguage: state.ocrLanguage || null,
      counts: {
        passages: pages.translated,
        images: images.translated,
        imagesFound: images.discovered,
        imagesProcessed: images.processed,
        failures: pages.failed + images.failed,
      },
    };
  }

  function updateUi() {
    if (state.manual && state.active) updateToast();
  }

  /* ------------------------------------------------------------------ */
  /* Run control                                                         */
  /* ------------------------------------------------------------------ */

  function clearRunResources() {
    clearTimeout(state.refreshTimer);
    state.refreshTimer = null;
    clearTimeout(state.canvasScanTimer);
    state.canvasScanTimer = null;
    clearTimeout(state.autoTimer);
    state.autoTimer = null;
    if (state.positionFrame) {
      cancelAnimationFrame(state.positionFrame);
      state.positionFrame = 0;
    }
    state.mutationObserver?.disconnect();
    state.mutationObserver = null;
    state.imageObserver?.disconnect();
    state.imageObserver = null;
    state.imageResizeObserver?.disconnect();
    state.imageResizeObserver = null;
    state.pageQueue = [];
    state.pagePumping = false;
    state.imageQueue = [];
    state.imageWorkers = 0;
    state.imageProcessing = false;
    state.imageProgress = null;
  }

  function stopAll() {
    const wasShowing =
      state.active ||
      state.skipped ||
      state.textRecords.size > 0 ||
      state.imageRecords.size > 0 ||
      state.attrRecords.size > 0;
    state.runId += 1;
    clearRunResources();

    restorePageText();

    for (const img of [...state.imageRecords.keys()]) removeImageRecord(img);
    state.imageRecords = new Map();
    state.overlayRoot?.remove();
    state.overlayRoot = null;
    state.overlayShadow = null;

    state.active = false;
    state.manual = false;
    state.skipped = false;
    state.skipMessage = '';
    state.effective = null;
    state.requestedBehavior = null;
    state.restored = wasShowing;
    state.page = { total: 0, done: 0, translated: 0, failed: 0 };
    state.images = createImageCounters();
    state.pageVisited = new WeakSet();
    state.attrVisited = new WeakMap();
    state.textRecords = new Map();
    state.attrRecords = new Map();
    state.toast.finished = false;
    disposeToast();
  }

  function startApply(rawSettings, options = {}) {
    const settings = LL.normalizeSettings(rawSettings);
    const manual = options.manual === true;
    const force = options.force === true;

    // A live settings update that only touches the overlay style (or the
    // auto-translate preference) should be applied without re-fetching OCR.
    if (!force && state.active && sameBehavior(state.requestedBehavior, settings)) {
      state.settings = settings;
      state.effective = { ...state.effective, overlayStyle: settings.overlayStyle };
      state.requestedBehavior = behaviorOf(settings);
      state.signature = LL.settingsSignature(settings);
      applyAllOverlayThemes();
      updateUi();
      return;
    }

    stopAll();
    state.restored = false;
    const runId = state.runId;
    state.settings = settings;
    state.manual = manual;

    if (!settings.translatePage && !settings.translateImages) {
      state.skipped = true;
      state.skipMessage = 'Turn on Page text or Images in LingoLens to translate.';
      updateUi();
      return;
    }

    const effective = { ...settings };
    let pageSkippedMessage = '';
    const autoSkip = settings.autoTranslate && !force;
    const declaredLocale = getDeclaredLocale();
    const resolvedOcrLanguage = settings.translateImages
      ? resolveOcrLanguage(settings, declaredLocale)
      : null;

    if (autoSkip && declaredLocale && LL.localeMatchesTarget(declaredLocale, settings.targetLang)) {
      const languageName = targetLanguageName(settings.targetLang);
      if (settings.translatePage) {
        effective.translatePage = false;
        pageSkippedMessage = `Page text is already in ${languageName}.`;
      }
      if (settings.translateImages) {
        const targetOcr = LL.tessForLocale(settings.targetLang);
        if (resolvedOcrLanguage && targetOcr && resolvedOcrLanguage === targetOcr) {
          effective.translateImages = false;
        }
      }
      const nothingToDo =
        (!settings.translatePage || !effective.translatePage) &&
        (!settings.translateImages || !effective.translateImages);
      if (nothingToDo) {
        state.skipped = true;
        state.skipMessage = `This page is already in ${languageName}.`;
        state.effective = effective;
        state.requestedBehavior = behaviorOf(settings);
        state.signature = LL.settingsSignature(settings);
        updateUi();
        return;
      }
    }

    state.active = true;
    state.skipped = false;
    state.skipMessage = pageSkippedMessage;
    state.effective = effective;
    state.requestedBehavior = behaviorOf(settings);
    state.signature = LL.settingsSignature(settings);
    state.ocrLanguage = resolvedOcrLanguage;
    state.restored = false;
    state.toast.finished = false;

    if (effective.translateImages) setupImageObservers(runId);
    if (effective.translatePage) {
      const tasks = collectPageTasks();
      enqueuePageTasks(tasks, runId);
    }
    if (effective.translateImages) {
      scanImages(runId);
      scanCanvases(runId);
    }
    setupMutationObserver(runId);
    updateUi();
  }

  /* ------------------------------------------------------------------ */
  /* Wiring                                                              */
  /* ------------------------------------------------------------------ */

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || typeof message.type !== 'string' || !message.type.startsWith('lingualens:')) {
      return false;
    }
    try {
      if (message.type === 'lingualens:getStatus') {
        sendResponse(buildStatus());
        return false;
      }
      if (message.type === 'lingualens:apply') {
        const settings = message.settings
          ? LL.normalizeSettings(message.settings)
          : state.settings || LL.defaultSettingsForLocale(chrome.i18n?.getUILanguage?.() || 'en');
        startApply(settings, {
          manual: message.manual === true,
          force: message.force === true,
        });
        sendResponse({ ok: true, status: buildStatus() });
        return false;
      }
      if (message.type === 'lingualens:stop') {
        stopAll();
        sendResponse({ ok: true, status: buildStatus() });
        return false;
      }
    } catch (error) {
      sendResponse({ ok: false, error: error?.message || 'LingoLens could not complete that action.' });
      return false;
    }
    return false;
  });

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'local' || !changes[SETTINGS_KEY]) return;
    const nextSettings = LL.normalizeSettings(changes[SETTINGS_KEY].newValue);
    if (!nextSettings.autoTranslate) return;
    clearTimeout(state.autoTimer);
    state.autoTimer = setTimeout(() => {
      state.autoTimer = null;
      try {
        startApply(nextSettings, { manual: false, force: false });
      } catch (error) {
        console.warn('[LingoLens] Live update failed', error);
      }
    }, 180);
  });

  document.addEventListener(
    'load',
    (event) => {
      const target = event.target;
      if (!(target instanceof HTMLImageElement)) return;
      if (!state.active || !state.effective?.translateImages) return;
      const source = target.currentSrc || target.src;
      const previousSource = state.images.sources.get(target);
      if (source && previousSource && previousSource !== source) {
        state.images.sources.set(target, source);
        const waitingForWorker =
          state.images.queuedSet.has(target) &&
          !state.images.processedSet.has(target) &&
          !state.imageRecords.has(target);
        if (!waitingForWorker) {
          removeImageRecord(target);
          if (state.images.seen.delete(target)) {
            state.images.discovered = Math.max(0, state.images.discovered - 1);
          }
          state.images.processedSet.delete(target);
          state.images.queuedSet.delete(target);
        }
      }
      scheduleRefresh(state.runId);
    },
    true,
  );

  window.addEventListener(
    'scroll',
    () => {
      if (state.imageRecords.size) schedulePositionAll();
      scheduleCanvasScan(state.runId);
    },
    { capture: true, passive: true },
  );

  window.addEventListener(
    'resize',
    () => {
      if (state.imageRecords.size) schedulePositionAll();
      scheduleCanvasScan(state.runId);
    },
    { passive: true },
  );

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') scheduleCanvasScan(state.runId);
  });

  async function initialize() {
    let settings;
    try {
      const stored = await chrome.storage.local.get(SETTINGS_KEY);
      settings = stored[SETTINGS_KEY]
        ? LL.normalizeSettings(stored[SETTINGS_KEY])
        : LL.defaultSettingsForLocale(chrome.i18n?.getUILanguage?.() || 'en');
    } catch {
      settings = LL.defaultSettingsForLocale(chrome.i18n?.getUILanguage?.() || 'en');
    }
    state.settings = settings;
    if (settings.autoTranslate) startApply(settings, { manual: false, force: false });
  }

  if (document.readyState === 'loading') {
    document.addEventListener(
      'DOMContentLoaded',
      () => {
        initialize();
      },
      { once: true },
    );
  } else {
    initialize();
  }
})();
