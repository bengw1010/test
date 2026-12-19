import assert from 'node:assert/strict';
import '../src/injected/languages.js';

const { detectOcrLanguage, isoForOcr, tessForLocale } = globalThis.LingoLens;

const cases = [
  ['Japanese samples without a declared locale', { samples: ['これはテストです', '速く翻訳して'] }, 'jpn'],
  ['Simplified Chinese samples without a declared locale', { samples: ['这是一个测试', '请快速翻译'] }, 'chi_sim'],
  ['Traditional Chinese samples without a declared locale', { samples: ['這是一個測試', '請快速翻譯'] }, 'chi_tra'],
  ['Declared Japanese locale wins over English text', { declaredLocale: 'ja-JP', samples: ['Hello world'] }, 'jpn'],
  ['Declared Traditional Chinese locale', { declaredLocale: 'zh-TW', samples: ['Hello world'] }, 'chi_tra'],
  ['Latin text without CJK samples', { samples: ['Hello world'] }, 'eng'],
  ['Japanese top-level domain with no samples', { url: 'https://example.jp/chapter/1' }, 'jpn'],
  ['Taiwanese top-level domain with no samples', { url: 'https://example.tw/chapter/1' }, 'chi_tra'],
];

for (const [name, signals, expected] of cases) {
  assert.equal(detectOcrLanguage(signals), expected, name);
}

assert.equal(tessForLocale('zh-Hant'), 'chi_tra', 'zh-Hant maps to Traditional Chinese OCR');
assert.equal(tessForLocale('ja_JP'), 'jpn', 'ja_JP maps to Japanese OCR');
assert.equal(isoForOcr('jpn'), 'ja', 'Japanese OCR code maps to a page language');
assert.equal(isoForOcr('chi_sim'), 'zh-CN', 'Simplified Chinese OCR code maps to a page language');
assert.equal(isoForOcr('chi_tra'), 'zh-TW', 'Traditional Chinese OCR code maps to a page language');

console.log('Language detection checks passed');
