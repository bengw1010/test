/*
 * LingoLens desktop — page compatibility shim.
 *
 * This file is injected into the page's main world together with the shared
 * language table and the extension's content script. It provides only the
 * chrome.* surface that the content script actually uses, backed by the
 * narrowly-scoped API exposed by page-preload.cjs.
 */

(() => {
  'use strict';

  if (globalThis.__lingualensDesktopShimLoaded) return;
  globalThis.__lingualensDesktopShimLoaded = true;

  const host = globalThis.lingualensHost || null;
  const chromeObject = globalThis.chrome && typeof globalThis.chrome === 'object'
    ? globalThis.chrome
    : {};

  function attach(target, key, value) {
    try {
      Object.defineProperty(target, key, {
        value,
        configurable: true,
        enumerable: false,
        writable: true,
      });
    } catch {
      try {
        target[key] = value;
      } catch {
        // If the page made the property read-only there is nothing useful to
        // do here; the attach failure is surfaced by the main process.
      }
    }
  }

  if (globalThis.chrome !== chromeObject) {
    attach(globalThis, 'chrome', chromeObject);
  }

  // ---------------------------------------------------------------------
  // runtime: message dispatch + OCR port
  // ---------------------------------------------------------------------

  const runtimeListeners = new Set();

  function dispatch(message) {
    if (!message || typeof message !== 'object') return undefined;
    let response;
    let responded = false;

    for (const listener of [...runtimeListeners]) {
      try {
        const returned = listener(message, {}, (value) => {
          response = value;
          responded = true;
        });
        if (returned === true) {
          try {
            Promise.resolve(returned).then((value) => {
              if (value !== undefined && !responded) {
                response = value;
                responded = true;
              }
            }).catch(() => {});
          } catch {
            // ignore a listener's rejected promise
          }
        }
      } catch (error) {
        console.warn('[LingoLens] runtime listener failed', error);
      }
      if (responded) break;
    }

    return response;
  }

  const onMessage = {
    addListener(listener) {
      if (typeof listener === 'function') runtimeListeners.add(listener);
    },
    removeListener(listener) {
      runtimeListeners.delete(listener);
    },
    hasListener(listener) {
      return runtimeListeners.has(listener);
    },
  };

  function connect() {
    const messageListeners = new Set();
    const disconnectListeners = new Set();
    let disconnected = false;
    let port = null;

    function emit(message) {
      if (disconnected) return;
      for (const listener of [...messageListeners]) {
        try {
          listener(message, port);
        } catch (error) {
          console.warn('[LingoLens] OCR port listener failed', error);
        }
      }
    }

    function close() {
      if (disconnected) return;
      disconnected = true;
      for (const listener of [...disconnectListeners]) {
        try {
          listener(port);
        } catch {
          // ignore
        }
      }
    }

    port = {
      name: 'lingualens-page',
      sender: {},
      onMessage: {
        addListener(listener) {
          if (typeof listener === 'function') messageListeners.add(listener);
        },
        removeListener(listener) {
          messageListeners.delete(listener);
        },
        hasListener(listener) {
          return messageListeners.has(listener);
        },
      },
      onDisconnect: {
        addListener(listener) {
          if (typeof listener === 'function') disconnectListeners.add(listener);
        },
        removeListener(listener) {
          disconnectListeners.delete(listener);
        },
        hasListener(listener) {
          return disconnectListeners.has(listener);
        },
      },
      postMessage(message) {
        if (disconnected || !message || typeof message !== 'object') return;
        const jobId = message.jobId;
        let payload = null;
        if (message.type === 'ocrUrl') {
          payload = {
            kind: 'url',
            url: message.url,
            lang: message.lang,
            pageUrl: message.pageUrl || location.href,
          };
        } else if (message.type === 'ocrData') {
          payload = {
            kind: 'data',
            image: message.image,
            lang: message.lang,
            width: message.width,
            height: message.height,
          };
        } else if (message.type === 'ocrCapture') {
          payload = {
            kind: 'capture',
            rect: message.rect,
            viewport: message.viewport,
            lang: message.lang,
          };
        }
        if (!payload) {
          emit({
            type: 'ocrError',
            jobId,
            message: 'Unsupported OCR request.',
            code: 'OCR_FAILED',
          });
          return;
        }
        if (!host || typeof host.ocr !== 'function') {
          emit({
            type: 'ocrError',
            jobId,
            message: 'The desktop OCR service is unavailable.',
            code: 'OCR_FAILED',
          });
          return;
        }

        host.ocr(payload).then((result) => {
          if (!result || !result.ok) {
            emit({
              type: 'ocrError',
              jobId,
              message: (result && result.error) || 'Text recognition failed.',
              code: (result && result.code) || 'OCR_FAILED',
            });
            return;
          }
          emit({
            type: 'ocrResult',
            jobId,
            lines: result.lines,
            width: result.width,
            height: result.height,
          });
        }).catch((error) => {
          emit({
            type: 'ocrError',
            jobId,
            message: (error && error.message) || 'Text recognition failed.',
            code: 'OCR_FAILED',
          });
        });
      },
      disconnect() {
        close();
      },
    };

    return port;
  }

  const runtime = {
    id: 'lingualens-desktop',
    lastError: undefined,
    sendMessage(message, callback) {
      const promise = host && typeof host.translate === 'function'
        ? host.translate(message)
        : Promise.resolve({
          ok: false,
          error: 'The desktop translation service is unavailable.',
          code: 'TRANSLATION_FAILED',
        });
      if (typeof callback === 'function') {
        promise.then(callback, (error) => callback({
          ok: false,
          error: (error && error.message) || 'Translation failed.',
          code: 'TRANSLATION_FAILED',
        }));
        return undefined;
      }
      return promise;
    },
    connect,
    onMessage,
    getURL(resourcePath) {
      return `lingualens://app/${String(resourcePath || '').replace(/^\/+/, '')}`;
    },
  };

  // ---------------------------------------------------------------------
  // storage: the desktop main process owns the real settings file. Pages see
  // a read-only snapshot of the extension's settings key. The two features
  // that mutate storage in the extension are not used by content.js; the
  // popup is replaced by our own window chrome.
  // ---------------------------------------------------------------------

  const storageListeners = new Set();

  async function readSettingsSnapshot() {
    if (!host || typeof host.getSettings !== 'function') {
      throw new Error('Settings are unavailable.');
    }
    return await host.getSettings();
  }

  async function storageGet(keys, callback) {
    let snapshot = null;
    try {
      snapshot = await readSettingsSnapshot();
    } catch {
      snapshot = null;
    }
    const all = snapshot && typeof snapshot === 'object'
      ? { lingualensSettings: snapshot }
      : {};
    let result;
    if (keys === null || keys === undefined) {
      result = { ...all };
    } else if (typeof keys === 'string') {
      result = { [keys]: all[keys] };
    } else if (Array.isArray(keys)) {
      result = Object.fromEntries(keys.map((key) => [key, all[key]]));
    } else if (typeof keys === 'object') {
      result = Object.fromEntries(Object.entries(keys).map(([key, fallback]) => [
        key,
        Object.prototype.hasOwnProperty.call(all, key) ? all[key] : fallback,
      ]));
    } else {
      result = { ...all };
    }
    if (typeof callback === 'function') {
      setTimeout(() => callback(result), 0);
      return undefined;
    }
    return result;
  }

  const storage = {
    local: {
      get: storageGet,
      set(_values, callback) {
        if (typeof callback === 'function') setTimeout(callback, 0);
        return Promise.resolve();
      },
      remove(_keys, callback) {
        if (typeof callback === 'function') setTimeout(callback, 0);
        return Promise.resolve();
      },
    },
    onChanged: {
      addListener(listener) {
        if (typeof listener === 'function') storageListeners.add(listener);
      },
      removeListener(listener) {
        storageListeners.delete(listener);
      },
      hasListener(listener) {
        return storageListeners.has(listener);
      },
    },
  };

  const i18n = {
    getUILanguage() {
      return (globalThis.navigator && globalThis.navigator.language)
        || (globalThis.screen && globalThis.screen.language)
        || 'en';
    },
  };

  attach(chromeObject, 'runtime', runtime);
  attach(chromeObject, 'storage', storage);
  attach(chromeObject, 'i18n', i18n);

  // Used by the main process to dispatch the content script's own runtime
  // messages. Keep this function tiny and side-effect free.
  attach(globalThis, '__lingualensDispatch', dispatch);
})();
