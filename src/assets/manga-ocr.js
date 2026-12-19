/* global ort */
/*
 * PP-OCRv6_manga engine for LingoLens.
 *
 * Environment-neutral: callers supply an ONNX Runtime implementation, the
 * model bytes and a dictionary string. The engine works on plain RGB pixel
 * buffers so the same code runs in Electron's main process and the extension's
 * offscreen document.
 */

const DEFAULT_OPTIONS = {
  detectionLongSide: 960,
  detectionThreshold: 0.15,
  boxThreshold: 0.25,
  unclipRatio: 1.4,
  minimumBoxSide: 5,
  recognitionHeight: 48,
};

const CJK_CHAR = /[\u3040-\u30ff\u31f0-\u31ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/;
const CJK_TEXT = /[\u3040-\u30ff\u31f0-\u31ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g;

const DETECTION_MEAN = [0.485, 0.456, 0.406];
const DETECTION_STD = [0.229, 0.224, 0.225];

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

export function buildVocab(dictText) {
  const lines = String(dictText || '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  return ['blank', ...lines, ' '];
}

export function resizeRgbBilinear(source, sourceWidth, sourceHeight, targetWidth, targetHeight) {
  if (sourceWidth === targetWidth && sourceHeight === targetHeight) return source;
  const output = new Uint8Array(targetWidth * targetHeight * 3);
  const x0s = new Int32Array(targetWidth);
  const x1s = new Int32Array(targetWidth);
  const xWeights = new Float32Array(targetWidth);
  for (let x = 0; x < targetWidth; x += 1) {
    const sx = (x + 0.5) * sourceWidth / targetWidth - 0.5;
    const x0 = clamp(Math.floor(sx), 0, sourceWidth - 1);
    x0s[x] = x0;
    x1s[x] = Math.min(sourceWidth - 1, x0 + 1);
    xWeights[x] = clamp(sx - x0, 0, 1);
  }
  for (let y = 0; y < targetHeight; y += 1) {
    const sy = (y + 0.5) * sourceHeight / targetHeight - 0.5;
    const y0 = clamp(Math.floor(sy), 0, sourceHeight - 1);
    const y1 = Math.min(sourceHeight - 1, y0 + 1);
    const wy = clamp(sy - y0, 0, 1);
    const row0 = y0 * sourceWidth * 3;
    const row1 = y1 * sourceWidth * 3;
    for (let x = 0; x < targetWidth; x += 1) {
      const wx = xWeights[x];
      const left0 = row0 + x0s[x] * 3;
      const right0 = row0 + x1s[x] * 3;
      const left1 = row1 + x0s[x] * 3;
      const right1 = row1 + x1s[x] * 3;
      const out = (y * targetWidth + x) * 3;
      for (let c = 0; c < 3; c += 1) {
        const top = source[left0 + c] * (1 - wx) + source[right0 + c] * wx;
        const bottom = source[left1 + c] * (1 - wx) + source[right1 + c] * wx;
        output[out + c] = Math.round(top * (1 - wy) + bottom * wy);
      }
    }
  }
  return output;
}

function buildDetectionInput(rgb, width, height, targetWidth, targetHeight) {
  const resized = resizeRgbBilinear(rgb, width, height, targetWidth, targetHeight);
  const pixels = targetWidth * targetHeight;
  const input = new Float32Array(pixels * 3);
  for (let i = 0, p = 0; i < resized.length; i += 3, p += 1) {
    const red = resized[i];
    const green = resized[i + 1];
    const blue = resized[i + 2];
    input[p] = ((blue / 255) - DETECTION_MEAN[0]) / DETECTION_STD[0];
    input[pixels + p] = ((green / 255) - DETECTION_MEAN[1]) / DETECTION_STD[1];
    input[pixels * 2 + p] = ((red / 255) - DETECTION_MEAN[2]) / DETECTION_STD[2];
  }
  return input;
}

function detectionSize(width, height, longSide) {
  let ratio;
  if (Math.max(width, height) / Math.min(width, height) > 2) {
    ratio = Math.min(1, Math.sqrt(0.75 * longSide * longSide / (width * height)));
  } else {
    ratio = longSide / Math.max(width, height);
  }
  return {
    width: Math.max(32, Math.round(width * ratio / 32) * 32),
    height: Math.max(32, Math.round(height * ratio / 32) * 32),
  };
}

export function detectBoxes(probabilityMap, detWidth, detHeight, imageWidth, imageHeight, options = {}) {
  const threshold = options.detectionThreshold ?? DEFAULT_OPTIONS.detectionThreshold;
  const boxThreshold = options.boxThreshold ?? DEFAULT_OPTIONS.boxThreshold;
  const unclipRatio = options.unclipRatio ?? DEFAULT_OPTIONS.unclipRatio;
  const minimumBoxSide = options.minimumBoxSide ?? DEFAULT_OPTIONS.minimumBoxSide;
  const labels = new Int32Array(detWidth * detHeight).fill(-1);
  const stack = new Int32Array(detWidth * detHeight);
  const components = [];
  for (let seed = 0; seed < probabilityMap.length; seed += 1) {
    if (probabilityMap[seed] <= threshold || labels[seed] !== -1) continue;
    const componentId = components.length;
    let top = 0;
    stack[top++] = seed;
    labels[seed] = componentId;
    let minX = detWidth;
    let maxX = -1;
    let minY = detHeight;
    let maxY = -1;
    let count = 0;
    let sum = 0;
    while (top > 0) {
      const index = stack[--top];
      const x = index % detWidth;
      const y = (index - x) / detWidth;
      count += 1;
      sum += probabilityMap[index];
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      for (let dy = -1; dy <= 1; dy += 1) {
        for (let dx = -1; dx <= 1; dx += 1) {
          if (dx === 0 && dy === 0) continue;
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || nx >= detWidth || ny < 0 || ny >= detHeight) continue;
          const neighbor = ny * detWidth + nx;
          if (probabilityMap[neighbor] > threshold && labels[neighbor] === -1) {
            labels[neighbor] = componentId;
            stack[top++] = neighbor;
          }
        }
      }
    }
    components.push({ minX, maxX, minY, maxY, count, meanScore: sum / count });
  }
  const boxes = [];
  for (const component of components) {
    if (component.meanScore < boxThreshold) continue;
    const boxWidth = component.maxX - component.minX + 1;
    const boxHeight = component.maxY - component.minY + 1;
    const expand = component.count * unclipRatio / (2 * (boxWidth + boxHeight));
    const x0 = Math.max(0, Math.round((component.minX - expand) / detWidth * imageWidth));
    const y0 = Math.max(0, Math.round((component.minY - expand) / detHeight * imageHeight));
    const x1 = Math.min(imageWidth, Math.round((component.maxX + 1 + expand) / detWidth * imageWidth));
    const y1 = Math.min(imageHeight, Math.round((component.maxY + 1 + expand) / detHeight * imageHeight));
    if (x1 <= x0 || y1 <= y0) continue;
    if (Math.min(x1 - x0, y1 - y0) < minimumBoxSide) continue;
    boxes.push({ x0, y0, x1, y1 });
  }
  boxes.sort((left, right) => left.y0 - right.y0 || left.x0 - right.x0);
  return boxes;
}

function cropRgb(source, width, x0, y0, x1, y1) {
  const cropWidth = x1 - x0;
  const cropHeight = y1 - y0;
  const crop = new Uint8Array(cropWidth * cropHeight * 3);
  for (let y = 0; y < cropHeight; y += 1) {
    const start = ((y0 + y) * width + x0) * 3;
    crop.set(source.subarray(start, start + cropWidth * 3), y * cropWidth * 3);
  }
  return crop;
}

function rotateCcwRgb(source, width, height) {
  const output = new Uint8Array(width * height * 3);
  const rotatedWidth = height;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const sourceIndex = (y * width + x) * 3;
      const destX = y;
      const destY = width - 1 - x;
      const destIndex = (destY * rotatedWidth + destX) * 3;
      output[destIndex] = source[sourceIndex];
      output[destIndex + 1] = source[sourceIndex + 1];
      output[destIndex + 2] = source[sourceIndex + 2];
    }
  }
  return output;
}

