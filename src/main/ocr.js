/*
 * LingoLens desktop OCR service.
 *
 * Runs Tesseract.js inside the Electron main process. The layout of each
 * result line intentionally matches the extension's offscreen OCR worker so
 * the page script can place overlays without any changes.
 */

import fs from 'node:fs';
import path from 'node:path';
import { net } from 'electron';
import sharp from 'sharp';
import Tesseract from 'tesseract.js';
import { createMangaOcrEngine } from '../assets/manga-ocr.js';

const { createWorker, PSM } = Tesseract;

const MAX_IMAGE_BYTES = 30 * 1024 * 1024;
const MAX_DATA_URL_BYTES = 16 * 1024 * 1024;
const MAX_LINES = 300;
const MAX_IMAGE_EDGE = 2200;
const MIN_IMAGE_EDGE = 900;
const MAX_TALL_IMAGE_EDGE = 20_000;
const MAX_TALL_IMAGE_PIXELS = 40_000_000;
const TALL_IMAGE_ASPECT = 2.4;
const OCR_JOB_TIMEOUT_MS = 120_000;
const OCR_TILE_HEIGHT = 2400;
const OCR_TILE_PAD = 250;
const OCR_THRESHOLD_LEVEL = 190;

// Sparse-text segmentation handles speech bubbles and short CJK lines far
// better than AUTO, which can return no page structure for Traditional Chinese.
const CJK_OCR_LANGS = new Set(['jpn', 'chi_sim', 'chi_tra']);

// Session.fetch/net.request cannot set the forbidden Referer header directly
// (Chromium rejects it with ERR_BLOCKED_BY_CLIENT). Main.js rewrites these
// per-request marker headers in session.webRequest before the request leaves.
export const OCR_FETCH_HEADERS = Object.freeze({
  token: 'x-lingualens-ocr-token',
  pageUrl: 'x-lingualens-ocr-page-url',
});

function primaryOcrLanguage(lang) {
  return String(lang || '').split('+')[0];
}

function pagesegModeForLanguage(lang) {
  return CJK_OCR_LANGS.has(primaryOcrLanguage(lang))
    ? PSM.SPARSE_TEXT
    : PSM.AUTO;
}

