# Third-party notices — LingoLens Desktop

LingoLens Desktop bundles open-source components. This summary lists the main
components; the packaged app also includes license files at the root of the
Electron distribution and under `resources/app/node_modules` for its npm
dependencies.

## Electron and Chromium

- Electron 45.8.1 — MIT License — <https://github.com/electron/electron>
- Electron bundles Chromium and other third-party software. See `LICENSE` and
  `LICENSES.chromium.html` at the root of the packaged app.

## Tesseract.js and Tesseract.js core

- Tesseract.js 7.0.0 — Apache License 2.0 — <https://github.com/naptha/tesseract.js>
- The local OCR worker and LSTM WebAssembly builds ship with the app through
  `tesseract.js` and `tesseract.js-core`.
- License text: `src/assets/licenses/tesseract.js-LICENSE.md`.

## Tesseract language models

- Models from `tessdata_best`, distributed through the
  `@tesseract.js-data/<language>/4.0.0_best_int` npm packages.
- License: Apache License 2.0.
- Files: one `*.traineddata.gz` model per supported OCR language under
  `src/assets/ocr-lang/` (41 language packs).

## PP-OCRv6_manga

- PP-OCRv6_manga detection and recognition models — Apache License 2.0 —
  <https://huggingface.co/Kellenok/PP-OCRv6_manga>
- Used for Japanese and Chinese manga image OCR.
- Files: `src/assets/ocr-manga/manga_det.onnx`,
  `src/assets/ocr-manga/manga_rec.onnx`, and
  `src/assets/ocr-manga/ppocrv6_dict.txt`.
- License text: `src/assets/licenses/pp-ocrv6-manga-LICENSE.txt`.

## ONNX Runtime

- ONNX Runtime 1.23.2 (`onnxruntime-node`) — MIT License —
  <https://github.com/microsoft/onnxruntime>
- Provides local inference for the PP-OCRv6_manga OCR models on Windows x64.
- License text: `src/assets/licenses/onnxruntime-LICENSE.txt`.

## sharp

- sharp 0.35.6 — Apache License 2.0 — <https://github.com/lovell/sharp>
- The Windows x64 native package `@img/sharp-win32-x64` is bundled for image
  preparation before OCR. License files are included under `node_modules`.

## Other npm dependencies

Other runtime dependencies (for example `node-fetch`, `bmp-js`, `detect-libc`,
`semver`, and the Tesseract.js helpers) include their license files in
`resources/app/node_modules`.

## Translation services

LingoLens calls public translation endpoints at runtime. Their code is not
bundled.

- Bilibili Index-Translate API: `https://index-translate.bilibili.com/v1/chat/completions`, model `Index-Translate-35B-A3B` — <https://github.com/bilibili/Index-Translate> (Apache License 2.0). Used at runtime for context-aware image-text translation; the service code and model weights are not bundled.
- Google Translate web endpoint: `https://translate.googleapis.com/translate_a/single`
- MyMemory translation API: `https://api.mymemory.translated.net/get`

These are third-party services with their own availability and usage limits.
LingoLens is not affiliated with or endorsed by these services.
