(() => {
  'use strict';

  const api = window.lingualens;
  const $ = (id) => document.getElementById(id);
  const START_URL = 'lingualens://app/start.html';
  const ERROR_URL = 'lingualens://app/error.html';

  const els = {
    chrome: $('chrome'),
    tabList: $('tabList'),
    newTab: $('newTab'),
    back: $('back'),
    forward: $('forward'),
    reload: $('reload'),
    home: $('home'),
    addressForm: $('addressForm'),
    address: $('address'),
    go: $('go'),
    targetLang: $('targetLang'),
    autoTranslate: $('autoTranslate'),
    translatePage: $('translatePage'),
    translateImages: $('translateImages'),
    ocrLang: $('ocrLang'),
    overlayRadios: Array.from(document.querySelectorAll('input[name="overlayStyle"]')),
    translateBtn: $('translateBtn'),
    translateLabel: $('translateLabel'),
    restoreBtn: $('restoreBtn'),
    statusDot: $('statusDot'),
    statusText: $('statusText'),
  };

  let languages = null;
  let settings = null;
  let initialized = false;
  let currentState = null;
  let currentNavigation = {
    id: null,
    url: '',
    title: 'LingoLens',
    loading: false,
    canGoBack: false,
    canGoForward: false,
    supported: false,
    tabs: [],
    activeTabId: null,
  };
  const tabElements = new Map();
  let activeTabUiId = null;
  let userEditingAddress = false;
  let actionInFlight = null; // 'translate' | 'restore' | null
  let localError = '';
  let localErrorTimer = null;
  let pollTimer = null;
  let refreshInFlight = false;
  let refreshQueued = false;
  let settingsSaveTimer = null;
  let settingsSaveChain = Promise.resolve();
  // Local edits are applied optimistically. These epochs let us keep polling
  // from briefly reverting a control while a save is still in flight, while
  // still accepting settings changed outside the toolbar (for example by a
  // test hook or a future second window).
  let settingsEpoch = 0;
  let syncedSettingsEpoch = 0;

  if (!api) {
    setStatus('LingoLens could not connect to the desktop bridge.', 'error');
    return;
  }

  function setStatus(text, tone) {
    els.statusText.textContent = text;
    els.statusText.title = text;
    els.statusDot.dataset.tone = tone || 'idle';
  }

  function displayUrl(url) {
    if (!url || url === START_URL) return '';
    if (url.startsWith(ERROR_URL)) {
      try {
        return new URL(url).searchParams.get('url') || '';
      } catch {
        return '';
      }
    }
    return url;
  }

  function tabLabel(tab) {
    if (!tab) return 'New tab';
    const url = String(tab.url || '');
    if (!url || url === START_URL) return 'New tab';
    if (url.startsWith(ERROR_URL)) return 'Page unavailable';
    const title = String(tab.title || '').trim();
    if (title && !/^LingoLens$/i.test(title)) return title;
    try {
      return new URL(url).hostname.replace(/^www\./, '') || 'Page';
    } catch {
      return 'Page';
    }
  }

  function createTabElement(id) {
    const tab = document.createElement('div');
    tab.className = 'tab';
    tab.dataset.tabId = id;
    tab.setAttribute('role', 'tab');
    tab.setAttribute('aria-selected', 'false');
    tab.tabIndex = -1;

    const icon = document.createElement('span');
    icon.className = 'tab-icon';
    icon.setAttribute('aria-hidden', 'true');
    const title = document.createElement('span');
    title.className = 'tab-title';
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'tab-close';
    close.title = 'Close tab';
    close.setAttribute('aria-label', 'Close tab');
    close.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>';
    tab.append(icon, title, close);
    return tab;
  }

  function renderTabs(tabs, activeTabId) {
    const entries = Array.isArray(tabs) ? tabs : [];
    const nextActive = activeTabId == null ? null : String(activeTabId);
    const nextIds = new Set(entries.map((tab) => String(tab.id)));

    for (const [id, element] of tabElements) {
      if (!nextIds.has(id)) {
        element.remove();
        tabElements.delete(id);
      }
    }

    for (const tab of entries) {
      const id = String(tab.id);
      let element = tabElements.get(id);
      if (!element) {
        element = createTabElement(id);
        tabElements.set(id, element);
        els.tabList.append(element);
      }
      const active = id === nextActive;
      const label = tabLabel(tab);
      element.classList.toggle('is-active', active);
      element.classList.toggle('is-loading', Boolean(tab.loading));
      element.setAttribute('aria-selected', active ? 'true' : 'false');
      element.tabIndex = active ? 0 : -1;
      element.title = tab.title || tab.url || label;
      const titleElement = element.querySelector('.tab-title');
      if (titleElement.textContent !== label) titleElement.textContent = label;
      element.querySelector('.tab-close').setAttribute('aria-label', `Close ${label}`);
    }

    if (nextActive !== activeTabUiId) {
      activeTabUiId = nextActive;
      const activeElement = nextActive ? tabElements.get(nextActive) : null;
      if (activeElement) activeElement.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }

  async function addNewTab() {
    try {
      const result = await api.newTab();
      if (result && result.ok === false) {
        showLocalError(result.error || 'A new tab could not be opened.');
      }
    } catch {
      showLocalError('A new tab could not be opened.');
    }
    void refreshState();
  }

  async function selectTabById(id) {
    if (!id) return;
    try {
      const result = await api.selectTab(id);
      if (result && result.ok === false) {
        showLocalError(result.error || 'That tab could not be opened.');
      }
    } catch {
      showLocalError('That tab could not be opened.');
    }
    void refreshState();
  }

  async function closeTabById(id) {
    if (!id) return;
    try {
      const result = await api.closeTab(id);
      if (result && result.ok === false) {
        showLocalError(result.error || 'That tab could not be closed.');
      }
    } catch {
      showLocalError('That tab could not be closed.');
    }
    void refreshState();
  }

  function applyNavigation(nav) {
    if (!nav) return;
    currentNavigation = {
      id: nav.id || null,
      url: nav.url || '',
      title: nav.title || 'LingoLens',
      loading: Boolean(nav.loading),
      canGoBack: Boolean(nav.canGoBack),
      canGoForward: Boolean(nav.canGoForward),
      supported: Boolean(nav.supported),
      tabs: Array.isArray(nav.tabs) ? nav.tabs : [],
      activeTabId: nav.activeTabId || null,
    };
    els.back.disabled = !currentNavigation.canGoBack;
    els.forward.disabled = !currentNavigation.canGoForward;
    els.reload.classList.toggle('is-loading', currentNavigation.loading);
    renderTabs(currentNavigation.tabs, currentNavigation.activeTabId);
    if (!userEditingAddress) {
      const wanted = displayUrl(currentNavigation.url);
      if (els.address.value !== wanted) els.address.value = wanted;
    }
  }

  function statusToneFor(status) {
    if (!status) return 'idle';
    if (status.skipped) return 'skipped';
    if (status.tone === 'working' || status.working) return 'working';
    if (status.tone === 'done') return 'success';
    return 'idle';
  }

  function renderStatus(state) {
    let text = 'Starting LingoLens…';
    let tone = 'idle';
    const page = state && state.page ? state.page : currentNavigation;
    const url = page.url || '';
    const status = state ? state.status : null;

    if (localError) {
      text = localError;
      tone = 'error';
    } else if (!url || url === START_URL) {
      text = 'Open a website to start translating.';
      tone = 'idle';
    } else if (url.startsWith(ERROR_URL)) {
      text = 'That page couldn\u2019t be opened. Try another address.';
      tone = 'error';
    } else if (!page.supported) {
      text = 'This page can\u2019t be translated.';
      tone = 'idle';
    } else if (page.injectionError) {
      text = page.injectionError;
      tone = 'error';
    } else if (!page.injected) {
      text = page.loading ? 'Loading page\u2026' : 'Preparing this page\u2026';
      tone = 'working';
    } else if (status) {
      text = status.message || 'Live translation is ready.';
      tone = statusToneFor(status);
    } else {
      text = 'Preparing this page\u2026';
      tone = 'working';
    }

    setStatus(text, tone);
  }

  function renderControls(state) {
    const page = state && state.page ? state.page : currentNavigation;
    const status = state ? state.status : null;
    const featuresOn = Boolean(settings && (settings.translatePage || settings.translateImages));
    const ready = Boolean(page.supported && !page.loading && page.injected);

    let label = 'Translate page';
    let disabled = true;
    let title = 'Translate this page now.';

    if (!settings) {
      title = 'LingoLens is still starting.';
    } else if (actionInFlight === 'translate') {
      label = 'Starting\u2026';
      title = 'Translation is starting.';
    } else if (!featuresOn) {
      title = 'Turn on Page text or Images first.';
    } else if (!page.supported) {
      title = page.url === START_URL || !page.url
        ? 'Open a website first.'
        : 'This page can\u2019t be translated.';
    } else if (page.loading) {
      title = 'The page is still loading.';
    } else if (page.injectionError) {
      title = page.injectionError;
    } else if (!page.injected) {
      title = 'Preparing this page\u2026';
    } else if (actionInFlight === 'restore') {
      title = 'Restoring the original page\u2026';
    } else if (status && status.working) {
      label = 'Translating\u2026';
      title = 'Translation is in progress.';
    } else if (ready && status) {
      disabled = false;
      if (status.active) {
        label = 'Translate again';
        title = 'Translate this page again.';
      } else if (status.skipped) {
        label = 'Translate anyway';
        title = 'Translate this page anyway.';
      } else {
        label = 'Translate page';
        title = 'Translate this page now.';
      }
    } else {
      title = 'Waiting for the page to become ready.';
    }

    if (actionInFlight) disabled = true;
    els.translateBtn.disabled = disabled;
    els.translateLabel.textContent = label;
    els.translateBtn.title = title;

    const canRestore = Boolean(ready && status && status.active && !actionInFlight);
    els.restoreBtn.disabled = !canRestore;
    els.restoreBtn.textContent = actionInFlight === 'restore' ? 'Restoring\u2026' : 'Original';
    els.restoreBtn.title = canRestore
      ? 'Show the original page and image text.'
      : 'Restore is available after a page is translated.';
  }

  function sameSettings(left, right) {
    return JSON.stringify(left || null) === JSON.stringify(right || null);
  }

  function applyServerState(state, syncSettings = false) {
    currentState = state;
    if (syncSettings && state.settings && !sameSettings(state.settings, settings)) {
      settings = { ...state.settings };
      syncControls();
    }
    applyNavigation(state.navigation);
    renderStatus(state);
    renderControls(state);
  }

  async function refreshState() {
    if (!initialized) return;
    if (refreshInFlight) {
      refreshQueued = true;
      return;
    }
    refreshInFlight = true;
    const epochAtStart = settingsEpoch;
    const syncedAtStart = syncedSettingsEpoch;
    try {
      const state = await api.getState();
      if (state) {
        const noLocalSettingsInFlight = epochAtStart === settingsEpoch && syncedAtStart === settingsEpoch;
        applyServerState(state, noLocalSettingsInFlight);
      }
    } catch {
      // The next poll will try again.
    } finally {
      refreshInFlight = false;
      if (refreshQueued) {
        refreshQueued = false;
        void refreshState();
      }
    }
  }

  function pollingDelay() {
    if (currentState && currentState.page && currentState.page.loading) return 280;
    if (currentState && currentState.status && currentState.status.working) return 300;
    return 650;
  }

  function startPolling() {
    const tick = async () => {
      await refreshState();
      pollTimer = setTimeout(tick, pollingDelay());
    };
    void tick();
  }

  function showLocalError(message) {
    localError = message || 'Something went wrong.';
    clearTimeout(localErrorTimer);
    localErrorTimer = setTimeout(() => {
      localError = '';
      renderStatus(currentState);
      renderControls(currentState);
    }, 5200);
    renderStatus(currentState);
    renderControls(currentState);
  }

  function addOption(select, value, label) {
    const option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    select.append(option);
  }

  function populateLanguageSelects() {
    els.targetLang.replaceChildren();
    for (const language of languages.targets) {
      const label = language.native && language.native.toLowerCase() !== language.name.toLowerCase()
        ? `${language.name} \u00b7 ${language.native}`
        : language.name;
      addOption(els.targetLang, language.code, label);
    }
    els.ocrLang.replaceChildren();
    addOption(els.ocrLang, 'auto', 'Auto-detect');
    for (const language of languages.ocr) {
      addOption(els.ocrLang, language.code, language.name);
    }
  }

  function syncControls() {
    if (!settings) return;
    els.targetLang.value = settings.targetLang;
    els.autoTranslate.checked = Boolean(settings.autoTranslate);
    els.translatePage.checked = Boolean(settings.translatePage);
    els.translateImages.checked = Boolean(settings.translateImages);
    els.ocrLang.value = settings.ocrLang;
    for (const radio of els.overlayRadios) {
      radio.checked = radio.value === settings.overlayStyle;
    }
  }

  function readControls() {
    const overlay = els.overlayRadios.find((radio) => radio.checked);
    return {
      ...(settings || {}),
      targetLang: els.targetLang.value,
      autoTranslate: els.autoTranslate.checked,
      translatePage: els.translatePage.checked,
      translateImages: els.translateImages.checked,
      ocrLang: els.ocrLang.value,
      overlayStyle: overlay ? overlay.value : (settings ? settings.overlayStyle : 'blend'),
    };
  }

  function queueSettingsSave() {
    if (!initialized) return;
    settingsEpoch += 1;
    settings = readControls();
    renderControls(currentState);
    clearTimeout(settingsSaveTimer);
    settingsSaveTimer = setTimeout(() => {
      settingsSaveTimer = null;
      const snapshot = readControls();
      const saveEpoch = settingsEpoch;
      settings = snapshot;
      settingsSaveChain = settingsSaveChain.then(async () => {
        try {
          const result = await api.setSettings(snapshot);
          if (!result || !result.ok) {
            showLocalError((result && result.error) || 'Could not save settings.');
          } else if (result.settings && saveEpoch === settingsEpoch) {
            // The main process may normalize a value. Adopt its canonical form
            // only if the user has not changed another control since this save.
            settings = { ...result.settings };
            syncControls();
          }
        } catch {
          showLocalError('Could not save settings.');
        } finally {
          syncedSettingsEpoch = Math.max(syncedSettingsEpoch, saveEpoch);
        }
      });
      settingsSaveChain = settingsSaveChain.catch(() => {});
      void settingsSaveChain.then(() => {
        if (initialized) void refreshState();
      });
    }, 100);
  }

  async function runTranslate() {
    if (actionInFlight || !initialized) return;
    actionInFlight = 'translate';
    renderControls(currentState);
    try {
      await api.translate();
    } catch {
      showLocalError('Translation could not be started.');
    } finally {
      actionInFlight = null;
      void refreshState();
      renderControls(currentState);
    }
  }

  async function runRestore() {
    if (actionInFlight || !initialized) return;
    actionInFlight = 'restore';
    renderControls(currentState);
    try {
      await api.restore();
    } catch {
      showLocalError('The original page could not be restored.');
    } finally {
      actionInFlight = null;
      void refreshState();
      renderControls(currentState);
    }
  }

  async function submitAddress() {
    if (!initialized) return;
    const text = els.address.value.trim();
    if (!text) {
      els.address.focus();
      return;
    }
    userEditingAddress = false;
    els.address.blur();
    try {
      const result = await api.navigate(text);
      if (!result || !result.ok) {
        showLocalError((result && result.error) || 'That address could not be opened.');
        els.address.focus();
        els.address.select();
      }
    } catch {
      showLocalError('That address could not be opened.');
    }
  }

  function bindEvents() {
    els.newTab.addEventListener('click', () => {
      void addNewTab();
    });

    els.tabList.addEventListener('click', (event) => {
      const target = event.target instanceof Element ? event.target : null;
      if (!target) return;
      const closeButton = target.closest('.tab-close');
      if (closeButton) {
        const tab = closeButton.closest('.tab');
        if (tab) void closeTabById(tab.dataset.tabId);
        return;
      }
      const tab = target.closest('.tab');
      if (tab) void selectTabById(tab.dataset.tabId);
    });

    els.tabList.addEventListener('auxclick', (event) => {
      if (event.button !== 1) return;
      const target = event.target instanceof Element ? event.target : null;
      const tab = target ? target.closest('.tab') : null;
      if (!tab) return;
      event.preventDefault();
      void closeTabById(tab.dataset.tabId);
    });

    els.tabList.addEventListener('keydown', (event) => {
      const target = event.target instanceof Element ? event.target : null;
      const tab = target ? target.closest('.tab') : null;
      if (!tab || target.closest('.tab-close')) return;
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        void selectTabById(tab.dataset.tabId);
        return;
      }
      if (event.key === 'Delete' || event.key === 'Backspace') {
        event.preventDefault();
        void closeTabById(tab.dataset.tabId);
        return;
      }
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        const tabs = Array.from(els.tabList.querySelectorAll('.tab'));
        if (tabs.length < 2) return;
        event.preventDefault();
        const current = tabs.indexOf(tab);
        const offset = event.key === 'ArrowRight' ? 1 : -1;
        const next = tabs[(current + offset + tabs.length) % tabs.length];
        if (!next) return;
        next.focus();
        void selectTabById(next.dataset.tabId);
      }
    });

    els.addressForm.addEventListener('submit', (event) => {
      event.preventDefault();
      void submitAddress();
    });

    els.address.addEventListener('focus', () => {
      userEditingAddress = true;
      els.address.select();
    });
    els.address.addEventListener('blur', () => {
      userEditingAddress = false;
    });
    els.address.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        userEditingAddress = false;
        els.address.blur();
        const wanted = displayUrl(currentNavigation.url);
        els.address.value = wanted;
        void refreshState();
      }
    });

    const navButtons = [
      [els.back, () => api.back()],
      [els.forward, () => api.forward()],
      [els.reload, () => api.reload()],
      [els.home, () => api.home()],
    ];
    for (const [button, action] of navButtons) {
      button.addEventListener('click', async () => {
        try {
          await action();
        } catch {
          showLocalError('Navigation could not be started.');
        }
        void refreshState();
      });
    }

    els.targetLang.addEventListener('change', queueSettingsSave);
    els.autoTranslate.addEventListener('change', queueSettingsSave);
    els.translatePage.addEventListener('change', queueSettingsSave);
    els.translateImages.addEventListener('change', queueSettingsSave);
    els.ocrLang.addEventListener('change', queueSettingsSave);
    for (const radio of els.overlayRadios) {
      radio.addEventListener('change', queueSettingsSave);
    }

    els.translateBtn.addEventListener('click', () => {
      void runTranslate();
    });
    els.restoreBtn.addEventListener('click', () => {
      void runRestore();
    });

    api.onNavigation((nav) => {
      applyNavigation(nav);
      void refreshState();
    });

    api.onFocusAddress(() => {
      els.address.focus();
      els.address.select();
    });

    api.onError((message) => {
      showLocalError(message);
    });
  }

  function reportContentTop() {
    const top = Math.ceil(els.chrome.getBoundingClientRect().bottom);
    api.setContentTop(top);
  }

  function setupLayoutReporting() {
    const observer = new ResizeObserver(reportContentTop);
    observer.observe(els.chrome);
    window.addEventListener('resize', reportContentTop);
    if (document.fonts && document.fonts.ready) {
      void document.fonts.ready.then(reportContentTop);
    }
    reportContentTop();
  }

  async function init() {
    try {
      const state = await api.getState();
      if (!state) throw new Error('No state returned from the main process.');
      languages = state.languages;
      settings = { ...state.settings };
      populateLanguageSelects();
      syncControls();
      currentState = state;
      initialized = true;
      applyServerState(state, true);
      if (!pollTimer) startPolling();
    } catch {
      setStatus('Could not connect to LingoLens. Retrying\u2026', 'error');
      setTimeout(() => {
        void init();
      }, 900);
    }
  }

  bindEvents();
  setupLayoutReporting();
  void init();
})();
