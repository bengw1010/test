/*
 * LingoLens desktop translation service.
 *
 * This is the desktop port of the extension's background translation worker.
 * It keeps Google first and MyMemory as fallback, plus an optional context-aware
 * Index-Translate path for OCR text from images, and the in-memory cache,
 * request coalescing, and retry queue.
 */

const TRANSLATION_URL = 'https://translate.googleapis.com/translate_a/single';
const GOOGLE_FALLBACK_URL = 'https://translate.googleapis.com/translate_a/t';
const GOOGLE_CLIENTS5_URL = 'https://clients5.google.com/translate_a/t';
const MYMEMORY_URL = 'https://api.mymemory.translated.net/get';
const QUALITY_TRANSLATION_URL = 'https://index-translate.bilibili.com/v1/chat/completions';
const QUALITY_TRANSLATION_MODEL = 'Index-Translate-35B-A3B';
const QUALITY_TRANSLATION_COOLDOWN_MS = 60_000;
const QUALITY_TRANSLATION_TIMEOUT_MS = 15_000;
const QUALITY_CONTEXT_MAX_LINES = 24;
const QUALITY_CONTEXT_MAX_CHARS = 1600;
const QUALITY_CONTEXT_LINE_MAX_CHARS = 400;
const MAX_TRANSLATION_LENGTH = 60_000;
const MAX_TRANSLATION_CACHE = 600;
const TRANSLATION_CONCURRENCY = 6;
const TRANSLATION_RETRY_DELAYS = [350, 800];

class ProviderError extends Error {
  constructor(message, provider, status = 0) {
    super(message);
    this.name = 'ProviderError';
    this.provider = provider;
    this.status = status;
  }
}

function splitForLimit(text, limit) {
  if (text.length <= limit) return [text];
  const parts = [];
  let rest = text;
  while (rest.length > limit) {
    const window = rest.slice(0, limit);
    let cut = -1;
    for (const separator of ['\n\n', '\n', '. ', '! ', '? ', '。', '！', '？', '; ', ', ', ' ']) {
      const index = window.lastIndexOf(separator);
      if (index >= Math.floor(limit * 0.45)) {
        cut = index + separator.length;
        break;
      }
    }
    if (cut < 0) cut = limit;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut);
  }
  if (rest) parts.push(rest);
  return parts;
}

function normalizeDetectedSource(source) {
  const value = String(source || '').trim();
  if (!value) return null;
  if (value === 'iw') return 'he';
  if (value === 'in') return 'id';
  if (value === 'jw') return 'jv';
  return value;
}

function decodeBasicEntities(text) {
  return String(text)
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&#x([0-9a-f]+);/gi, (_, code) => String.fromCodePoint(parseInt(code, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&');
}

