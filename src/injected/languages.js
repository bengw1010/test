/*
 * LingoLens shared configuration.
 *
 * Loaded as a classic script by the service worker, popup and content script,
 * so every context agrees on the same language tables and settings shape.
 */
(function initLingoLensShared(global) {
  'use strict';

  const TARGET_LANGUAGES = [
    { code: 'en', name: 'English', native: 'English' },
    { code: 'es', name: 'Spanish', native: 'Español' },
    { code: 'fr', name: 'French', native: 'Français' },
    { code: 'de', name: 'German', native: 'Deutsch' },
    { code: 'it', name: 'Italian', native: 'Italiano' },
    { code: 'pt', name: 'Portuguese', native: 'Português' },
    { code: 'nl', name: 'Dutch', native: 'Nederlands' },
    { code: 'pl', name: 'Polish', native: 'Polski' },
    { code: 'ru', name: 'Russian', native: 'Русский' },
    { code: 'uk', name: 'Ukrainian', native: 'Українська' },
    { code: 'tr', name: 'Turkish', native: 'Türkçe' },
    { code: 'ar', name: 'Arabic', native: 'العربية' },
    { code: 'he', name: 'Hebrew', native: 'עברית' },
    { code: 'hi', name: 'Hindi', native: 'हिन्दी' },
    { code: 'ja', name: 'Japanese', native: '日本語' },
    { code: 'ko', name: 'Korean', native: '한국어' },
    { code: 'zh-CN', name: 'Chinese (Simplified)', native: '简体中文' },
    { code: 'zh-TW', name: 'Chinese (Traditional)', native: '繁體中文' },
    { code: 'vi', name: 'Vietnamese', native: 'Tiếng Việt' },
    { code: 'th', name: 'Thai', native: 'ไทย' },
    { code: 'id', name: 'Indonesian', native: 'Bahasa Indonesia' },
    { code: 'ms', name: 'Malay', native: 'Bahasa Melayu' },
    { code: 'da', name: 'Danish', native: 'Dansk' },
    { code: 'fi', name: 'Finnish', native: 'Suomi' },
    { code: 'no', name: 'Norwegian', native: 'Norsk' },
    { code: 'sv', name: 'Swedish', native: 'Svenska' },
    { code: 'cs', name: 'Czech', native: 'Čeština' },
    { code: 'sk', name: 'Slovak', native: 'Slovenčina' },
    { code: 'ro', name: 'Romanian', native: 'Română' },
    { code: 'hu', name: 'Hungarian', native: 'Magyar' },
    { code: 'bg', name: 'Bulgarian', native: 'Български' },
    { code: 'hr', name: 'Croatian', native: 'Hrvatski' },
    { code: 'sr', name: 'Serbian', native: 'Српски' },
    { code: 'el', name: 'Greek', native: 'Ελληνικά' },
    { code: 'ca', name: 'Catalan', native: 'Català' },
    { code: 'sw', name: 'Swahili', native: 'Kiswahili' },
    { code: 'fa', name: 'Persian', native: 'فارسی' },
    { code: 'bn', name: 'Bengali', native: 'বাংলা' },
    { code: 'ur', name: 'Urdu', native: 'اردو' },
    { code: 'ta', name: 'Tamil', native: 'தமிழ்' },
    { code: 'te', name: 'Telugu', native: 'తెలుగు' },
  ];

  const OCR_LANGUAGES = [
    { code: 'eng', name: 'English' },
    { code: 'spa', name: 'Spanish' },
    { code: 'fra', name: 'French' },
    { code: 'deu', name: 'German' },
    { code: 'ita', name: 'Italian' },
    { code: 'por', name: 'Portuguese' },
    { code: 'nld', name: 'Dutch' },
    { code: 'pol', name: 'Polish' },
    { code: 'rus', name: 'Russian' },
    { code: 'ukr', name: 'Ukrainian' },
    { code: 'tur', name: 'Turkish' },
    { code: 'ara', name: 'Arabic' },
    { code: 'heb', name: 'Hebrew' },
    { code: 'hin', name: 'Hindi' },
    { code: 'jpn', name: 'Japanese' },
    { code: 'kor', name: 'Korean' },
    { code: 'chi_sim', name: 'Chinese (Simplified)' },
    { code: 'chi_tra', name: 'Chinese (Traditional)' },
    { code: 'vie', name: 'Vietnamese' },
    { code: 'tha', name: 'Thai' },
    { code: 'ind', name: 'Indonesian' },
    { code: 'msa', name: 'Malay' },
    { code: 'dan', name: 'Danish' },
    { code: 'fin', name: 'Finnish' },
    { code: 'nor', name: 'Norwegian' },
    { code: 'swe', name: 'Swedish' },
    { code: 'ces', name: 'Czech' },
    { code: 'slk', name: 'Slovak' },
    { code: 'ron', name: 'Romanian' },
    { code: 'hun', name: 'Hungarian' },
    { code: 'bul', name: 'Bulgarian' },
    { code: 'hrv', name: 'Croatian' },
    { code: 'srp', name: 'Serbian' },
    { code: 'ell', name: 'Greek' },
    { code: 'cat', name: 'Catalan' },
    { code: 'swa', name: 'Swahili' },
    { code: 'fas', name: 'Persian' },
    { code: 'ben', name: 'Bengali' },
    { code: 'urd', name: 'Urdu' },
    { code: 'tam', name: 'Tamil' },
    { code: 'tel', name: 'Telugu' },
  ];

  const TESS_BY_BASE = {
    en: 'eng', es: 'spa', fr: 'fra', de: 'deu', it: 'ita', pt: 'por',
    nl: 'nld', pl: 'pol', ru: 'rus', uk: 'ukr', tr: 'tur', ar: 'ara',
    he: 'heb', hi: 'hin', ja: 'jpn', ko: 'kor', vi: 'vie', th: 'tha',
    id: 'ind', ms: 'msa', da: 'dan', fi: 'fin', no: 'nor', nb: 'nor',
    nn: 'nor', sv: 'swe', cs: 'ces', sk: 'slk', ro: 'ron', hu: 'hun',
    bg: 'bul', hr: 'hrv', sr: 'srp', el: 'ell', ca: 'cat', sw: 'swa',
    fa: 'fas', bn: 'ben', ur: 'urd', ta: 'tam', te: 'tel',
  };

  const RTL_TARGETS = new Set(['ar', 'he', 'fa', 'ur']);

  const SCRIPT_PATTERNS = {
    kana: /[\u3040-\u30ff\u31f0-\u31ff\uff66-\uff9f]/g,
    han: /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g,
    hangul: /[\u1100-\u11ff\u3130-\u318f\uac00-\ud7af]/g,
    cyrillic: /[\u0400-\u052f]/g,
    latin: /[A-Za-z\u00c0-\u024f]/g,
    traditional: /[這個們說為與於後從時國會對開關實現產進動學經體讓還兒嗎麼樣點無愛電視話語讀寫車馬東門長間見問題頭風飛魚鳥龍龜]/g,
    simplified: /[这们说为与于后从时国会对开关实现产进动学经体让还儿吗么样点无爱电视话语读写车马东门长间见问题头风飞鱼鸟龙龟]/g,
  };

  const TARGET_CODES = new Set(TARGET_LANGUAGES.map((language) => language.code));
  const OCR_CODES = new Set(OCR_LANGUAGES.map((language) => language.code));

  const DEFAULT_SETTINGS = Object.freeze({
    targetLang: 'en',
    translatePage: true,
    translateImages: true,
    ocrLang: 'auto',
    overlayStyle: 'blend',
    // Live translation: new pages start translating as soon as they load.
    autoTranslate: true,
  });

  /** Normalize a BCP 47-ish locale string, e.g. "pt_BR" -> "pt-br". */
  function normalizeLocale(locale) {
    return String(locale || '').trim().replace(/_/g, '-').toLowerCase();
  }

  /** Map any locale to one of the bundled Tesseract language codes. */
  function tessForLocale(locale) {
    const value = normalizeLocale(locale);
    if (!value) return null;
    if (value === 'zh' || value.startsWith('zh-')) {
      if (/(hant|tw|hk|mo)/.test(value)) return 'chi_tra';
      return 'chi_sim';
    }
    if (value.startsWith('sr-latn') || value.startsWith('sr-latn-') || value.endsWith('-latn')) {
      return 'srp';
    }
    const base = value.split('-')[0];
    return TESS_BY_BASE[base] || null;
  }

  /**
   * Map a browser UI locale to a target language offered by the popup.
   * Falls back to English for locales we do not translate into.
   */
  function matchTargetLocale(locale) {
    const value = normalizeLocale(locale);
    if (!value) return 'en';
    if (value === 'zh' || value.startsWith('zh-')) {
      if (/(hant|tw|hk|mo)/.test(value)) return 'zh-TW';
      return 'zh-CN';
    }
    const base = value.split('-')[0];
    const exact = TARGET_LANGUAGES.find((language) => language.code === value);
    if (exact) return exact.code;
    const byBase = TARGET_LANGUAGES.find(
      (language) => language.code.toLowerCase() === base,
    );
    return byBase ? byBase.code : 'en';
  }

  function defaultSettingsForLocale(locale) {
    return {
      ...DEFAULT_SETTINGS,
      targetLang: matchTargetLocale(locale || 'en'),
    };
  }

  /** Coerce untrusted storage/messages into a complete, valid settings object. */
  function normalizeSettings(raw) {
    const source = raw && typeof raw === 'object' ? raw : {};
    const targetLang = TARGET_CODES.has(source.targetLang)
      ? source.targetLang
      : DEFAULT_SETTINGS.targetLang;
    const ocrLang = source.ocrLang === 'auto' || OCR_CODES.has(source.ocrLang)
      ? source.ocrLang
      : DEFAULT_SETTINGS.ocrLang;
    const overlayStyle = ['blend', 'dark', 'light'].includes(source.overlayStyle)
      ? source.overlayStyle
      : DEFAULT_SETTINGS.overlayStyle;
    return {
      targetLang,
      translatePage: source.translatePage !== false,
      translateImages: source.translateImages !== false,
      ocrLang,
      overlayStyle,
      autoTranslate: source.autoTranslate !== false,
    };
  }

  /** Stable string used to tell whether a live update would change anything. */
  function settingsSignature(raw) {
    const settings = normalizeSettings(raw);
    return JSON.stringify([
      settings.targetLang,
      settings.translatePage,
      settings.translateImages,
      settings.ocrLang,
      settings.overlayStyle,
      settings.autoTranslate,
    ]);
  }

  /**
   * Map a Tesseract language code to the matching ISO-style target code.
   * Image OCR knows its source language, so translators can use this hint
   * instead of guessing from a single ambiguous word.
   */
  function isoForOcr(code) {
    const ocr = OCR_LANGUAGES.find((language) => language.code === code);
    if (!ocr) return null;
    const target = TARGET_LANGUAGES.find((language) => language.name === ocr.name);
    return target ? target.code : null;
  }

  function isRtlTarget(targetLang) {
    return RTL_TARGETS.has(String(targetLang || '').split('-')[0]);
  }

  /** True when a declared page locale already uses the selected target language. */
  function localeMatchesTarget(locale, targetLang) {
    const page = normalizeLocale(locale);
    const target = normalizeLocale(targetLang);
    if (!page || !target) return false;
    const pageBase = page.split('-')[0];
    const targetBase = target.split('-')[0];
    if (pageBase !== targetBase) return false;
    if (pageBase === 'zh') {
      if (page === 'zh' && !target.includes('-')) return true;
      if (page === 'zh' && targetBase === 'zh') {
        // A bare "zh" declaration is ambiguous. Treat it as matching only the
        // simplified target, which is the common default for web content.
        return target === 'zh-cn';
      }
      const pageTraditional = /(hant|tw|hk|mo)/.test(page);
      const targetTraditional = /(hant|tw|hk|mo)/.test(target);
      return pageTraditional === targetTraditional;
    }
    return true;
  }

  function isSupportedPageUrl(url) {
    if (!url) return false;
    try {
      const parsed = new URL(url);
      return /^(https?|file):$/.test(parsed.protocol);
    } catch {
      return false;
    }
  }

  function countScript(text, pattern) {
    return (String(text || '').match(pattern) || []).length;
  }

  /**
   * Infer a page's OCR language from an address when there is no usable
   * declared locale. These are only weak hints; visible page text wins.
   */
  function ocrFromUrl(rawUrl) {
    const value = String(rawUrl || '').trim().toLowerCase();
    if (!value) return null;
    let hostname = '';
    let pathname = '';
    let search = '';
    try {
      const parsed = new URL(value);
      hostname = parsed.hostname;
      pathname = parsed.pathname;
      search = parsed.search;
    } catch {
      hostname = value;
    }
    if (/(^|\.)(ja|jp)\./.test(hostname) || /\.jp$/.test(hostname)) return 'jpn';
    if (/(^|\.)(zh-tw|zh-hk|tw|hk|mo)\./.test(hostname) || /\.(tw|hk|mo)$/.test(hostname)) {
      return 'chi_tra';
    }
    if (/(^|\.)(zh|cn)\./.test(hostname) || /\.cn$/.test(hostname)) return 'chi_sim';
    const context = `${pathname}${search}`;
    if (/(^|[/?&_=-])(ja|jp)([/?&_=-]|$)/.test(context)) return 'jpn';
    if (/(^|[/?&_=-])(zh-tw|zh-hk|zh-hant|tw|hk)([/?&_=-]|$)/.test(context)) return 'chi_tra';
    if (/(^|[/?&_=-])(zh|zh-cn|zh-hans|cn)([/?&_=-]|$)/.test(context)) return 'chi_sim';
    return null;
  }

  /**
   * Pick the image OCR model for auto mode without running an extra OCR pass.
   *
   * An explicit, valid page locale is trusted. Only when it is missing or
   * unrecognised do we inspect weighted visible-text samples (title, headings,
   * alt text, a body excerpt) and then URL hints. This keeps language switching
   * to a minimum while still handling Japanese/Chinese pages that omit lang.
   */
  function detectOcrLanguage(signals) {
    const source = signals && typeof signals === 'object' ? signals : {};
    const declaredOcr = tessForLocale(source.declaredLocale);
    if (declaredOcr) return declaredOcr;

    let kana = 0;
    let han = 0;
    let hangul = 0;
    let cyrillic = 0;
    let latin = 0;
    let traditional = 0;
    let simplified = 0;
    const samples = Array.isArray(source.samples) ? source.samples : [];
    for (const sample of samples) {
      if (sample == null) continue;
      const text = String(typeof sample === 'string' ? sample : sample.text || '').slice(0, 4000);
      if (!text) continue;
      const numericWeight = typeof sample === 'object' ? Number(sample.weight) : 1;
      const weight = Number.isFinite(numericWeight) ? Math.min(8, Math.max(0, numericWeight)) : 1;
      if (!weight) continue;
      kana += countScript(text, SCRIPT_PATTERNS.kana) * weight;
      han += countScript(text, SCRIPT_PATTERNS.han) * weight;
      hangul += countScript(text, SCRIPT_PATTERNS.hangul) * weight;
      cyrillic += countScript(text, SCRIPT_PATTERNS.cyrillic) * weight;
      latin += countScript(text, SCRIPT_PATTERNS.latin) * weight;
      traditional += countScript(text, SCRIPT_PATTERNS.traditional) * weight;
      simplified += countScript(text, SCRIPT_PATTERNS.simplified) * weight;
    }

    const letters = kana + han + hangul + cyrillic + latin;
    const fromUrl = ocrFromUrl(source.url);
    if (letters < 2) return fromUrl || 'eng';

    const cjk = kana + han;
    if (cjk >= 2 && cjk / letters >= 0.2) {
      if (kana >= 2 && (kana / cjk >= 0.03 || han < 4)) return 'jpn';
      if (han >= 4) {
        if (traditional >= 2 && traditional > simplified * 1.5) return 'chi_tra';
        if (simplified >= 2 && simplified > traditional * 1.5) return 'chi_sim';
        if (fromUrl === 'chi_tra' || fromUrl === 'chi_sim') return fromUrl;
        if (fromUrl === 'jpn') return 'jpn';
        return 'chi_sim';
      }
    }
    if (hangul >= 4 && hangul / letters >= 0.25) return 'kor';
    if (cyrillic >= 4 && cyrillic / letters >= 0.25) return 'rus';
    if (latin / letters >= 0.25) return 'eng';
    return fromUrl || 'eng';
  }

  global.LingoLens = Object.freeze({
    TARGET_LANGUAGES,
    OCR_LANGUAGES,
    DEFAULT_SETTINGS,
    normalizeLocale,
    tessForLocale,
    matchTargetLocale,
    defaultSettingsForLocale,
    normalizeSettings,
    settingsSignature,
    isoForOcr,
    isRtlTarget,
    localeMatchesTarget,
    isSupportedPageUrl,
    detectOcrLanguage,
  });
})(globalThis);