function buildRecognitionInput(crop, width, height, recognitionHeight) {
  const resized = resizeRgbBilinear(crop, width, height, Math.max(16, Math.round(recognitionHeight * width / Math.max(1, height))), recognitionHeight);
  const targetWidth = resized.length / (recognitionHeight * 3);
  const pixels = targetWidth * recognitionHeight;
  const input = new Float32Array(pixels * 3);
  for (let i = 0, p = 0; i < resized.length; i += 3, p += 1) {
    const red = resized[i];
    const green = resized[i + 1];
    const blue = resized[i + 2];
    input[p] = (blue / 127.5) - 1;
    input[pixels + p] = (green / 127.5) - 1;
    input[pixels * 2 + p] = (red / 127.5) - 1;
  }
  return { input, targetWidth };
}

function decodeCtc(probabilities, timeSteps, vocabSize, vocab) {
  let text = '';
  let previous = -1;
  let probabilitySum = 0;
  let tokenCount = 0;
  for (let t = 0; t < timeSteps; t += 1) {
    let best = 0;
    let bestValue = -Infinity;
    const base = t * vocabSize;
    for (let v = 0; v < vocabSize; v += 1) {
      const value = probabilities[base + v];
      if (value > bestValue) {
        bestValue = value;
        best = v;
      }
    }
    if (best !== 0 && best !== previous) {
      text += vocab[best] ?? '';
      probabilitySum += bestValue;
      tokenCount += 1;
    }
    previous = best;
  }
  const confidence = tokenCount ? Math.min(100, Math.max(0, (probabilitySum / tokenCount) * 100)) : 0;
  return { text, confidence };
}

