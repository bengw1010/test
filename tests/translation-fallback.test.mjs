import assert from 'node:assert/strict';
import { createTranslationService } from '../src/main/translation.js';

const LL = {
  TARGET_LANGUAGES: [
    { code: 'zh-TW' },
    { code: 'en', name: 'English', native: 'English' },
  ],
  localeMatchesTarget: () => false,
};

const json = (value, status = 200) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });

async function runScenario(name, fetchHandler, run) {
  const realFetch = globalThis.fetch;
  const realWarn = console.warn;
  globalThis.fetch = fetchHandler;
  console.warn = () => {};
  try {
    const service = createTranslationService(LL);
    await run(service);
    console.log('PASS', name);
  } finally {
    globalThis.fetch = realFetch;
    console.warn = realWarn;
  }
}

await runScenario(
  'primary Google endpoint succeeds',
  async (url) => {
    assert.match(url, /translate_a\/single/);
    return json({ sentences: [{ trans: 'Hola' }], src: 'en' });
  },
  async (service) => {
    const result = await service.translateMessage({
      type: 'lingualens:translate',
      text: 'Hello',
      targetLang: 'zh-TW',
    });
    assert.equal(result.ok, true);
    assert.equal(result.text, 'Hola');
    assert.equal(result.provider, 'Google');
  },
);

const primaryLimited = { single: 0, fallback: 0, clients5: 0, memory: 0 };
await runScenario(
  'primary 429 falls back to translate_a/t and keeps using it during cooldown',
  async (url) => {
    if (url.includes('/translate_a/single')) {
      primaryLimited.single += 1;
      return new Response('', { status: 429 });
    }
    if (url.includes('clients5.google.com/translate_a/t')) {
      primaryLimited.clients5 += 1;
      return json([['clients5', 'en']]);
    }
    if (url.includes('translate.googleapis.com/translate_a/t')) {
      primaryLimited.fallback += 1;
      return json([['fallback', 'en']]);
    }
    if (url.includes('api.mymemory.translated.net')) {
      primaryLimited.memory += 1;
      return json({
        responseStatus: 200,
        responseData: { translatedText: 'memory' },
        detectedLanguage: 'en',
      });
    }
    throw new Error(`unexpected URL ${url}`);
  },
  async (service) => {
    const first = await service.translateMessage({
      type: 'lingualens:translate',
      text: 'Hello',
      targetLang: 'zh-TW',
    });
    assert.equal(first.ok, true);
    assert.equal(first.text, 'fallback');
    assert.equal(primaryLimited.single, 1);
    assert.equal(primaryLimited.fallback, 1);
    assert.equal(primaryLimited.clients5, 0);
    assert.equal(primaryLimited.memory, 0);

    const second = await service.translateMessage({
      type: 'lingualens:translate',
      text: 'Goodbye',
      targetLang: 'zh-TW',
    });
    assert.equal(second.ok, true);
    assert.equal(second.text, 'fallback');
    assert.equal(primaryLimited.single, 1, 'primary stays in cooldown');
    assert.equal(primaryLimited.fallback, 2, 'second request uses healthy fallback');
  },
);

const thirdEndpoint = { single: 0, fallback: 0, clients5: 0 };
await runScenario(
  'clients5 endpoint is used when both translate.googleapis.com endpoints are limited',
  async (url) => {
    if (url.includes('api.mymemory.translated.net')) {
      throw new Error('MyMemory should not be needed');
    }
    if (url.includes('/translate_a/single')) {
      thirdEndpoint.single += 1;
      return new Response('', { status: 429 });
    }
    if (url.includes('clients5.google.com/translate_a/t')) {
      thirdEndpoint.clients5 += 1;
      return json([['clients5', 'en']]);
    }
    if (url.includes('translate.googleapis.com/translate_a/t')) {
      thirdEndpoint.fallback += 1;
      return new Response('', { status: 429 });
    }
    throw new Error(`unexpected URL ${url}`);
  },
  async (service) => {
    const result = await service.translateMessage({
      type: 'lingualens:translate',
      text: 'Hello',
      targetLang: 'zh-TW',
    });
    assert.equal(result.ok, true);
    assert.equal(result.text, 'clients5');
    assert.deepEqual(thirdEndpoint, { single: 1, fallback: 1, clients5: 1 });
  },
);

