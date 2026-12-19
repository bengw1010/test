import { readFile, stat, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { packager } from '@electron/packager';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(scriptDir, '..');
const distDir = path.join(appRoot, 'dist');
const appName = 'LingoLens';

async function readJson(filePath) {
  return JSON.parse(await readFile(filePath, 'utf8'));
}

async function exists(filePath) {
  try {
    await stat(filePath);
    return true;
  } catch {
    return false;
  }
}

async function dirSize(dirPath) {
  let total = 0;
  for (const entry of await readdir(dirPath, { withFileTypes: true })) {
    const entryPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      total += await dirSize(entryPath);
    } else if (entry.isFile()) {
      total += (await stat(entryPath)).size;
    }
  }
  return total;
}

function formatMegabytes(bytes) {
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

const packageJson = await readJson(path.join(appRoot, 'package.json'));
const electronPackageJson = await readJson(path.join(appRoot, 'node_modules', 'electron', 'package.json'));

const startedAt = Date.now();
console.log(`Packaging ${appName} ${packageJson.version} with Electron ${electronPackageJson.version}...`);

const appPaths = await packager({
  dir: appRoot,
  out: distDir,
  name: appName,
  executableName: appName,
  platform: 'win32',
  arch: 'x64',
  electronVersion: electronPackageJson.version,
  overwrite: true,
  asar: false,
  prune: true,
  icon: path.join(appRoot, 'src', 'assets', 'icon.ico'),
  appVersion: packageJson.version,
  appCopyright: 'Copyright (c) 2026 LingoLens',
  win32metadata: {
    CompanyName: 'LingoLens',
    FileDescription: 'LingoLens - Live page and image translator',
    ProductName: appName,
    OriginalFilename: `${appName}.exe`,
    InternalName: appName,
  },
  ignore: [
    /^\/dist(\/|$)/,
    /^\/tests(\/|$)/,
    /^\/scripts(\/|$)/,
    /^\/\.npmrc$/,
    /^\/pnpm-lock\.yaml$/,
    /^\/pnpm-workspace\.yaml$/,
    /^\/README(\.md)?$/i,
    /^\/\.git(?:attributes|ignore)?(\/|$)/,
    /^\/docs(\/|$)/,
    /^\/\.DS_Store$/,
    /^\/Thumbs\.db$/,
    // Windows needs only the win32-x64 sharp runtime; drop the other platform binaries.
    /^\/node_modules\/@img\/sharp-(?!win32-x64(?:\/|$))/,
    // ONNX Runtime Node ships native binaries for every platform; keep only win32-x64.
    // These patterns must keep the intermediate directories too, since a directory
    // match prunes its entire subtree.
    /^\/node_modules\/onnxruntime-node\/bin\/napi-v6\/(?:darwin|linux)(?:\/|$)/,
    /^\/node_modules\/onnxruntime-node\/bin\/napi-v6\/win32\/(?!x64(?:\/|$))/,
  ],
});

if (!appPaths.length) {
  throw new Error('Electron Packager returned no output paths.');
}

const packagedRoot = path.resolve(appPaths[0]);
const resourcesApp = path.join(packagedRoot, 'resources', 'app');
const requiredFiles = [
  'package.json',
  'THIRD_PARTY_NOTICES.md',
  'src/main/main.js',
  'src/pages/start.html',
  'src/pages/demo.html',
  'src/pages/error.html',
  'src/renderer/index.html',
  'src/preload/ui-preload.cjs',
  'src/preload/page-preload.cjs',
  'src/injected/shim.js',
  'src/injected/languages.js',
  'src/injected/content.js',
  'src/assets/icon.ico',
  'src/assets/ocr-lang/eng.traineddata.gz',
  'src/assets/manga-ocr.js',
  'src/assets/ocr-manga/manga_det.onnx',
  'src/assets/ocr-manga/manga_rec.onnx',
  'src/assets/ocr-manga/ppocrv6_dict.txt',
  'src/assets/licenses/tesseract.js-LICENSE.md',
  'src/assets/licenses/onnxruntime-LICENSE.txt',
  'src/assets/licenses/pp-ocrv6-manga-LICENSE.txt',
  'node_modules/tesseract.js/package.json',
  'node_modules/tesseract.js/src/worker-script/node/index.js',
  'node_modules/sharp/package.json',
  'node_modules/onnxruntime-node/package.json',
  'node_modules/onnxruntime-node/bin/napi-v6/win32/x64/onnxruntime.dll',
  'node_modules/onnxruntime-node/bin/napi-v6/win32/x64/onnxruntime_binding.node',
];

for (const relativePath of requiredFiles) {
  if (!(await exists(path.join(resourcesApp, relativePath)))) {
    throw new Error(`Packaged app is missing required file: ${relativePath}`);
  }
}

if (await exists(path.join(resourcesApp, 'node_modules', 'electron'))) {
  throw new Error('Packaged app unexpectedly contains the Electron development dependency.');
}

for (const relativePath of ['tests', 'scripts']) {
  if (await exists(path.join(resourcesApp, relativePath))) {
    throw new Error(`Packaged app unexpectedly contains the ${relativePath} directory.`);
  }
}

const size = await dirSize(packagedRoot);
console.log(`Packaged to: ${packagedRoot}`);
console.log(`Executable: ${path.join(packagedRoot, `${appName}.exe`)}`);
console.log(`Size: ${formatMegabytes(size)}`);
console.log(`Completed in ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);