function isVerticalLine(line) {
  const width = line.bbox.x1 - line.bbox.x0;
  const height = line.bbox.y1 - line.bbox.y0;
  return height > width * 1.18;
}

function lineFontSize(line) {
  const width = line.bbox.x1 - line.bbox.x0;
  const height = line.bbox.y1 - line.bbox.y0;
  return isVerticalLine(line) ? width : height;
}

export function filterFuriganaLines(lines) {
  if (!Array.isArray(lines) || lines.length < 2) return Array.isArray(lines) ? lines : [];
  const remove = new Set();
  for (let i = 0; i < lines.length; i += 1) {
    for (let j = i + 1; j < lines.length; j += 1) {
      const first = lines[i];
      const second = lines[j];
      const firstVertical = isVerticalLine(first);
      const secondVertical = isVerticalLine(second);
      if (firstVertical !== secondVertical) continue;
      const firstBox = first.bbox;
      const secondBox = second.bbox;
      const firstWidth = firstBox.x1 - firstBox.x0;
      const firstHeight = firstBox.y1 - firstBox.y0;
      const secondWidth = secondBox.x1 - secondBox.x0;
      const secondHeight = secondBox.y1 - secondBox.y0;
      const firstFont = firstVertical ? firstWidth : firstHeight;
      const secondFont = secondVertical ? secondWidth : secondHeight;
      if (Math.max(firstFont, secondFont) <= 0) continue;
      const ratio = Math.min(firstFont, secondFont) / Math.max(firstFont, secondFont);
      if (ratio >= 0.65) continue;
      if (firstVertical) {
        const gapX = Math.max(firstBox.x0, secondBox.x0) - Math.min(firstBox.x1, secondBox.x1);
        const maxGap = Math.max(6, 0.40 * Math.max(firstFont, secondFont));
        if (gapX > maxGap) continue;
        const overlapY = Math.min(firstBox.y1, secondBox.y1) - Math.max(firstBox.y0, secondBox.y0);
        if (overlapY < 0.35 * Math.min(firstHeight, secondHeight)) continue;
      } else {
        const gapY = Math.max(firstBox.y0, secondBox.y0) - Math.min(firstBox.y1, secondBox.y1);
        const maxGap = Math.max(6, 0.40 * Math.max(firstFont, secondFont));
        if (gapY > maxGap) continue;
        const overlapX = Math.min(firstBox.x1, secondBox.x1) - Math.max(firstBox.x0, secondBox.x0);
        if (overlapX < 0.35 * Math.min(firstWidth, secondWidth)) continue;
      }
      if (firstFont < secondFont) remove.add(first);
      else remove.add(second);
    }
  }
  return remove.size ? lines.filter((line) => !remove.has(line)) : lines;
}