function clampNumber(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function srgbToLinear(value) {
  const c = value / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function colorLuminance(red, green, blue) {
  return 0.2126 * srgbToLinear(red) + 0.7152 * srgbToLinear(green) + 0.0722 * srgbToLinear(blue);
}

function toHex(red, green, blue) {
  return `#${[red, green, blue].map((value) => clampNumber(Math.round(value), 0, 255).toString(16).padStart(2, '0')).join('')}`;
}

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function sampleLineTheme(rgb, width, height, bbox) {
  const expanded = (padding) => {
    const x0 = clampNumber(Math.floor(bbox.x0) - padding, 0, Math.max(0, width - 1));
    const y0 = clampNumber(Math.floor(bbox.y0) - padding, 0, Math.max(0, height - 1));
    const x1 = clampNumber(Math.ceil(bbox.x1) + padding, 1, width);
    const y1 = clampNumber(Math.ceil(bbox.y1) + padding, 1, height);
    return { x0, y0, x1, y1 };
  };
  const inner = expanded(1);
  const outer = expanded(4);
  if (outer.x1 <= outer.x0 || outer.y1 <= outer.y0) return null;

  const collect = (excludeInner) => {
    const samples = [];
    const regionWidth = outer.x1 - outer.x0;
    const regionHeight = outer.y1 - outer.y0;
    const step = Math.max(1, Math.floor(Math.sqrt((regionWidth * regionHeight) / 450)));
    for (let y = outer.y0; y < outer.y1; y += step) {
      for (let x = outer.x0; x < outer.x1; x += step) {
        if (
          excludeInner &&
          x >= inner.x0 && x < inner.x1 &&
          y >= inner.y0 && y < inner.y1
        ) {
          continue;
        }
        const index = (y * width + x) * 3;
        samples.push(rgb[index], rgb[index + 1], rgb[index + 2]);
      }
    }
    return samples;
  };

  let samples = collect(true);
  if (samples.length < 27) samples = collect(false);
  if (samples.length < 9) return null;

  const reds = [];
  const greens = [];
  const blues = [];
  for (let index = 0; index + 2 < samples.length; index += 3) {
    reds.push(samples[index]);
    greens.push(samples[index + 1]);
    blues.push(samples[index + 2]);
  }
  const background = { red: median(reds), green: median(greens), blue: median(blues) };
  let uniformCount = 0;
  let sampleCount = 0;
  for (let index = 0; index + 2 < samples.length; index += 3) {
    sampleCount += 1;
    const dr = samples[index] - background.red;
    const dg = samples[index + 1] - background.green;
    const db = samples[index + 2] - background.blue;
    if (dr * dr + dg * dg + db * db <= 25 * 25) uniformCount += 1;
  }
  const backgroundLuminance = colorLuminance(background.red, background.green, background.blue);
  const whiteContrast = 1.05 / (backgroundLuminance + 0.05);
  const darkLuminance = colorLuminance(17, 20, 24);
  const darkContrast = (backgroundLuminance + 0.05) / (darkLuminance + 0.05);

  return {
    background: toHex(background.red, background.green, background.blue),
    foreground: whiteContrast >= darkContrast ? '#ffffff' : '#111418',
    uniformity: sampleCount ? uniformCount / sampleCount : 0,
  };
}

function readBbox(bbox) {
  const x0 = Number(bbox?.x0);
  const y0 = Number(bbox?.y0);
  const x1 = Number(bbox?.x1);
  const y1 = Number(bbox?.y1);
  if (![x0, y0, x1, y1].every(Number.isFinite) || x1 <= x0 || y1 <= y0) return null;
  return { x0, y0, x1, y1 };
}

function unionBboxes(items) {
  if (!items.length) return null;
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const item of items) {
    const bbox = item?.bbox;
    if (!bbox) continue;
    x0 = Math.min(x0, bbox.x0);
    y0 = Math.min(y0, bbox.y0);
    x1 = Math.max(x1, bbox.x1);
    y1 = Math.max(y1, bbox.y1);
  }
  return Number.isFinite(x0) && x1 > x0 && y1 > y0 ? { x0, y0, x1, y1 } : null;
}

function wordContentLength(text) {
  return (String(text || '').match(/[\p{L}\p{N}]/gu) || []).length;
}

function scaleForImage(width, height) {
  const maxEdge = Math.max(width, height);
  const minEdge = Math.max(1, Math.min(width, height));
  if (maxEdge < MIN_IMAGE_EDGE) return Math.min(2, MIN_IMAGE_EDGE / maxEdge);
  const aspect = maxEdge / minEdge;
  if (aspect >= TALL_IMAGE_ASPECT) {
    return Math.min(1, MAX_TALL_IMAGE_EDGE / maxEdge, Math.sqrt(MAX_TALL_IMAGE_PIXELS / (width * height)));
  }
  if (maxEdge > MAX_IMAGE_EDGE) return MAX_IMAGE_EDGE / maxEdge;
  return 1;
}

function ocrTileWindows(height) {
  const windows = [];
  for (let coreTop = 0; coreTop < height; coreTop += OCR_TILE_HEIGHT) {
    const coreBottom = Math.min(height, coreTop + OCR_TILE_HEIGHT);
    const cropTop = Math.max(0, coreTop - OCR_TILE_PAD);
    const cropBottom = Math.min(height, coreBottom + OCR_TILE_PAD);
    windows.push({ coreTop, coreBottom, cropTop, cropBottom });
  }
  return windows;
}

function shouldTileImage(image) {
  return (
    image.height > OCR_TILE_HEIGHT &&
    image.height / Math.max(1, image.width) >= TALL_IMAGE_ASPECT
  );
}

function extractLines(data) {
  const lines = [];
  const pushLine = (line) => {
    if (!line) return;
    const rawText = String(line.text || '').replace(/\s+/g, ' ').trim();
    if (!rawText || !/[\p{L}\p{N}]/u.test(rawText)) return;
    const rawBbox = readBbox(line.bbox);
    if (!rawBbox) return;

    const words = [];
    for (const word of Array.isArray(line.words) ? line.words : []) {
      if (!word) continue;
      const text = String(word.text || '').replace(/\s+/g, ' ').trim();
      if (!text) continue;
      const bbox = readBbox(word.bbox);
      if (!bbox) continue;
      words.push({ text, bbox, confidence: Number(word.confidence) });
    }

    let text = rawText;
    let bbox = rawBbox;
    let keptWords = [];
    if (words.length) {
      const contentWords = words.filter((word) => wordContentLength(word.text) > 0);
      if (!contentWords.length) return;
      const medianHeight = median(contentWords.map((word) => word.bbox.y1 - word.bbox.y0));
      const medianCenter = median(contentWords.map((word) => (word.bbox.y0 + word.bbox.y1) / 2));
      if (medianHeight > 0) {
        const kept = words.filter((word) => {
          const height = word.bbox.y1 - word.bbox.y0;
          const center = (word.bbox.y0 + word.bbox.y1) / 2;
          const contentLength = wordContentLength(word.text);
          if (!contentLength && Number.isFinite(word.confidence) && word.confidence < 30) return false;
          if (contentLength <= 2 && Number.isFinite(word.confidence) && word.confidence < 8) return false;
          return (
            height >= Math.max(2, medianHeight * 0.45) &&
            height <= medianHeight * 2.5 &&
            Math.abs(center - medianCenter) <= medianHeight * 0.55
          );
        });
        const keptContent = kept.filter((word) => wordContentLength(word.text) > 0);
        if (keptContent.length) {
          keptWords = kept;
          const candidateText = kept.map((word) => word.text).join(' ').replace(/\s+/g, ' ').trim();
          const candidateBbox = unionBboxes(kept);
          if (candidateText && /[\p{L}\p{N}]/u.test(candidateText)) {
            text = candidateText;
            if (candidateBbox) bbox = candidateBbox;
          }
        }
      }
    }

    let confidence = Number(line.confidence);
    if (!Number.isFinite(confidence)) {
      const wordConfidences = (keptWords.length ? keptWords : words)
        .map((word) => word.confidence)
        .filter(Number.isFinite);
      confidence = wordConfidences.length
        ? wordConfidences.reduce((sum, value) => sum + value, 0) / wordConfidences.length
        : 100;
    }
    lines.push({
      text,
      confidence: clampNumber(confidence, 0, 100),
      bbox,
    });
  };

  const blocks = Array.isArray(data?.blocks) ? data.blocks : [];
  for (const block of blocks) {
    if (Array.isArray(block?.paragraphs)) {
      for (const paragraph of block.paragraphs) {
        for (const line of paragraph?.lines || []) pushLine(line);
      }
    } else if (Array.isArray(block?.lines)) {
      for (const line of block.lines) pushLine(line);
    }
  }
  if (!lines.length && Array.isArray(data?.lines)) {
    for (const line of data.lines) pushLine(line);
  }
  return lines.slice(0, MAX_LINES);
}

function overlapLength(startA, endA, startB, endB) {
  return Math.max(0, Math.min(endA, endB) - Math.max(startA, startB));
}

function linesAreDuplicate(candidate, existing) {
  const a = candidate.bbox;
  const b = existing.bbox;
  const overlapWidth = overlapLength(a.x0, a.x1, b.x0, b.x1);
  const overlapHeight = overlapLength(a.y0, a.y1, b.y0, b.y1);
  if (overlapWidth <= 0 || overlapHeight <= 0) return false;

  const widthA = a.x1 - a.x0;
  const widthB = b.x1 - b.x0;
  const heightA = a.y1 - a.y0;
  const heightB = b.y1 - b.y0;
  const minWidth = Math.min(widthA, widthB);
  const minHeight = Math.min(heightA, heightB);
  if (minWidth <= 0 || minHeight <= 0) return false;
  if (overlapHeight / minHeight < 0.5 || overlapWidth / minWidth < 0.3) return false;

  const overlapArea = overlapWidth * overlapHeight;
  const minArea = Math.min(widthA * heightA, widthB * heightB);
  if (minArea > 0 && overlapArea / minArea >= 0.3) return true;

  const wordsA = new Set(String(candidate.text || '').toLowerCase().split(/\W+/).filter(Boolean));
  const wordsB = new Set(String(existing.text || '').toLowerCase().split(/\W+/).filter(Boolean));
  if (!wordsA.size || !wordsB.size) return false;
  let shared = 0;
  for (const word of wordsA) {
    if (wordsB.has(word)) shared += 1;
  }
  return shared / Math.max(wordsA.size, wordsB.size) >= 0.35;
}

function mergeOcrLines(primary, secondary, { preferHigherConfidence = false } = {}) {
  const merged = [...primary];
  for (const line of secondary) {
    const duplicates = merged.filter((existing) => linesAreDuplicate(line, existing));
    if (!duplicates.length) {
      merged.push(line);
      continue;
    }
    if (!preferHigherConfidence) continue;
    const bestExisting = Math.max(...duplicates.map((existing) => existing.confidence));
    if (line.confidence > bestExisting + 12) {
      for (const duplicate of duplicates) {
        const index = merged.indexOf(duplicate);
        if (index >= 0) merged.splice(index, 1);
      }
      merged.push(line);
    }
  }
  merged.sort((a, b) => a.bbox.y0 - b.bbox.y0 || a.bbox.x0 - b.bbox.x0);
  return merged.slice(0, MAX_LINES);
}

async function recognizeTileLines(instance, image) {
  const lines = [];
  for (const window of ocrTileWindows(image.height)) {
    const tile = await sharp(image.buffer, { failOn: 'none' })
      .extract({
        left: 0,
        top: window.cropTop,
        width: image.width,
        height: window.cropBottom - window.cropTop,
      })
      .jpeg({ quality: 92, chromaSubsampling: '4:4:4' })
      .toBuffer();
    const result = await instance.recognize(tile, {}, { blocks: true, text: true });
    for (const line of extractLines(result?.data)) {
      const centerY = (line.bbox.y0 + line.bbox.y1) / 2 + window.cropTop;
      if (centerY < window.coreTop || centerY >= window.coreBottom) continue;
      line.bbox = {
        ...line.bbox,
        y0: line.bbox.y0 + window.cropTop,
        y1: line.bbox.y1 + window.cropTop,
      };
      lines.push(line);
    }
  }
  return lines;
}

function isPrivateHost(hostname) {
  const host = String(hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const [a, b] = ipv4.slice(1).map(Number);
    if (a === 10) return true;
    if (a === 127) return true;
    if (a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
  }
  if (host === '::1' || host === '::') return true;
  if (/^f[cd][0-9a-f]{2}:/.test(host) || /^fe80:/.test(host)) return true;
  return false;
}

function isFetchableImageUrl(value) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  return !isPrivateHost(parsed.hostname);
}

async function captureExtract(buffer, rect, viewport) {
  const metadata = await sharp(buffer, { failOn: 'none', limitInputPixels: 80_000_000 }).metadata();
  if (!metadata.width || !metadata.height) {
    throw Object.assign(new Error('The page capture could not be decoded'), {
      code: 'IMAGE_CAPTURE_FAILED',
    });
  }
  const x = Number(rect?.x);
  const y = Number(rect?.y);
  const width = Number(rect?.width);
  const height = Number(rect?.height);
  const viewWidth = Number(viewport?.width);
  const viewHeight = Number(viewport?.height);
  const values = [x, y, width, height, viewWidth, viewHeight];
  if (
    !values.every(Number.isFinite) ||
    width <= 0 ||
    height <= 0 ||
    viewWidth <= 0 ||
    viewHeight <= 0 ||
    viewWidth > 100000 ||
    viewHeight > 100000 ||
    x < -1 ||
    y < -1 ||
    x + width > viewWidth + 1 ||
    y + height > viewHeight + 1
  ) {
    throw Object.assign(new Error('The page area is no longer visible'), {
      code: 'IMAGE_CAPTURE_UNAVAILABLE',
    });
  }
  const scaleX = metadata.width / viewWidth;
  const scaleY = metadata.height / viewHeight;
  const left = clampNumber(Math.round(x * scaleX), 0, Math.max(0, metadata.width - 1));
  const top = clampNumber(Math.round(y * scaleY), 0, Math.max(0, metadata.height - 1));
  const cropWidth = Math.max(1, Math.min(metadata.width - left, Math.round(width * scaleX)));
  const cropHeight = Math.max(1, Math.min(metadata.height - top, Math.round(height * scaleY)));
  return { left, top, width: cropWidth, height: cropHeight };
}

async function prepareImage(buffer, { resize = true, extract = null } = {}) {
  const metadata = await sharp(buffer, { failOn: 'none', limitInputPixels: 80_000_000 }).metadata();
  if (!metadata.width || !metadata.height) {
    throw Object.assign(new Error('The image could not be decoded'), { code: 'IMAGE_FETCH_FAILED' });
  }
  const swapped = [5, 6, 7, 8].includes(Number(metadata.orientation));
  const orientedWidth = swapped ? metadata.height : metadata.width;
  const orientedHeight = swapped ? metadata.width : metadata.height;
  const sourceWidth = extract ? extract.width : orientedWidth;
  const sourceHeight = extract ? extract.height : orientedHeight;
  const scale = resize ? scaleForImage(sourceWidth, sourceHeight) : 1;
  const width = Math.max(1, Math.round(sourceWidth * scale));
  const height = Math.max(1, Math.round(sourceHeight * scale));

  const build = () => {
    let pipeline = sharp(buffer, { failOn: 'none', limitInputPixels: 80_000_000 }).rotate();
    if (extract) {
      pipeline = pipeline.extract(extract);
    }
    return pipeline
      .resize({ width, height, fit: 'fill' })
      .flatten({ background: '#ffffff' })
      .removeAlpha();
  };

  const [jpeg, raw] = await Promise.all([
    build().jpeg({ quality: 92, chromaSubsampling: '4:4:4' }).toBuffer(),
    build().raw().toBuffer({ resolveWithObject: true }),
  ]);
  return {
    buffer: jpeg,
    width: raw.info.width,
    height: raw.info.height,
    rgb: raw.data,
  };
}

export function createOcrService({
  langDir,
  cacheDir,
  mangaModelDir = '',
  userAgent = '',
  logger = console,
  fetchToken = '',
} = {}) {
  let worker = null;
  let workerLang = null;
  let mangaEnginePromise = null;
  let queue = Promise.resolve();

  // Ensure the worker has somewhere to keep its decompressed language data.
  try {
    fs.mkdirSync(cacheDir, { recursive: true });
  } catch (error) {
    logger.warn('[LingoLens OCR] Could not create cache directory:', error?.message || error);
  }

  async function resetWorker() {
    const previous = worker;
    worker = null;
    workerLang = null;
    if (previous) {
      try {
        await previous.terminate();
      } catch {
        // Already gone.
      }
    }
  }

  async function ensureWorker(lang) {
    if (worker && workerLang === lang) return worker;
    await resetWorker();
    try {
      const instance = await createWorker(lang, 1, {
        langPath: langDir,
        cachePath: cacheDir,
        cacheMethod: 'write',
        gzip: true,
        errorHandler: (error) => {
          logger.warn('[LingoLens OCR engine]', error);
        },
      });
      await instance.setParameters({ tessedit_pageseg_mode: pagesegModeForLanguage(lang) });
      worker = instance;
      workerLang = lang;
      return instance;
    } catch (error) {
      await resetWorker();
      const wrapped = new Error(error?.message || 'The OCR engine could not load its language data.');
      wrapped.code = 'OCR_ENGINE_FAILED';
      throw wrapped;
    }
  }

  function withTimeout(promise, timeoutMs, onTimeout) {
    let timer;
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(Object.assign(new Error('Text recognition took too long.'), { code: 'OCR_TIMEOUT' }));
      }, timeoutMs);
    });
    return Promise.race([promise, timeout]).finally(() => {
      clearTimeout(timer);
      if (onTimeout) onTimeout();
    });
  }

  async function ensureMangaEngine() {
    if (!mangaModelDir) throw new Error('Manga OCR models are not configured.');
    if (mangaEnginePromise) return mangaEnginePromise;
    mangaEnginePromise = (async () => {
      const [ortModule, detectionModel, recognitionModel, dictionary] = await Promise.all([
        import('onnxruntime-node'),
        fs.promises.readFile(path.join(mangaModelDir, 'manga_det.onnx')),
        fs.promises.readFile(path.join(mangaModelDir, 'manga_rec.onnx')),
        fs.promises.readFile(path.join(mangaModelDir, 'ppocrv6_dict.txt'), 'utf8'),
      ]);
      const ort = ortModule.default || ortModule;
      return createMangaOcrEngine({
        ort,
        detectionModel,
        recognitionModel,
        dictionary,
        sessionOptions: { intraOpNumThreads: 4 },
        logger,
      });
    })().catch((error) => {
      mangaEnginePromise = null;
      throw error;
    });
    return mangaEnginePromise;
  }

  async function recognizeImage(image, lang) {
    if (CJK_OCR_LANGS.has(primaryOcrLanguage(lang))) {
      try {
        const engine = await ensureMangaEngine();
        let lines = await engine.recognizeImage(image.rgb, image.width, image.height);
        if (lines.length > MAX_LINES) lines = lines.slice(0, MAX_LINES);
        for (const line of lines) {
          line.appearance = sampleLineTheme(image.rgb, image.width, image.height, line.bbox);
        }
        return lines;
      } catch (error) {
        logger.warn?.(
          `[LingoLens OCR] Manga OCR failed for ${lang}; falling back to Tesseract. ${error?.message || error}`,
        );
      }
    }
    const instance = await ensureWorker(lang);
    let lines;
    try {
      lines = await withTimeout(
        (async () => {
          const result = await instance.recognize(image.buffer, {}, { blocks: true, text: true });
          const fullLines = extractLines(result?.data);
          if (!shouldTileImage(image)) return fullLines;
          const thresholdBuffer = await sharp(image.buffer, { failOn: 'none' })
            .greyscale()
            .threshold(OCR_THRESHOLD_LEVEL)
            .jpeg({ quality: 92, chromaSubsampling: '4:4:4' })
            .toBuffer();
          const thresholdResult = await instance.recognize(thresholdBuffer, {}, { blocks: true, text: true });
          const thresholdLines = extractLines(thresholdResult?.data);
          const baseLines = mergeOcrLines(fullLines, thresholdLines, { preferHigherConfidence: true });
          await resetWorker();
          const tileInstance = await ensureWorker(lang);
          const tileLines = await recognizeTileLines(tileInstance, image);
          const mergedLines = mergeOcrLines(baseLines, tileLines);
          return mergedLines;
        })(),
        OCR_JOB_TIMEOUT_MS,
        () => {
          // A hung recognition job should not poison future jobs.
          resetWorker();
        },
      );
    } catch (error) {
      const wrapped = new Error(error?.message || 'Text recognition failed');
      wrapped.code = error?.code || 'OCR_FAILED';
      throw wrapped;
    }
    for (const line of lines) {
      line.appearance = sampleLineTheme(image.rgb, image.width, image.height, line.bbox);
    }
    return lines;
  }

  async function fetchImageBuffer(url, options = {}) {
    if (!isFetchableImageUrl(url)) {
      throw Object.assign(new Error('Image URL is not available for OCR'), { code: 'IMAGE_FETCH_FAILED' });
    }
    const {
      session: fetchSession = null,
      userAgent: pageUserAgent = '',
      referrer = '',
    } = options || {};
    const referrerUrl = typeof referrer === 'string' && /^https?:\/\//i.test(referrer) ? referrer : '';
    const fetchImpl = fetchSession && typeof fetchSession.fetch === 'function'
      ? fetchSession.fetch.bind(fetchSession)
      : net.fetch;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20_000);
    try {
      const headers = {
        'User-Agent': pageUserAgent || userAgent || 'Mozilla/5.0 LingoLens',
        Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
      };
      if (referrerUrl && fetchToken) {
        headers[OCR_FETCH_HEADERS.token] = fetchToken;
        headers[OCR_FETCH_HEADERS.pageUrl] = referrerUrl;
      }
      const response = await fetchImpl(url, {
        headers,
        credentials: fetchSession ? 'include' : 'omit',
        cache: 'force-cache',
        signal: controller.signal,
      });
      if (!response.ok) {
        throw Object.assign(new Error(`Image request failed with HTTP ${response.status}`), {
          code: 'IMAGE_FETCH_FAILED',
        });
      }
      const declaredSize = Number(response.headers.get('content-length'));
      if (Number.isFinite(declaredSize) && declaredSize > MAX_IMAGE_BYTES) {
        throw Object.assign(new Error('The image is too large to process'), { code: 'IMAGE_FETCH_FAILED' });
      }
      const arrayBuffer = await response.arrayBuffer();
      if (arrayBuffer.byteLength > MAX_IMAGE_BYTES) {
        throw Object.assign(new Error('The image is too large to process'), { code: 'IMAGE_FETCH_FAILED' });
      }
      return Buffer.from(arrayBuffer);
    } catch (error) {
      if (error?.code === 'IMAGE_FETCH_FAILED') throw error;
      logger.warn('[LingoLens OCR] Image fetch failed:', error?.message || error);
      throw Object.assign(new Error('The image could not be fetched for OCR'), { code: 'IMAGE_FETCH_FAILED' });
    } finally {
      clearTimeout(timer);
    }
  }

  async function runJob(payload, options = {}) {
    // Convert data URLs to a prepared image once so we know the exact
    // dimensions used for bbox normalization, then perform OCR.
    const lang = typeof payload?.lang === 'string' && /^[a-z_]{3,8}$/.test(payload.lang)
      ? payload.lang
      : 'eng';
    if (!payload || typeof payload !== 'object') {
      throw Object.assign(new Error('Invalid OCR request'), { code: 'OCR_FAILED' });
    }
    let image;
    if (payload.kind === 'url') {
      const source = await fetchImageBuffer(String(payload.url || ''), {
        session: options?.session,
        userAgent: options?.userAgent,
        referrer: payload.pageUrl || payload.referrer || options?.pageUrl,
      });
      try {
        image = await prepareImage(source, { resize: true });
      } catch {
        throw Object.assign(new Error('The image could not be decoded for OCR'), {
          code: 'IMAGE_FETCH_FAILED',
        });
      }
    } else if (payload.kind === 'capture') {
      if (typeof options?.capturePage !== 'function') {
        throw Object.assign(new Error('The page capture is unavailable'), {
          code: 'IMAGE_CAPTURE_FAILED',
        });
      }
      let nativeImage;
      try {
        nativeImage = await options.capturePage();
      } catch (error) {
        throw Object.assign(new Error('The page could not be captured'), {
          code: 'IMAGE_CAPTURE_FAILED',
        });
      }
      if (!nativeImage || (typeof nativeImage.isEmpty === 'function' && nativeImage.isEmpty())) {
        throw Object.assign(new Error('The page capture was empty'), {
          code: 'IMAGE_CAPTURE_FAILED',
        });
      }
      let screenshot;
      try {
        screenshot = nativeImage.toPNG();
      } catch (error) {
        throw Object.assign(new Error('The page capture could not be read'), {
          code: 'IMAGE_CAPTURE_FAILED',
        });
      }
      let extract;
      try {
        extract = await captureExtract(screenshot, payload.rect, payload.viewport);
      } catch (error) {
        throw error?.code
          ? error
          : Object.assign(new Error('The page could not be captured'), {
              code: 'IMAGE_CAPTURE_FAILED',
            });
      }
      try {
        image = await prepareImage(screenshot, { resize: true, extract });
      } catch (error) {
        throw Object.assign(new Error('The page capture could not be decoded for OCR'), {
          code: 'IMAGE_CAPTURE_FAILED',
        });
      }
    } else {
      if (typeof payload.image !== 'string' || !/^data:image\//.test(payload.image)) {
        throw Object.assign(new Error('Unsupported image data'), { code: 'OCR_FAILED' });
      }
      if (payload.image.length > MAX_DATA_URL_BYTES) {
        throw Object.assign(new Error('The image is too large to process'), { code: 'OCR_FAILED' });
      }
      const comma = payload.image.indexOf(',');
      if (comma < 0 || !/;base64/i.test(payload.image.slice(0, comma))) {
        throw Object.assign(new Error('Unsupported image data'), { code: 'OCR_FAILED' });
      }
      const buffer = Buffer.from(payload.image.slice(comma + 1), 'base64');
      if (!buffer.length || buffer.length > MAX_IMAGE_BYTES) {
        throw Object.assign(new Error('Unsupported image data'), { code: 'OCR_FAILED' });
      }
      try {
        image = await prepareImage(buffer, { resize: false });
      } catch {
        throw Object.assign(new Error('The image could not be decoded for OCR'), {
          code: 'OCR_FAILED',
        });
      }
    }
    const lines = await recognizeImage(image, lang);
    return { lines, width: image.width, height: image.height };
  }

  function ocr(payload, options = {}) {
    const task = queue.then(async () => {
      try {
        const result = await runJob(payload, options);
        return { ok: true, ...result };
      } catch (error) {
        return {
          ok: false,
          error: error?.message || 'Text recognition failed',
          code: error?.code || 'OCR_FAILED',
        };
      }
    });
    // Keep the queue usable even if something unexpected rejects.
    queue = task.catch(() => undefined);
    return task;
  }

  async function dispose() {
    if (mangaEnginePromise) {
      try {
        const engine = await mangaEnginePromise;
        await engine?.dispose?.();
      } catch {
        // The engine never finished loading.
      }
      mangaEnginePromise = null;
    }
    await resetWorker();
  }

  return { ocr, dispose };
}

// The helper names above are intentionally not part of the public surface.
// They are exported for unit tests and for future tuning tools.
export const ocrInternals = {
  extractLines,
  sampleLineTheme,
  prepareImage,
  captureExtract,
  scaleForImage,
  ocrTileWindows,
  shouldTileImage,
  isFetchableImageUrl,
};