const allLimited = { single: 0, fallback: 0, clients5: 0, memory: 0 };
await runScenario(
  'all Google endpoints failing falls through to MyMemory',
  async (url) => {
    if (url.includes('/translate_a/single')) {
      allLimited.single += 1;
      return new Response('', { status: 429 });
    }
    if (url.includes('clients5.google.com/translate_a/t')) {
      allLimited.clients5 += 1;
      return new Response('', { status: 429 });
    }
    if (url.includes('translate.googleapis.com/translate_a/t')) {
      allLimited.fallback += 1;
      return new Response('', { status: 429 });
    }
    if (url.includes('api.mymemory.translated.net')) {
      allLimited.memory += 1;
      return json({
        responseStatus: 200,
        responseData: { translatedText: 'memory' },
        detectedLanguage: 'en',
      });
    }
    throw new Error(`unexpected URL ${url}`);
  },
  async (service) => {
    const result = await service.translateMessage({
      type: 'lingualens:translate',
      text: 'Hello',
      targetLang: 'zh-TW',
    });
    assert.equal(result.ok, true);
    assert.equal(result.text, 'memory');
    assert.equal(allLimited.single, 1);
    assert.equal(allLimited.fallback, 1);
    assert.equal(allLimited.clients5, 1);
    assert.equal(allLimited.memory, 1);
  },
);

const qualityCalls = [];
await runScenario(
  'image context routes through Index-Translate before Google',
  async (url, options) => {
    if (url.includes('index-translate.bilibili.com/v1/chat/completions')) {
      qualityCalls.push({ url, options });
      return json({ choices: [{ message: { content: "Let's hit up the ramen dojo!" } }] });
    }
    throw new Error(`unexpected URL ${url}`);
  },
  async (service) => {
    const result = await service.translateMessage({
      type: 'lingualens:translate',
      text: 'ラーメン道場行こ',
      targetLang: 'en',
      sourceLang: 'ja',
      context: {
        kind: 'image',
        lines: ['来週の土曜じゃね', '次のフットサルいつだっけ'],
      },
    });
    assert.equal(result.ok, true);
    assert.equal(result.provider, 'Index-Translate');
    assert.equal(result.text, "Let's hit up the ramen dojo!");
    assert.equal(qualityCalls.length, 1);
    const body = JSON.parse(qualityCalls[0].options.body);
    assert.equal(body.model, 'Index-Translate-35B-A3B');
    assert.equal(body.temperature, 0);
    assert.equal(body.max_tokens, 512);
    assert.equal(body.chat_template_kwargs.enable_thinking, false);
    assert.match(body.messages[0].content, /【上下文】[\s\S]*来週の土曜じゃね/);
    assert.match(body.messages[0].content, /【要翻译的文字】ラーメン道場行こ/);
    assert.match(body.messages[0].content, /翻译成English/);
    assert.match(body.messages[0].content, /I'm/);
  },
);

const qualityFailureCalls = { quality: 0, google: 0 };
await runScenario(
  'quality provider failures fall back to Google and cool down',
  async (url) => {
    if (url.includes('index-translate.bilibili.com')) {
      qualityFailureCalls.quality += 1;
      return new Response('', { status: 500 });
    }
    if (url.includes('/translate_a/single')) {
      qualityFailureCalls.google += 1;
      return json({ sentences: [{ trans: 'It is Friday' }], src: 'ja' });
    }
    throw new Error(`unexpected URL ${url}`);
  },
  async (service) => {
    const context = { kind: 'image', lines: ['次のフットサルいつだっけ'] };
    const first = await service.translateMessage({
      type: 'lingualens:translate',
      text: '今日は金曜日',
      targetLang: 'en',
      sourceLang: 'ja',
      context,
    });
    assert.equal(first.ok, true);
    assert.equal(first.provider, 'Google');
    assert.equal(first.text, 'It is Friday');
    const second = await service.translateMessage({
      type: 'lingualens:translate',
      text: '明日は土曜日',
      targetLang: 'en',
      sourceLang: 'ja',
      context,
    });
    assert.equal(second.ok, true);
    assert.equal(second.provider, 'Google');
    assert.equal(qualityFailureCalls.quality, 1, 'quality provider is cooling down after HTTP failure');
    assert.equal(qualityFailureCalls.google, 2);
  },
);

const contextCacheCalls = { quality: 0 };
await runScenario(
  'image context participates in the cache key',
  async (url, options) => {
    if (url.includes('index-translate.bilibili.com')) {
      contextCacheCalls.quality += 1;
      const prompt = JSON.parse(options.body).messages[0].content;
      return json({
        choices: [{ message: { content: prompt.includes('Context A') ? 'Translation A' : 'Translation B' } }],
      });
    }
    throw new Error(`unexpected URL ${url}`);
  },
  async (service) => {
    const make = (line) =>
      service.translateMessage({
        type: 'lingualens:translate',
        text: '同じ台詞',
        targetLang: 'en',
        sourceLang: 'ja',
        context: { kind: 'image', lines: [line] },
      });
    const first = await make('Context A');
    const second = await make('Context B');
    assert.equal(first.text, 'Translation A');
    assert.equal(second.text, 'Translation B');
    assert.equal(contextCacheCalls.quality, 2);
  },
);