function joinTextParts(parts, separator = '') {
  let text = '';
  for (const part of parts) {
    const value = String(part || '').trim();
    if (!value) continue;
    if (!text) {
      text = value;
      continue;
    }
    const previous = text[text.length - 1];
    const next = value[0];
    text +=
      separator === '' && (CJK_CHAR.test(previous) || CJK_CHAR.test(next))
        ? value
        : ` ${value}`;
  }
  return text.replace(/\s+/g, ' ').trim();
}

export function groupVerticalLines(lines) {
  if (!Array.isArray(lines) || !lines.length) return [];
  const vertical = [];
  const horizontal = [];
  for (const line of lines) {
    const width = line.bbox.x1 - line.bbox.x0;
    const height = line.bbox.y1 - line.bbox.y0;
    if (height > width * 1.18) vertical.push(line);
    else horizontal.push(line);
  }
  const parent = vertical.map((_, index) => index);
  const find = (index) => {
    let root = index;
    while (parent[root] !== root) root = parent[root];
    while (parent[index] !== index) {
      const next = parent[index];
      parent[index] = root;
      index = next;
    }
    return root;
  };
  const union = (left, right) => {
    const leftRoot = find(left);
    const rightRoot = find(right);
    if (leftRoot !== rightRoot) parent[rightRoot] = leftRoot;
  };
  for (let i = 0; i < vertical.length; i += 1) {
    for (let j = i + 1; j < vertical.length; j += 1) {
      const first = vertical[i].bbox;
      const second = vertical[j].bbox;
      const firstWidth = first.x1 - first.x0;
      const secondWidth = second.x1 - second.x0;
      const firstHeight = first.y1 - first.y0;
      const secondHeight = second.y1 - second.y0;
      const gapX = Math.max(first.x0, second.x0) - Math.min(first.x1, second.x1);
      const maxGap = Math.max(5, Math.min(30, Math.min(firstWidth, secondWidth) * 0.85));
      if (gapX > maxGap) continue;
      const overlapY = Math.min(first.y1, second.y1) - Math.max(first.y0, second.y0);
      const minHeight = Math.min(firstHeight, secondHeight);
      if (overlapY < Math.min(0.45 * minHeight, minHeight - 2)) continue;
      union(i, j);
    }
  }
  const groups = new Map();
  for (let index = 0; index < vertical.length; index += 1) {
    const root = find(index);
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root).push(vertical[index]);
  }
  const output = [...horizontal];
  for (const members of groups.values()) {
    const sorted = [...members].sort(
      (left, right) => (right.bbox.x0 + right.bbox.x1) / 2 - (left.bbox.x0 + left.bbox.x1) / 2,
    );
    if (sorted.length === 1) {
      output.push(sorted[0]);
      continue;
    }
    const text = joinTextParts(sorted.map((line) => line.text));
    const totalCharacters = sorted.reduce((sum, line) => sum + Math.max(1, line.text.length), 0);
    const confidence = sorted.reduce(
      (sum, line) => sum + line.confidence * Math.max(1, line.text.length),
      0,
    ) / Math.max(1, totalCharacters);
    const bbox = {
      x0: Math.min(...sorted.map((line) => line.bbox.x0)),
      y0: Math.min(...sorted.map((line) => line.bbox.y0)),
      x1: Math.max(...sorted.map((line) => line.bbox.x1)),
      y1: Math.max(...sorted.map((line) => line.bbox.y1)),
    };
    output.push({ text, confidence, bbox, verticalGroup: true });
  }
  output.sort((left, right) => left.bbox.y0 - right.bbox.y0 || left.bbox.x0 - right.bbox.x0);
  return output;
}