async function fetchWithTimeout(url, options, timeoutMs = 15_000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export function createTranslationService(LL, { mock = false } = {}) {
  const translationCache = new Map();
  const translationInflight = new Map();
  const translationQueue = [];
  let activeTranslations = 0;
  let qualityCooldownUntil = 0;

  function isValidTarget(targetLang) {
    return LL.TARGET_LANGUAGES.some((language) => language.code === targetLang);
  }

  function normalizeSourceLanguage(value) {
    const source = typeof value === 'string' ? value.trim().replace(/_/g, '-') : '';
    return /^[a-z]{2,3}(?:-[a-z]{2,4})?$/i.test(source) ? source : null;
  }

  function targetLanguageLabel(targetLang) {
    const language = LL.TARGET_LANGUAGES.find((entry) => entry.code === targetLang);
    if (!language) return targetLang;
    const name = language.name || language.native || targetLang;
    if (language.native && language.native !== name) return `${language.native} (${name})`;
    return name;
  }

  function normalizeQualityContext(value) {
    if (!value || typeof value !== 'object' || value.kind !== 'image') return null;
    const lines = [];
    let totalLength = 0;
    for (const entry of Array.isArray(value.lines) ? value.lines : []) {
      if (typeof entry !== 'string') continue;
      const line = entry.replace(/\s+/g, ' ').trim();
      if (!line) continue;
      const clipped = line.slice(0, QUALITY_CONTEXT_LINE_MAX_CHARS);
      if (lines.length >= QUALITY_CONTEXT_MAX_LINES) break;
      if (totalLength + clipped.length > QUALITY_CONTEXT_MAX_CHARS) break;
      lines.push(clipped);
      totalLength += clipped.length;
    }
    return { kind: 'image', lines };
  }

  function qualityContextKey(context) {
    const input = context.lines.join('\n');
    let hash = 2166136261;
    for (let index = 0; index < input.length; index += 1) {
      hash ^= input.charCodeAt(index);
      hash = Math.imul(hash, 16777619);
    }
    return `image:${(hash >>> 0).toString(36)}`;
  }

  function buildQualityPrompt(text, targetLang, context) {
    const targetName = targetLanguageLabel(targetLang);
    const rules = [
      '只翻译【要翻译的文字】，不要翻译、复述或解释【上下文】。',
      '根据上下文判断场景、语气和指代。如果原文是人物对话或漫画台词，使用自然、口语化的表达，避免生硬或书面化，保留角色口吻和情绪；如果原文是标题、标牌或说明文字，保持简洁准确。',
    ];
    if (targetLang === 'en') {
      rules.push("如果原文是人物对话或漫画台词，译文使用自然口语化的英语，优先使用 I'm、don't、can't 等缩略形式，避免过于正式或生硬的措辞。");
    }
    rules.push(
      '图片文字来自 OCR，可能有错字；请结合上下文推断原意，译出通顺表达。',
      '如果【要翻译的文字】只是无法辨认的噪声或符号，输出空字符串。',
      '只输出译文，不要添加解释、括号、引号或说话人标注。',
    );
    const prompt = [
      `请将以下图片中识别出的文字翻译成${targetName}，并且严格遵循所有约束要求。`,
      '',
      '【上下文】同一张图片中识别到的其他文字（仅供理解场景、语气和指代，不要翻译或复述）：',
    ];
    if (context.lines.length) {
      for (const line of context.lines) prompt.push(`- ${line}`);
    } else {
      prompt.push('（无）');
    }
    prompt.push(
      '',
      `【要翻译的文字】${text}`,
      '',
      '【约束要求】',
      ...rules.map((rule, index) => `${index + 1}. ${rule}`),
      '',
      '只输出【要翻译的文字】的译文，不要有任何额外说明。',
    );
    return prompt.join('\n');
  }

  function parseQualityTranslation(sourceText, context, rawContent) {
    let value = typeof rawContent === 'string' ? rawContent : '';
    value = value.replace(/<think\b[^>]*>[\s\S]*?<\/think>/gi, '');
    if (/<think\b/i.test(value)) value = '';
    value = value.replace(/^```(?:text|json)?\s*/i, '').replace(/\s*```$/, '');
    value = value
      .replace(/\r\n/g, '\n')
      .replace(/\r/g, '\n')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
    if (!value) return '';
    if (value.includes('【上下文】') || value.includes('【要翻译的文字】')) {
      throw new ProviderError('Index-Translate echoed the prompt', 'Index-Translate');
    }
    for (const line of context.lines) {
      if (line.length >= 8 && value.includes(line)) {
        throw new ProviderError('Index-Translate returned context text', 'Index-Translate');
      }
    }
    const maxLength = Math.min(1000, Math.max(120, sourceText.length * 8 + 80));
    if (value.length > maxLength) {
      throw new ProviderError('Index-Translate returned an unexpectedly long translation', 'Index-Translate');
    }
    return value;
  }

  function extractGoogleArray(data) {
    if (!Array.isArray(data) || !Array.isArray(data[0])) return null;
    const nested = [];
    const walk = (node) => {
      if (!Array.isArray(node)) return;
      if (typeof node[0] === 'string' && typeof node[1] === 'string') {
        nested.push({ text: node[0], source: node[1] });
        return;
      }
      for (const child of node) walk(child);
    };
    walk(data[0]);
    if (!nested.length) return null;
    return {
      text: nested.map((item) => item.text).join(''),
      detectedSource: normalizeDetectedSource(nested[0].source),
    };
  }

  async function googleSingleTranslate(text, targetLang) {
    const params = new URLSearchParams({
      client: 'gtx',
      sl: 'auto',
      tl: targetLang,
      dt: 't',
      dj: '1',
    });
    const response = await fetchWithTimeout(`${TRANSLATION_URL}?${params.toString()}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
      },
      body: `q=${encodeURIComponent(text)}`,
    });
    if (!response.ok) {
      throw new ProviderError(`Google Translate returned HTTP ${response.status}`, 'Google', response.status);
    }
    let data;
    try {
      data = await response.json();
    } catch {
      throw new ProviderError('Google Translate returned an unreadable response', 'Google');
    }
    if (!Array.isArray(data?.sentences)) {
      throw new ProviderError('Google Translate returned an unexpected response', 'Google');
    }
    const translated = data.sentences.map((sentence) => sentence?.trans || '').join('');
    if (!translated || !translated.trim()) {
      throw new ProviderError('Google Translate returned an empty translation', 'Google');
    }
    return {
      text: translated,
      detectedSource: normalizeDetectedSource(data.src),
      provider: 'Google',
    };
  }

  async function googleArrayTranslate(endpoint, client, text, targetLang) {
    const params = new URLSearchParams({
      client,
      sl: 'auto',
      tl: targetLang,
    });
    const response = await fetchWithTimeout(`${endpoint}?${params.toString()}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
      },
      body: `q=${encodeURIComponent(text)}`,
    });
    if (!response.ok) {
      throw new ProviderError(`Google Translate returned HTTP ${response.status}`, 'Google', response.status);
    }
    let data;
    try {
      data = await response.json();
    } catch {
      throw new ProviderError('Google Translate returned an unreadable response', 'Google');
    }
    const result = extractGoogleArray(data);
    if (!result?.text || !result.text.trim()) {
      throw new ProviderError('Google Translate returned an unexpected response', 'Google');
    }
    return result;
  }

  const googleProviders = [
    { label: 'Google', cooldownUntil: 0, translate: googleSingleTranslate },
    {
      label: 'Google fallback',
      cooldownUntil: 0,
      translate: (text, targetLang) => googleArrayTranslate(GOOGLE_FALLBACK_URL, 'gtx', text, targetLang),
    },
    {
      label: 'Google clients5',
      cooldownUntil: 0,
      translate: (text, targetLang) => googleArrayTranslate(GOOGLE_CLIENTS5_URL, 'dict-chrome-ex', text, targetLang),
    },
  ];

  async function googleChunk(text, targetLang) {
    let lastError = null;
    for (const provider of googleProviders) {
      if (provider.cooldownUntil > Date.now()) continue;
      try {
        return await provider.translate(text, targetLang);
      } catch (error) {
        lastError = error;
        if (error?.status === 429 || error?.status === 403) {
          provider.cooldownUntil = Date.now() + 30_000;
        }
        console.warn(`[LingoLens] ${provider.label} translation failed:`, error?.message || error);
      }
    }
    if (lastError) throw lastError;
    throw new ProviderError('All Google translation endpoints are cooling down', 'Google', 429);
  }

  async function googleTranslate(text, targetLang) {
    const chunks = splitForLimit(text, 4500);
    let translated = '';
    let detectedSource = null;
    for (const chunk of chunks) {
      if (!chunk.trim()) {
        translated += chunk;
        continue;
      }
      const result = await googleChunk(chunk, targetLang);
      translated += result.text;
      if (!detectedSource) detectedSource = result.detectedSource;
    }
    return { text: translated, detectedSource, provider: 'Google' };
  }

  async function myMemoryChunk(text, targetLang, sourceLang) {
    const request = async (source) => {
      const params = new URLSearchParams({
        q: text,
        langpair: `${source}|${targetLang}`,
      });
      const response = await fetchWithTimeout(`${MYMEMORY_URL}?${params.toString()}`, {
        method: 'GET',
        headers: { Accept: 'application/json' },
      });
      if (!response.ok) {
        throw new ProviderError(`MyMemory returned HTTP ${response.status}`, 'MyMemory', response.status);
      }
      let data;
      try {
        data = await response.json();
      } catch {
        throw new ProviderError('MyMemory returned an unreadable response', 'MyMemory');
      }
      const status = Number(data?.responseStatus);
      if (data?.quotaFinished || (Number.isFinite(status) && status >= 400)) {
        throw new ProviderError(
          data?.responseDetails || 'MyMemory quota or request limit reached',
          'MyMemory',
          Number.isFinite(status) ? status : 0,
        );
      }
      const translated = decodeBasicEntities(data?.responseData?.translatedText || '');
      if (!translated.trim()) {
        throw new ProviderError('MyMemory returned an empty translation', 'MyMemory');
      }
      return {
        text: translated,
        detectedSource: normalizeDetectedSource(data?.detectedLanguage || data?.responseData?.detectedLanguage),
        provider: 'MyMemory',
      };
    };

    try {
      return await request('Autodetect');
    } catch (error) {
      // MyMemory sometimes guesses a short word is already in the target
      // language and refuses to translate it. Retry with the known source
      // language (for example, the OCR language of an image).
      const sameLanguage = error?.status === 403 && /distinct languages/i.test(error?.message || '');
      if (!sourceLang || !sameLanguage) throw error;
      return request(sourceLang);
    }
  }

  async function myMemoryTranslate(text, targetLang, sourceLang) {
    const chunks = splitForLimit(text, 450);
    let translated = '';
    let detectedSource = null;
    for (const chunk of chunks) {
      if (!chunk.trim()) {
        translated += chunk;
        continue;
      }
      const result = await myMemoryChunk(chunk, targetLang, sourceLang);
      translated += result.text;
      if (!detectedSource) detectedSource = result.detectedSource;
    }
    return {
      text: translated,
      detectedSource: detectedSource || sourceLang || null,
      provider: 'MyMemory',
    };
  }

  async function qualityTranslate(text, targetLang, context, sourceLang) {
    const prompt = buildQualityPrompt(text, targetLang, context);
    const response = await fetchWithTimeout(
      QUALITY_TRANSLATION_URL,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          model: QUALITY_TRANSLATION_MODEL,
          messages: [{ role: 'user', content: prompt }],
          temperature: 0,
          max_tokens: 512,
          stream: false,
          chat_template_kwargs: { enable_thinking: false },
        }),
      },
      QUALITY_TRANSLATION_TIMEOUT_MS,
    );
    if (!response.ok) {
      throw new ProviderError(
        `Index-Translate returned HTTP ${response.status}`,
        'Index-Translate',
        response.status,
      );
    }
    let data;
    try {
      data = await response.json();
    } catch {
      throw new ProviderError('Index-Translate returned an unreadable response', 'Index-Translate');
    }
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content !== 'string') {
      throw new ProviderError('Index-Translate returned an unexpected response', 'Index-Translate');
    }
    return {
      text: parseQualityTranslation(text, context, content),
      detectedSource: sourceLang || null,
      provider: 'Index-Translate',
    };
  }

  async function translateUncached(text, targetLang, sourceLang, qualityContext = null) {
    if (sourceLang && LL.localeMatchesTarget(sourceLang, targetLang)) {
      return { text, detectedSource: sourceLang, provider: 'none' };
    }
    if (qualityContext && qualityCooldownUntil <= Date.now()) {
      try {
        return await qualityTranslate(text, targetLang, qualityContext, sourceLang);
      } catch (error) {
        const status = Number(error?.status) || 0;
        if (status >= 400 || error?.name === 'AbortError' || error?.name === 'TypeError') {
          qualityCooldownUntil = Date.now() + QUALITY_TRANSLATION_COOLDOWN_MS;
        }
        console.warn(
          '[LingoLens] Index-Translate quality translation failed:',
          error?.message || error,
        );
      }
    }
    let googleError = null;
    try {
      return await googleTranslate(text, targetLang);
    } catch (error) {
      googleError = error;
      console.warn('[LingoLens] Google translation failed:', error?.message || error);
    }
    try {
      return await myMemoryTranslate(text, targetLang, sourceLang);
    } catch (myMemoryError) {
      const message = googleError
        ? `No translation service was reachable. ${myMemoryError?.message || 'MyMemory failed.'}`
        : `Translation failed. ${myMemoryError?.message || 'MyMemory failed.'}`;
      throw new ProviderError(message, 'fallback', myMemoryError?.status || 0);
    }
  }

  async function translateWithRetries(text, targetLang, sourceLang, qualityContext = null) {
    let lastError = null;
    for (let attempt = 0; attempt <= TRANSLATION_RETRY_DELAYS.length; attempt += 1) {
      try {
        return await translateUncached(text, targetLang, sourceLang, qualityContext);
      } catch (error) {
        lastError = error;
        if (attempt < TRANSLATION_RETRY_DELAYS.length) {
          await new Promise((resolve) => setTimeout(resolve, TRANSLATION_RETRY_DELAYS[attempt]));
        }
      }
    }
    throw lastError;
  }

  function cacheTranslation(key, result) {
    if (translationCache.size >= MAX_TRANSLATION_CACHE) {
      const oldestKey = translationCache.keys().next().value;
      translationCache.delete(oldestKey);
    }
    translationCache.set(key, result);
  }

  function pumpTranslationQueue() {
    while (activeTranslations < TRANSLATION_CONCURRENCY && translationQueue.length) {
      const job = translationQueue.shift();
      activeTranslations += 1;
      job
        .fn()
        .then(job.resolve, job.reject)
        .finally(() => {
          activeTranslations -= 1;
          pumpTranslationQueue();
        });
    }
  }

  function scheduleTranslation(fn) {
    return new Promise((resolve, reject) => {
      translationQueue.push({ fn, resolve, reject });
      pumpTranslationQueue();
    });
  }

  async function translateText(text, targetLang, sourceLang, context) {
    if (mock) {
      if (sourceLang && LL.localeMatchesTarget(sourceLang, targetLang)) {
        return { text, detectedSource: sourceLang, provider: 'test' };
      }
      return { text: `[${targetLang}] ${text}`, detectedSource: sourceLang || null, provider: 'test' };
    }

    const qualityContext = normalizeQualityContext(context);
    const qualityScope = qualityContext ? qualityContextKey(qualityContext) : 'none';
    const key = `${targetLang}\u0000${sourceLang || 'auto'}\u0000${qualityScope}\u0000${text}`;
    if (translationCache.has(key)) {
      const cached = translationCache.get(key);
      // Refresh LRU position.
      translationCache.delete(key);
      translationCache.set(key, cached);
      return cached;
    }
    if (translationInflight.has(key)) return translationInflight.get(key);

    const promise = scheduleTranslation(async () => {
      const result = await translateWithRetries(text, targetLang, sourceLang, qualityContext);
      cacheTranslation(key, result);
      return result;
    })
      .catch((error) => {
        console.warn('[LingoLens] Translation failed after retries:', error?.message || error);
        throw error;
      })
      .finally(() => {
        translationInflight.delete(key);
      });

    translationInflight.set(key, promise);
    return promise;
  }

  async function translateMessage(message) {
    if (message?.type !== 'lingualens:translate') {
      return { ok: false, error: 'Unsupported request', code: 'INVALID_REQUEST' };
    }
    const text = typeof message.text === 'string' ? message.text : '';
    const targetLang = message.targetLang;
    const sourceLang = normalizeSourceLanguage(message.sourceLang);
    if (!text.trim() || text.length > MAX_TRANSLATION_LENGTH) {
      return { ok: false, error: 'Invalid translation request', code: 'INVALID_REQUEST' };
    }
    if (!isValidTarget(targetLang)) {
      return { ok: false, error: 'Unsupported target language', code: 'INVALID_TARGET' };
    }
    try {
      const result = await translateText(text, targetLang, sourceLang, message.context);
      return { ok: true, ...result };
    } catch (error) {
      return {
        ok: false,
        error: error?.message || 'Translation failed',
        code: 'TRANSLATION_FAILED',
      };
    }
  }

  return {
    translateMessage,
    translateText,
    isValidTarget,
    normalizeSourceLanguage,
  };
}