export async function createMangaOcrEngine({
  ort,
  detectionModel,
  recognitionModel,
  dictionary,
  sessionOptions = {},
  options = {},
  logger = console,
}) {
  if (!ort?.InferenceSession?.create) {
    throw new Error('ONNX Runtime is not available.');
  }
  const config = { ...DEFAULT_OPTIONS, ...options };
  const vocab = buildVocab(dictionary);
  const detectionSession = await ort.InferenceSession.create(detectionModel, sessionOptions);
  const recognitionSession = await ort.InferenceSession.create(recognitionModel, sessionOptions);
  let disposed = false;

  async function recognizeImage(rgb, width, height, { group = true } = {}) {
    if (disposed) throw new Error('Manga OCR engine is disposed.');
    if (!rgb || !Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
      throw new Error('Invalid image data.');
    }
    if (rgb.length !== width * height * 3) {
      throw new Error('Image buffer size does not match dimensions.');
    }
    const detSize = detectionSize(width, height, config.detectionLongSide);
    const detectionInput = buildDetectionInput(rgb, width, height, detSize.width, detSize.height);
    const detectionOutput = await detectionSession.run({
      x: new ort.Tensor('float32', detectionInput, [1, 3, detSize.height, detSize.width]),
    });
    const detectionResult = detectionOutput[detectionSession.outputNames?.[0] ?? 'fetch_name_0'];
    if (!detectionResult) throw new Error('Detection model returned no output.');
    const probabilityMap = detectionResult.data;
    const boxes = detectBoxes(probabilityMap, detSize.width, detSize.height, width, height, config);
    const lines = [];
    for (const box of boxes) {
      const crop = cropRgb(rgb, width, box.x0, box.y0, box.x1, box.y1);
      let cropWidth = box.x1 - box.x0;
      let cropHeight = box.y1 - box.y0;
      let prepared = crop;
      if (cropHeight > cropWidth) {
        prepared = rotateCcwRgb(crop, cropWidth, cropHeight);
        [cropWidth, cropHeight] = [cropHeight, cropWidth];
      }
      const { input: recognitionInput, targetWidth } = buildRecognitionInput(
        prepared,
        cropWidth,
        cropHeight,
        config.recognitionHeight,
      );
      const recognitionOutput = await recognitionSession.run({
        x: new ort.Tensor('float32', recognitionInput, [1, 3, config.recognitionHeight, targetWidth]),
      });
      const recognitionResult = recognitionOutput[recognitionSession.outputNames?.[0] ?? 'fetch_name_0'];
      if (!recognitionResult) continue;
      const dimensions = recognitionResult.dims;
      const timeSteps = dimensions[1];
      const vocabularySize = dimensions[2];
      if (vocabularySize !== vocab.length) {
        logger.warn?.(
          `[LingoLens] Manga OCR vocabulary mismatch: model ${vocabularySize}, dictionary ${vocab.length}.`,
        );
      }
      const { text, confidence } = decodeCtc(recognitionResult.data, timeSteps, vocabularySize, vocab);
      if (!text) continue;
      lines.push({ text, confidence, bbox: box });
    }
    const filtered = filterFuriganaLines(lines);
    return group ? groupVerticalLines(filtered) : filtered;
  }

  async function dispose() {
    if (disposed) return;
    disposed = true;
    await Promise.allSettled([detectionSession.release?.(), recognitionSession.release?.()]);
  }

  return { recognizeImage, dispose, vocabularySize: vocab.length };
}

export const mangaOcrInternals = {
  buildVocab,
  resizeRgbBilinear,
  detectionSize,
  detectBoxes,
  groupVerticalLines,
  joinTextParts,
  decodeCtc,
  CJK_TEXT,
};
