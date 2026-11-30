(function () {
  "use strict";

  const i18n = window.TweetToasterI18n;
  const t = (key, params) => i18n.t(key, params);
  const message = (key, params = {}) => ({ key, params });
  const errorMessage = (error, fallback = "error.generic", prefix) => ({ error, fallback, prefix });
  const localError = (i18nKey, params = {}, code) => Object.assign(new Error(t(i18nKey, params)), { i18nKey, params, code });
  const apiError = (value) => Object.assign(new Error(value?.message || ""), { code: value?.code });

  const state = {
    data: null,
    customLogo: "",
    translations: [],
    included: [],
    logo: "official",
    fontSize: 26,
    timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    showCounts: true,
    template: "",
    botMode: false,
    focalIndex: 0,
    activeAsset: "builtin:matsuri",
    catalog: [],
    userAssets: [],
    draftTemplate: ""
  };

  const LOGOS = {
    official: "img/gongfang_official.png",
    keke: "img/gongfang_keke.png",
    magic: "img/magic_small.png"
  };

  const DEFAULT_FAVORITES = ["builtin:matsuri", "builtin:suisei", "builtin:shion", "builtin:fubuki"];
  const PREFERENCES_KEY = "tweetToaster.preferences.v1";
  const TRANSLATIONS_KEY = "tweetToaster.translations.v1";
  const DATABASE_NAME = "tweetToasterAssets";
  const DRAFT_ID = "advanced-template-draft";
  // The export request carries the logo as a base64 data URL of at most 32 MB.
  const MAX_LOGO_BYTES = 23 * 1024 * 1024;
  const MAX_SAVED_TRANSLATIONS = 300;
  const SAVED_TRANSLATION_AGE = 30 * 24 * 60 * 60 * 1000;
  let draftTimer;
  let databasePromise;
  let persistentStorageAvailable = true;
  let assetRequest = 0;
  let translationTimer;
  let lastExport = null;
  const mobileLayout = window.matchMedia("(max-width: 1099px)");
  const touchDevice = window.matchMedia("(pointer: coarse)");
  const viewScroll = { edit: 0, preview: 0 };
  let emptyPreview;
  let previewFrame;
  let queryController;
  let exporting = false;
  let statusState = { message: "", type: "info" };
  let exportStatusState = { message: "", type: "info" };

  function fitPreview() {
    cancelAnimationFrame(previewFrame);
    previewFrame = requestAnimationFrame(() => {
      if (document.body.classList.contains("render-mode")) return;
      const scroll = $(".preview-scroll");
      if (!scroll.clientWidth) return;
      const style = getComputedStyle(scroll);
      const available = scroll.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
      const scale = Math.min(1, Math.max(0, available / 640));
      const capture = $("#capture");
      capture.style.transform = `scale(${scale})`;
      $("#capture-frame").style.width = `${640 * scale}px`;
      $("#capture-frame").style.height = `${capture.offsetHeight * scale}px`;
    });
  }

  function setView(view) {
    if (view === "preview" && !state.data) return;
    const previous = document.body.dataset.view;
    if (mobileLayout.matches) viewScroll[previous] = window.scrollY;
    document.body.dataset.view = view;
    for (const name of ["edit", "preview"]) {
      const tab = $(`#${name}-view-button`);
      tab.setAttribute("aria-selected", String(name === view));
      tab.tabIndex = name === view ? 0 : -1;
    }
    $("#show-preview-button").textContent = t(view === "preview" ? "nav.back" : "nav.preview");
    fitPreview();
    if (mobileLayout.matches && previous !== view) {
      // Restore after the scaled frame is measured, otherwise long previews clamp the scroll.
      requestAnimationFrame(() => {
        if (document.body.dataset.view === view) window.scrollTo(0, viewScroll[view]);
      });
    }
  }

  function updateWorkflow() {
    const loaded = Boolean(state.data);
    document.body.classList.toggle("has-tweets", loaded);
    $("#preview-view-button").disabled = !loaded;
    $("#action-bar").hidden = !loaded;
    $("#download-button").disabled = exporting || Boolean(queryController) || !state.included.some(Boolean);
    $("#reset-button").disabled = exporting;
    $("#query-button").disabled = exporting || Boolean(queryController);
    $("#language-switch").setAttribute("aria-disabled", String(exporting));
    $("#language-switch").querySelectorAll("button").forEach((button) => { button.disabled = exporting; });
  }

  function readPreferences() {
    try {
      const value = JSON.parse(localStorage.getItem(PREFERENCES_KEY) || "{}");
      return {
        favorites: Array.isArray(value.favorites) ? value.favorites.filter((choice) => typeof choice === "string") : [...DEFAULT_FAVORITES],
        activeAsset: typeof value.activeAsset === "string" ? value.activeAsset : "builtin:matsuri",
        fontSize: Number(value.fontSize) || 26,
        showCounts: value.showCounts !== false
      };
    } catch {
      return { favorites: [...DEFAULT_FAVORITES], activeAsset: "builtin:matsuri", fontSize: 26, showCounts: true };
    }
  }

  const preferences = readPreferences();
  state.fontSize = preferences.fontSize;
  state.showCounts = preferences.showCounts;
  state.activeAsset = preferences.activeAsset;

  function writePreferences() {
    try {
      localStorage.setItem(PREFERENCES_KEY, JSON.stringify(preferences));
    } catch {
      // Private browsing can disable localStorage. The current session still works.
    }
  }

  function openDatabase() {
    if (!databasePromise) {
      databasePromise = new Promise((resolve, reject) => {
        // Some WebKit builds leave open() pending forever after a cold start.
        // Without a deadline the whole asset library would never initialize.
        const timer = setTimeout(() => reject(new DOMException("Local asset storage did not open", "TimeoutError")), 4000);
        const request = indexedDB.open(DATABASE_NAME, 1);
        request.onupgradeneeded = () => request.result.createObjectStore("assets", { keyPath: "id" });
        request.onsuccess = () => { clearTimeout(timer); resolve(request.result); };
        request.onerror = () => { clearTimeout(timer); reject(request.error); };
      });
    }
    return databasePromise;
  }

  async function assetTransaction(mode, operation) {
    const database = await openDatabase();
    return new Promise((resolve, reject) => {
      const transaction = database.transaction("assets", mode);
      let result;
      let failure;
      // A successful put request can still be rolled back. Only report a save
      // after the whole transaction commits, including on Safari/WebKit.
      transaction.oncomplete = () => failure ? reject(failure) : resolve(result);
      transaction.onabort = () => reject(transaction.error || failure || new DOMException("Local asset transaction aborted", "AbortError"));
      try {
        const request = operation(transaction.objectStore("assets"));
        request.onsuccess = () => { result = request.result; };
        request.onerror = () => { failure = request.error; };
      } catch (error) {
        transaction.abort();
        reject(error);
      }
    });
  }

  const getStoredAssets = () => assetTransaction("readonly", (store) => store.getAll());
  const putStoredAsset = (asset) => assetTransaction("readwrite", (store) => store.put(asset));
  const deleteStoredAsset = (id) => assetTransaction("readwrite", (store) => store.delete(id));

  async function persistAsset(asset) {
    if (!persistentStorageAvailable) {
      setStatus(message("assets.persistUnavailable"), "error");
      return false;
    }
    try {
      const { previewUrl, ...stored } = asset;
      if (asset.kind === "logo" && asset.blob instanceof Blob) {
        // WebKit can reject Blob/File structured clones. Preserve the original
        // image bytes without resizing, and reconstruct a Blob when reading.
        stored.imageBytes = await asset.blob.arrayBuffer();
        stored.mimeType = asset.blob.type;
        delete stored.blob;
      }
      await putStoredAsset(stored);
      return true;
    } catch {
      // A failed individual asset must not disable later template/logo saves.
      setStatus(message("assets.persistUnavailable"), "error");
      return false;
    }
  }

  function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result));
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
  }

  function assetChoice(id) {
    return `user:${id}`;
  }

  function catalogChoice(id) {
    return `builtin:${id}`;
  }

  function catalogItemFromChoice(choice) {
    if (!choice.startsWith("builtin:")) return null;
    return state.catalog.find((item) => item.id === choice.slice("builtin:".length)) || null;
  }

  function userAssetFromChoice(choice) {
    if (!choice.startsWith("user:")) return null;
    return state.userAssets.find((item) => item.id === choice.slice("user:".length)) || null;
  }

  const $ = (selector) => document.querySelector(selector);

  function proxyUrl(url) {
    return url ? `/api/media?url=${encodeURIComponent(url)}` : "";
  }

  // crypto.randomUUID needs a secure context; a self-hosted http:// LAN address is not one.
  function randomId() {
    if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
    return [...crypto.getRandomValues(new Uint8Array(16))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  }

  // A response we will not read still holds its connection until its body is
  // released; an unread 404 must not sit there waiting for garbage collection.
  function failedResponse(response, error) {
    response.body?.cancel().catch(() => {});
    return error;
  }

  // One place that turns every way a request can fail into a message a person
  // can act on: "Load failed" and "Unexpected token '<'" are not such messages.
  async function requestJson(url, options) {
    let response;
    try {
      response = await fetch(url, options);
    } catch (error) {
      if (error?.name === "AbortError") throw error;
      throw localError("error.network", {}, "NETWORK_ERROR");
    }
    let payload = null;
    try {
      payload = await response.json();
    } catch {
      // A proxy in front of the service answered with its own error page.
    }
    if (!response.ok) {
      if (payload?.error) throw apiError(payload.error);
      // Limits enforced by a proxy in front of the service arrive without our
      // JSON: its rate limit, or its cap on upload size (1 MB by default in Nginx).
      if (response.status === 429) throw localError("error.RATE_LIMITED", {}, "RATE_LIMITED");
      if (response.status === 413) throw localError("error.PAYLOAD_TOO_LARGE", {}, "PAYLOAD_TOO_LARGE");
      throw localError("error.badResponse", { status: response.status }, "BAD_RESPONSE");
    }
    if (payload === null || typeof payload !== "object") throw localError("error.badResponse", { status: response.status }, "BAD_RESPONSE");
    return payload;
  }

  // Translations are the user's work. They are kept per post in this browser,
  // so a reload, an evicted mobile tab or an expired query never loses them.
  function readSavedTranslations() {
    try {
      const cutoff = Date.now() - SAVED_TRANSLATION_AGE;
      const entries = JSON.parse(localStorage.getItem(TRANSLATIONS_KEY) || "[]");
      return new Map(entries.filter((entry) => Array.isArray(entry) && typeof entry[0] === "string" &&
        typeof entry[1] === "string" && entry[2] > cutoff).map(([id, text, at]) => [id, { text, at }]));
    } catch {
      return new Map();
    }
  }

  const savedTranslations = readSavedTranslations();

  function writeSavedTranslations() {
    clearTimeout(translationTimer);
    translationTimer = null;
    const newest = [...savedTranslations].sort((a, b) => b[1].at - a[1].at);
    // Drop the oldest half and retry when the browser's quota is exhausted.
    for (let keep = Math.min(newest.length, MAX_SAVED_TRANSLATIONS); ; keep = Math.floor(keep / 2)) {
      try {
        localStorage.setItem(TRANSLATIONS_KEY, JSON.stringify(newest.slice(0, keep).map(([id, entry]) => [id, entry.text, entry.at])));
        return;
      } catch {
        if (keep === 0) return; // Storage is unavailable; this session still works.
      }
    }
  }

  function rememberTranslation(id, text) {
    if (state.botMode) return;
    if (text.trim()) savedTranslations.set(id, { text, at: Date.now() });
    else if (!savedTranslations.delete(id)) return;
    clearTimeout(translationTimer);
    translationTimer = setTimeout(writeSavedTranslations, 400);
  }

  function writeStatus(element, value) {
    const { message: text, type } = value;
    element.hidden = !text;
    element.className = `status${type === "error" ? " error" : ""}`;
    const translated = typeof text === "string" ? text
      : text.error ? i18n.error(text.error, text.fallback) : t(text.key, text.params);
    element.textContent = text?.prefix ? t(text.prefix, { message: translated }) : translated;
  }

  function setStatus(text, type = "info") {
    statusState = { message: text, type };
    writeStatus($("#status"), statusState);
  }

  function setExportStatus(text, type = "info") {
    exportStatusState = { message: text, type };
    writeStatus($("#export-status"), exportStatusState);
    // Keep the existing status channel for API error reporting and screen readers.
    setStatus(text, type);
  }

  function choiceName(choice) {
    if (choice === "none") return t("assets.none");
    if (choice === "draft") return t("assets.draft");
    const catalogItem = catalogItemFromChoice(choice);
    if (catalogItem) return catalogItem.name;
    const userAsset = userAssetFromChoice(choice);
    if (userAsset) return userAsset.name;
    return t("assets.unselected");
  }

  function addSelectOption(select, value, label) {
    const option = document.createElement("option");
    option.value = value;
    option.textContent = label;
    select.append(option);
  }

  function activeChoiceExists(choice) {
    return choice === "none" || choice === "draft" || Boolean(catalogItemFromChoice(choice) || userAssetFromChoice(choice));
  }

  function refreshAssetSelect() {
    const select = $("#logo-select");
    if (!select) return;
    select.replaceChildren();
    const pinnedChoices = [];
    for (const choice of preferences.favorites) {
      const item = catalogItemFromChoice(choice);
      if (item && !item.hidden) pinnedChoices.push(choice);
    }
    for (const asset of state.userAssets.filter((item) => item.pinned)) pinnedChoices.push(assetChoice(asset.id));
    if (activeChoiceExists(state.activeAsset) && !pinnedChoices.includes(state.activeAsset) && state.activeAsset !== "none") {
      addSelectOption(select, state.activeAsset, t("assets.current", { name: choiceName(state.activeAsset) }));
    }
    if (pinnedChoices.length) {
      const group = document.createElement("optgroup");
      group.label = t("assets.favorites");
      for (const choice of pinnedChoices) addSelectOption(group, choice, choiceName(choice));
      select.append(group);
    }
    addSelectOption(select, "none", t("assets.none"));
    addSelectOption(select, "manage", t("assets.manage"));
    select.value = activeChoiceExists(state.activeAsset) ? state.activeAsset : "none";
    $("#active-asset-note").textContent = t("assets.localNote", { name: choiceName(state.activeAsset) });
  }

  async function fetchTemplateFile(item) {
    let response;
    try {
      response = await fetch(`/templates/${encodeURIComponent(item.file)}`);
    } catch {
      throw localError("error.network", {}, "NETWORK_ERROR");
    }
    if (!response.ok) throw failedResponse(response, localError("template.readFailed", { status: response.status }));
    return response.text();
  }

  async function applyAssetChoice(choice, { persist = true } = {}) {
    const catalogItem = catalogItemFromChoice(choice);
    const userAsset = userAssetFromChoice(choice);
    // Templates and logos load asynchronously. If the user has picked something
    // else in the meantime, the older choice must not overwrite the newer one.
    const request = ++assetRequest;
    if (catalogItem) {
      const template = await fetchTemplateFile(catalogItem);
      if (request !== assetRequest) return;
      state.template = template;
      state.logo = "none";
      state.customLogo = "";
    } else if (userAsset?.kind === "logo") {
      const customLogo = await blobToDataUrl(userAsset.blob);
      if (request !== assetRequest) return;
      state.template = "";
      state.logo = "custom";
      state.customLogo = customLogo;
    } else if (userAsset?.kind === "template") {
      state.template = userAsset.html;
      state.logo = "none";
      state.customLogo = "";
      $("#template-input").value = userAsset.html;
      $("#template-name").value = userAsset.name;
    } else if (choice === "draft") {
      state.template = $("#template-input").value;
      state.logo = "none";
      state.customLogo = "";
    } else {
      choice = "none";
      state.template = "";
      state.logo = "none";
      state.customLogo = "";
    }
    state.activeAsset = choice;
    if (persist) {
      preferences.activeAsset = choice;
      writePreferences();
    }
    refreshAssetSelect();
    renderPreview();
  }

  function replaceUserAsset(asset) {
    const index = state.userAssets.findIndex((item) => item.id === asset.id);
    if (index >= 0) state.userAssets[index] = asset;
    else state.userAssets.push(asset);
  }

  async function togglePinned(choice) {
    const catalogItem = catalogItemFromChoice(choice);
    const userAsset = userAssetFromChoice(choice);
    if (catalogItem) {
      const favorites = new Set(preferences.favorites);
      if (favorites.has(choice)) favorites.delete(choice);
      else favorites.add(choice);
      preferences.favorites = [...favorites];
      writePreferences();
    } else if (userAsset) {
      const updated = { ...userAsset, pinned: !userAsset.pinned };
      const { previewUrl, ...stored } = updated;
      await persistAsset(stored);
      replaceUserAsset(updated);
    }
    refreshAssetSelect();
    renderAssetLibrary();
  }

  function createAssetCard({ choice, name, subtitle, image, custom = false }) {
    const card = document.createElement("article");
    card.className = "asset-card";
    const preview = document.createElement("div");
    preview.className = `asset-preview${image ? "" : " template-icon"}`;
    if (image) {
      const logo = document.createElement("img");
      logo.src = image;
      logo.alt = "";
      preview.append(logo);
    } else {
      preview.textContent = "{T}\nHTML";
    }
    const body = document.createElement("div");
    body.className = "asset-card-body";
    const title = document.createElement("strong");
    title.textContent = name;
    const detail = document.createElement("small");
    detail.textContent = subtitle;
    const actions = document.createElement("div");
    actions.className = "asset-card-actions";
    const use = document.createElement("button");
    use.className = "mini-button";
    use.type = "button";
    use.textContent = t(state.activeAsset === choice ? "assets.inUse" : "assets.use");
    use.disabled = state.activeAsset === choice;
    use.addEventListener("click", async () => {
      try {
        await applyAssetChoice(choice);
        $("#asset-library").close();
      } catch (error) {
        setStatus(errorMessage(error, "template.loadFailed"), "error");
      }
    });
    const pin = document.createElement("button");
    pin.className = "mini-button pin-button";
    pin.type = "button";
    const userAsset = userAssetFromChoice(choice);
    const pinned = userAsset ? userAsset.pinned : preferences.favorites.includes(choice);
    pin.setAttribute("aria-pressed", String(Boolean(pinned)));
    pin.textContent = t(pinned ? "assets.pinned" : "assets.pin");
    pin.addEventListener("click", () => togglePinned(choice).catch((error) => setStatus(errorMessage(error), "error")));
    actions.append(use, pin);
    if (custom) {
      const remove = document.createElement("button");
      remove.className = "mini-button";
      remove.type = "button";
      remove.textContent = t("assets.delete");
      remove.addEventListener("click", () => removeUserAsset(choice).catch((error) => setStatus(errorMessage(error), "error")));
      actions.append(remove);
    }
    body.append(title, detail, actions);
    card.append(preview, body);
    return card;
  }

  function customAssetImage(asset) {
    if (asset.kind !== "logo") return "";
    if (!asset.previewUrl) asset.previewUrl = URL.createObjectURL(asset.blob);
    return asset.previewUrl;
  }

  function renderAssetLibrary() {
    const query = $("#asset-search").value.trim().toLocaleLowerCase();
    const builtinGrid = $("#builtin-assets-grid");
    builtinGrid.replaceChildren();
    const visible = state.catalog.filter((item) => !item.hidden &&
      (!query || [item.id, item.name, ...(item.tags || [])].join(" ").toLocaleLowerCase().includes(query)));
    for (const item of visible) {
      builtinGrid.append(createAssetCard({
        choice: catalogChoice(item.id),
        name: item.name,
        subtitle: (item.tags || []).join(" · "),
        image: `/templates/${item.logo}`
      }));
    }
    if (!visible.length) {
      const empty = document.createElement("div");
      empty.className = "empty-assets";
      empty.textContent = t("assets.noMatches");
      builtinGrid.append(empty);
    }
    $("#builtin-assets-count").textContent = `${visible.length} / ${state.catalog.filter((item) => !item.hidden).length}`;

    const mine = state.userAssets.filter((item) => !query || item.name.toLocaleLowerCase().includes(query));
    const mineSection = $("#my-assets-section");
    mineSection.hidden = state.userAssets.length === 0;
    const mineGrid = $("#my-assets-grid");
    mineGrid.replaceChildren();
    for (const asset of mine) {
      mineGrid.append(createAssetCard({
        choice: assetChoice(asset.id),
        name: asset.name,
        subtitle: asset.kind === "logo" ? t("assets.localLogo", { size: Math.ceil(asset.blob.size / 1024) }) : t("assets.localTemplate"),
        image: customAssetImage(asset),
        custom: true
      }));
    }
    $("#my-assets-count").textContent = t("assets.itemCount", { count: mine.length });
  }

  async function removeUserAsset(choice) {
    const asset = userAssetFromChoice(choice);
    if (!asset || !window.confirm(t("assets.confirmDelete", { name: asset.name }))) return;
    if (persistentStorageAvailable) {
      try {
        await deleteStoredAsset(asset.id);
      } catch {
        setStatus(message("assets.deleteUnavailable"), "error");
      }
    }
    if (asset.previewUrl) URL.revokeObjectURL(asset.previewUrl);
    state.userAssets = state.userAssets.filter((item) => item.id !== asset.id);
    if (state.activeAsset === choice) await applyAssetChoice(preferences.favorites[0] || "none");
    refreshAssetSelect();
    renderAssetLibrary();
  }

  async function saveAdvancedTemplate() {
    const html = $("#template-input").value;
    if (!html.trim()) {
      setStatus(message("template.empty"), "error");
      return;
    }
    if (!html.includes("{T}")) {
      setStatus(message("template.missingToken"), "error");
      return;
    }
    const current = userAssetFromChoice(state.activeAsset);
    const name = $("#template-name").value.trim() || current?.name || t("template.defaultName", { count: state.userAssets.filter((item) => item.kind === "template").length + 1 });
    const asset = {
      id: current?.kind === "template" ? current.id : `template-${randomId()}`,
      kind: "template",
      name,
      html,
      pinned: true,
      updatedAt: Date.now()
    };
    const persisted = await persistAsset(asset);
    replaceUserAsset(asset);
    await applyAssetChoice(assetChoice(asset.id));
    if (persisted) setStatus(message("template.saved", { name }));
  }

  async function storeUploadedLogo(file) {
    if (!/^image\/(?:png|jpeg|webp)$/i.test(file.type)) {
      throw localError("assets.invalidLogo");
    }
    // Say so now, not after the user has written a translation and pressed download.
    if (file.size > MAX_LOGO_BYTES) {
      throw localError("assets.logoTooLarge", { limit: Math.floor(MAX_LOGO_BYTES / 1024 / 1024) });
    }
    const name = file.name.replace(/\.[^.]+$/, "") || t("assets.defaultLogo");
    const asset = {
      id: `logo-${randomId()}`,
      kind: "logo",
      name,
      blob: file,
      pinned: true,
      updatedAt: Date.now()
    };
    const persisted = await persistAsset(asset);
    replaceUserAsset(asset);
    await applyAssetChoice(assetChoice(asset.id));
    renderAssetLibrary();
    if (persisted) setStatus(message("assets.logoSaved", { name }));
  }

  function persistDraftTemplate(html) {
    clearTimeout(draftTimer);
    draftTimer = setTimeout(() => {
      persistAsset({ id: DRAFT_ID, kind: "draft", html, updatedAt: Date.now() });
    }, 250);
  }

  async function initializeAssetLibrary() {
    let catalog;
    try {
      const response = await fetch("/templates/catalog.json");
      if (!response.ok) throw failedResponse(response, new Error(String(response.status)));
      catalog = await response.json();
    } catch {
      throw localError("assets.catalogUnavailable");
    }
    state.catalog = Array.isArray(catalog?.templates) ? catalog.templates : [];
    let stored = [];
    try {
      stored = await getStoredAssets();
    } catch {
      persistentStorageAvailable = false;
      setStatus(message("assets.storageUnavailable"), "error");
    }
    const draft = stored.find((item) => item.id === DRAFT_ID);
    state.userAssets = stored.filter((item) => item.kind === "logo" || item.kind === "template").map((item) => {
      if (item.kind !== "logo" || !(item.imageBytes instanceof ArrayBuffer)) return item;
      const { imageBytes, mimeType, ...metadata } = item;
      return { ...metadata, blob: new Blob([imageBytes], { type: mimeType || "image/png" }) };
    });
    state.draftTemplate = draft?.html || "";
    $("#template-input").value = state.draftTemplate;
    $("#font-size-select").value = String(state.fontSize);
    $("#show-counts").checked = state.showCounts;
    const firstAvailableFavorite = preferences.favorites.find((choice) => activeChoiceExists(choice));
    const initial = activeChoiceExists(preferences.activeAsset) ? preferences.activeAsset : firstAvailableFavorite || "none";
    await applyAssetChoice(initial, { persist: false });
  }

  function appendLinkedText(container, text) {
    const pattern = /(https?:\/\/[^\s]+|@[\p{L}\p{N}_]+|#[^\s#]+)/gu;
    let cursor = 0;
    for (const match of text.matchAll(pattern)) {
      container.append(document.createTextNode(text.slice(cursor, match.index)));
      const link = document.createElement("a");
      link.textContent = match[0];
      link.rel = "noreferrer";
      container.append(link);
      cursor = match.index + match[0].length;
    }
    container.append(document.createTextNode(text.slice(cursor)));
  }

  function authorNode(author, compact = false) {
    const authorName = author.screenName === "unknown" && author.name === "未知用户" ? t("post.unknownUser") : author.name;
    const wrapper = document.createElement("div");
    wrapper.className = compact ? "quote-author" : "tweet-header";
    const avatar = document.createElement("img");
    avatar.src = author.avatarUrl
      ? proxyUrl(author.avatarUrl)
      : "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='64' height='64'%3E%3Crect width='64' height='64' fill='%23e9edf0'/%3E%3C/svg%3E";
    avatar.alt = "";
    avatar.crossOrigin = "anonymous";
    if (compact) {
      wrapper.append(avatar);
      const name = document.createElement("strong");
      name.textContent = authorName;
      const handle = document.createElement("span");
      handle.textContent = `@${author.screenName}`;
      wrapper.append(name, handle);
      return wrapper;
    }
    avatar.className = "tweet-avatar";
    const identity = document.createElement("div");
    identity.className = "tweet-author";
    const name = document.createElement("div");
    name.className = "tweet-name";
    const nameText = document.createElement("span");
    nameText.textContent = authorName;
    name.append(nameText);
    if (author.verified) {
      const verified = document.createElement("span");
      verified.className = "verified";
      verified.textContent = "✓";
      verified.setAttribute("aria-label", t("post.verified"));
      name.append(verified);
    }
    const handle = document.createElement("div");
    handle.className = "tweet-handle";
    handle.textContent = `@${author.screenName}`;
    identity.append(name, handle);
    const x = document.createElement("span");
    x.className = "x-mark";
    x.textContent = "𝕏";
    wrapper.append(avatar, identity, x);
    return wrapper;
  }

  // A Japanese post must not be drawn with Simplified Chinese glyph variants
  // just because the page (or the export server) is Chinese, and vice versa.
  function applyLanguage(node, lang) {
    if (typeof lang === "string" && /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i.test(lang) &&
        !["und", "zxx", "qme", "qam", "qct", "qht", "qst", "art"].includes(lang.toLowerCase())) node.lang = lang;
  }

  function formatCount(value) {
    const number = Number(value || 0);
    return new Intl.NumberFormat(i18n.getLocale(), { notation: number >= 10000 ? "compact" : "standard", maximumFractionDigits: 1 }).format(number);
  }

  function mediaNode(items) {
    if (!items?.length) return null;
    const grid = document.createElement("div");
    grid.className = `media-grid count-${items.length}`;
    items.forEach((item) => {
      const frame = document.createElement("div");
      frame.className = "media-item";
      const image = document.createElement("img");
      image.src = proxyUrl(item.url);
      image.alt = item.alt || t("post.media");
      image.crossOrigin = "anonymous";
      frame.append(image);
      if (item.type === "video" || item.type === "gif") {
        const badge = document.createElement("span");
        badge.className = "video-badge";
        badge.textContent = "▶";
        frame.append(badge);
      }
      grid.append(frame);
    });
    return grid;
  }

  function quoteNode(quote) {
    if (!quote) return null;
    const card = document.createElement("div");
    card.className = "quote-card";
    card.append(authorNode(quote.author, true));
    const text = document.createElement("div");
    text.className = "quote-text";
    applyLanguage(text, quote.lang);
    appendLinkedText(text, quote.text || "");
    card.append(text);
    const media = mediaNode((quote.media || []).slice(0, 1));
    if (media) card.append(media);
    return card;
  }

  function tweetNode(tweet) {
    const card = document.createElement("article");
    card.className = "tweet-card";
    card.dataset.tweetId = tweet.id;
    card.append(authorNode(tweet.author));
    if (tweet.replyingTo) {
      const replying = document.createElement("div");
      replying.className = "replying";
      replying.append(t("post.replyingTo"));
      const who = document.createElement("span");
      who.textContent = `@${tweet.replyingTo}`;
      replying.append(who);
      card.append(replying);
    }
    const text = document.createElement("div");
    text.className = "tweet-text";
    applyLanguage(text, tweet.lang);
    appendLinkedText(text, tweet.text || "");
    card.append(text);
    const media = mediaNode(tweet.media);
    if (media) card.append(media);
    const quote = quoteNode(tweet.quote);
    if (quote) card.append(quote);
    const meta = document.createElement("div");
    meta.className = "tweet-meta";
    const date = tweet.createdAt ? new Date(tweet.createdAt) : null;
    meta.textContent = date && !Number.isNaN(date.valueOf())
      ? new Intl.DateTimeFormat(i18n.getLocale(), { timeZone: state.timeZone, year: "numeric", month: "long", day: "numeric", hour: "2-digit", minute: "2-digit" }).format(date)
      : "";
    card.append(meta);
    if (state.showCounts) {
      const counts = document.createElement("div");
      counts.className = "tweet-counts";
      for (const key of ["replies", "reposts", "likes"]) {
        const count = document.createElement("span");
        count.textContent = t(`post.${key}`, { count: formatCount(tweet.counts[key]) });
        counts.append(count);
      }
      card.append(counts);
    }
    return card;
  }

  function safeTemplateHtml(template, translation, fontSize) {
    const escaped = document.createElement("div");
    escaped.textContent = translation;
    const translationHtml = `<span class="template-translation-text" style="font-size:${fontSize}px">${escaped.innerHTML.replace(/\n/g, "<br>")}</span>`;
    const parsed = document.createElement("template");
    parsed.innerHTML = template.replaceAll("{T}", translationHtml);
    const allowedTags = new Set(["DIV", "SPAN", "P", "BR", "IMG", "STRONG", "EM", "B", "I", "SMALL", "H1", "H2", "H3", "H4", "H5", "H6", "UL", "OL", "LI", "TABLE", "THEAD", "TBODY", "TR", "TD", "TH"]);
    const blockedTags = new Set(["SCRIPT", "STYLE", "IFRAME", "OBJECT", "EMBED", "LINK", "META", "FORM", "INPUT", "BUTTON", "VIDEO", "AUDIO"]);
    parsed.content.querySelectorAll("*").forEach((node) => {
      if (blockedTags.has(node.tagName)) node.remove();
      else if (!allowedTags.has(node.tagName)) node.replaceWith(...node.childNodes);
    });
    parsed.content.querySelectorAll("*").forEach((node) => {
      [...node.attributes].forEach((attribute) => {
        const name = attribute.name.toLowerCase();
        const value = attribute.value.trim();
        const allowed = name === "class" || name === "style" || name === "title" || name === "alt" ||
          name === "width" || name === "height" || (node.tagName === "IMG" && name === "src");
        if (!allowed) node.removeAttribute(attribute.name);
        if (name === "style" && /(url\s*\(|expression\s*\(|@import|javascript:)/i.test(value)) node.removeAttribute(attribute.name);
        if (name === "src" && !/^(?:data:image\/|img\/|\/?templates?\/|\/api\/media)/i.test(value)) node.removeAttribute(attribute.name);
      });
    });
    return parsed.content;
  }

  function templateVariants(template) {
    const markers = [...template.matchAll(/<!--([\s\S]*?)-->/g)];
    const variants = [];
    for (let index = 0; index + 1 < markers.length; index += 2) {
      if (markers[index][1].trim() !== markers[index + 1][1].trim()) return [template];
      const start = markers[index].index + markers[index][0].length;
      variants.push(template.slice(start, markers[index + 1].index));
    }
    return variants.length ? variants : [template];
  }

  function logoSource() {
    if (state.logo === "custom") return state.customLogo;
    return LOGOS[state.logo] || "";
  }

  function translationNode(text, index) {
    const block = document.createElement("section");
    block.className = "translation-block";
    if (state.template.trim()) {
      const variants = templateVariants(state.template);
      // Legacy Bots use the template's second style for non-target posts. In
      // the stock templates that style is an absolutely positioned overlay
      // made for the old screenshot of twitter.com; on this card it would be
      // clipped to a sliver, so fall back to the first, in-flow style.
      const reply = state.botMode && index !== state.focalIndex ? variants[1] : null;
      const variant = reply && !/position\s*:\s*(?:absolute|fixed)/i.test(reply) ? reply : variants[0];
      block.append(safeTemplateHtml(variant, text, state.fontSize));
      return block;
    }
    const logo = logoSource();
    if (logo) {
      const image = document.createElement("img");
      image.className = "translation-logo";
      image.src = logo;
      image.alt = t("post.translationLogo");
      block.append(image);
    }
    const translation = document.createElement("div");
    translation.className = "translation-text";
    translation.style.fontSize = `${state.fontSize}px`;
    appendLinkedText(translation, text);
    block.append(translation);
    return block;
  }

  // Typing rebuilds only the block being typed into. Recreating every post
  // (and re-requesting its images) on each keystroke makes long threads lag
  // and their pictures flicker.
  function updateTranslationPreview(index) {
    const tweet = state.data?.tweets[index];
    const card = tweet && [...$("#capture").querySelectorAll(".tweet-stack > .tweet-card")]
      .find((node) => node.dataset.tweetId === tweet.id);
    if (!card) return renderPreview();
    if (card.nextElementSibling?.classList.contains("translation-block")) card.nextElementSibling.remove();
    const translation = state.translations[index]?.trim();
    if (translation) card.after(translationNode(translation, index));
    fitPreview();
  }

  function renderPreview() {
    if (!state.data) return;
    clearExportResult();
    const capture = $("#capture");
    capture.replaceChildren();
    const stack = document.createElement("div");
    stack.className = "tweet-stack";
    state.data.tweets.forEach((tweet, index) => {
      if (!state.included[index]) return;
      stack.append(tweetNode(tweet));
      const translation = state.translations[index]?.trim();
      if (translation) stack.append(translationNode(translation, index));
    });
    capture.append(stack);
    $("#preview-hint").textContent = t("preview.postCount", { count: state.included.filter(Boolean).length });
    if (!state.included.some(Boolean)) {
      const message = document.createElement("div");
      message.className = "empty-preview";
      message.textContent = t("preview.noSelection");
      capture.append(message);
    }
    updateWorkflow();
    fitPreview();
  }

  function buildEditor() {
    const list = $("#translation-list");
    list.replaceChildren();
    state.data.tweets.forEach((tweet, index) => {
      const item = document.createElement("div");
      item.className = `translation-item${state.included[index] ? "" : " disabled"}`;
      const header = document.createElement("div");
      header.className = "translation-item-header";
      const include = document.createElement("input");
      include.type = "checkbox";
      include.checked = state.included[index];
      include.setAttribute("aria-label", t("editor.include", { handle: tweet.author.screenName, index: index + 1 }));
      const originalWrap = document.createElement("div");
      originalWrap.className = "original-wrap";
      const originalMeta = document.createElement("div");
      originalMeta.className = "original-meta";
      originalMeta.textContent = `${tweet.author.name} · @${tweet.author.screenName}`;
      const original = document.createElement("div");
      original.className = "original";
      original.textContent = tweet.text;
      originalWrap.append(originalMeta, original);
      const label = document.createElement("span");
      label.className = `relation-label ${tweet.relation || "context"}`;
      label.textContent = relationLabel(tweet, index);
      header.append(include, originalWrap, label);
      const textarea = document.createElement("textarea");
      textarea.placeholder = t("editor.translationPlaceholder");
      textarea.value = state.translations[index] || "";
      textarea.dataset.index = index;
      textarea.setAttribute("aria-label", t("editor.translate", { handle: tweet.author.screenName, index: index + 1 }));
      textarea.disabled = !state.included[index];
      include.addEventListener("change", () => {
        state.included[index] = include.checked;
        item.classList.toggle("disabled", !include.checked);
        textarea.disabled = !include.checked;
        renderPreview();
      });
      textarea.addEventListener("input", () => {
        state.translations[index] = textarea.value;
        rememberTranslation(tweet.id, textarea.value);
        clearExportResult();
        updateTranslationPreview(index);
      });
      item.append(header, textarea);
      list.append(item);
    });
  }

  function relationLabel(tweet, index) {
    if (state.data.mode === "timeline" && index === 0) return t("editor.latest");
    const relation = ["target", "reply", "timeline", "context"].includes(tweet.relation) ? tweet.relation : "context";
    return t(`editor.${relation}`);
  }

  function localizeEditor() {
    if (!state.data) return;
    // Update labels in place: keep textarea values, selection, focus and size.
    $("#translation-list").querySelectorAll(".translation-item").forEach((item, index) => {
      const tweet = state.data.tweets[index];
      const params = { handle: tweet.author.screenName, index: index + 1 };
      item.querySelector('input[type="checkbox"]').setAttribute("aria-label", t("editor.include", params));
      const textarea = item.querySelector("textarea");
      textarea.setAttribute("aria-label", t("editor.translate", params));
      textarea.placeholder = t("editor.translationPlaceholder");
      item.querySelector(".relation-label").textContent = relationLabel(tweet, index);
    });
    const replies = state.data.tweets.filter((tweet) => tweet.relation === "reply").length;
    $("#tweet-count").textContent = t(replies ? "editor.countWithReplies" : "editor.count", { count: state.data.tweets.length, replies });
    $("#recommended-selection").textContent = t(state.data.mode === "timeline" ? "editor.firstThree" : "editor.targetOnly");
  }

  function localizeInterface() {
    $("#query-button").textContent = t(queryController ? "query.loading" : "query.button");
    $("#download-button").textContent = t(exporting ? "export.generating" : "export.download");
    $("#show-preview-button").textContent = t(document.body.dataset.view === "preview" ? "nav.back" : "nav.preview");
    localizeExportResult();
    localizeEditor();
    refreshAssetSelect();
    if ($("#asset-library").open) renderAssetLibrary();
    writeStatus($("#status"), statusState);
    writeStatus($("#export-status"), exportStatusState);
    if (state.data) renderPreview();
    else {
      i18n.apply($("#capture"));
      $("#preview-hint").textContent = t("preview.noPosts");
      fitPreview();
    }
  }

  function recommendedSelection(data) {
    if (data.mode === "timeline") return data.tweets.map((_, index) => index < Math.min(3, data.tweets.length));
    return data.tweets.map((tweet, index) => tweet.focal || index === data.focalIndex);
  }

  function setSelection(mode) {
    if (!state.data) return;
    if (mode === "all") state.included = state.data.tweets.map(() => true);
    else if (mode === "none") state.included = state.data.tweets.map(() => false);
    else state.included = recommendedSelection(state.data);
    buildEditor();
    renderPreview();
  }

  // `keep` carries the editor's current work over to refreshed data for the
  // same query. Otherwise translations saved earlier for these posts return.
  function loadData(data, { keep } = {}) {
    state.data = data;
    state.botMode = false;
    state.focalIndex = data.focalIndex;
    const recommended = recommendedSelection(data);
    state.translations = data.tweets.map((tweet) => keep
      ? keep.translations.get(tweet.id) || ""
      : savedTranslations.get(tweet.id)?.text || "");
    // A post the user already translated is one they meant to include.
    state.included = data.tweets.map((tweet, index) => keep
      ? keep.included.has(tweet.id)
      : recommended[index] || Boolean(state.translations[index]));
    buildEditor();
    renderPreview();
    localizeEditor();
    $("#translation-panel").hidden = false;
    $("#style-panel").hidden = false;
    if (keep) return 0;
    viewScroll.preview = 0;
    setView("edit");
    return state.translations.filter(Boolean).length;
  }

  // The address bar names the loaded query, so reloading the page (or iOS
  // restoring an evicted tab) returns to the same posts and translations.
  function rememberQuery(value) {
    try {
      const url = new URL(location.href);
      if (value) url.searchParams.set("tweet", value);
      else url.searchParams.delete("tweet");
      history.replaceState(history.state, "", url);
    } catch {
      // A sandboxed or file:// page cannot rewrite its address; nothing is lost.
    }
  }

  async function queryTweet(url) {
    if (exporting) return;
    setExportStatus("");
    queryController?.abort();
    const controller = new AbortController();
    queryController = controller;
    updateWorkflow();
    const button = $("#query-button");
    button.disabled = true;
    button.textContent = t("query.loading");
    $("#tweet-form").setAttribute("aria-busy", "true");
    $("#tweet-url").blur();
    setStatus(message("query.reading"));
    try {
      const payload = await requestJson("/api/tweet", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url }),
        signal: controller.signal
      });
      if (controller.signal.aborted) return;
      const restored = loadData(payload);
      rememberQuery(payload.query?.canonicalUrl || payload.canonicalUrl);
      setStatus(restored ? message("translations.restored", { count: restored }) : "");
    } catch (error) {
      if (controller.signal.aborted) return;
      setStatus(errorMessage(error, "error.queryUnavailable"), "error");
    } finally {
      if (queryController === controller) {
        queryController = null;
        button.disabled = false;
        button.textContent = t("query.button");
        $("#tweet-form").removeAttribute("aria-busy");
        updateWorkflow();
      }
    }
  }

  async function waitForImages(root) {
    const images = [...root.querySelectorAll("img")];
    await Promise.all(images.map((image) => {
      if (image.complete) return Promise.resolve();
      return new Promise((resolve) => {
        image.addEventListener("load", resolve, { once: true });
        image.addEventListener("error", resolve, { once: true });
        setTimeout(resolve, 10000);
      });
    }));
    if (document.fonts?.ready) await document.fonts.ready;
  }

  function delay(milliseconds) {
    return new Promise((resolve) => setTimeout(resolve, milliseconds));
  }

  async function waitForTask(taskId) {
    const deadline = Date.now() + 70000;
    let failures = 0;
    while (Date.now() < deadline) {
      const asked = Date.now();
      let task;
      try {
        // The server holds this request until the job ends (a long poll).
        task = await requestJson(`/api/get_task=${encodeURIComponent(taskId)}?wait=20`, { cache: "no-store" });
        failures = 0;
      } catch (error) {
        // A phone that changes network or briefly sleeps must not throw away
        // a render that is still running on the server.
        if (error.code !== "NETWORK_ERROR" || ++failures > 5) throw error;
        await delay(1000);
        continue;
      }
      if (task.state === "SUCCESS") return task.result;
      if (task.state === "FAILURE") throw apiError({ message: task.error, code: task.code });
      // A server without long polling answers at once; do not spin.
      if (Date.now() - asked < 250) await delay(250);
    }
    throw localError("export.timeout");
  }

  function clearExportResult() {
    if (!lastExport) return;
    lastExport = null;
    $("#export-result").hidden = true;
  }

  // The download itself is still automatic. This row is the way out when the
  // browser cannot download a generated file (in-app browsers such as WeChat),
  // and the way into the photo library on phones (the system share sheet).
  function showExportResult(blob, name, filename) {
    let file = null;
    let shareable = false;
    try {
      file = new File([blob], name, { type: "image/png" });
      shareable = Boolean(navigator.canShare?.({ files: [file] }));
    } catch {
      // No File constructor or no Web Share: the link below still works.
    }
    lastExport = { file };
    $("#open-image").href = `/cache/${encodeURIComponent(filename)}.png`;
    $("#share-image").hidden = !shareable;
    localizeExportResult();
    $("#export-result").hidden = false;
  }

  // On a phone the share sheet is how a picture reaches the photo library.
  function localizeExportResult() {
    $("#share-image").textContent = t(touchDevice.matches ? "export.shareMobile" : "export.share");
  }

  async function shareExport() {
    if (!lastExport?.file) return;
    try {
      await navigator.share({ files: [lastExport.file] });
    } catch (error) {
      if (error?.name !== "AbortError") setExportStatus(message("export.shareFailed"), "error");
    }
  }

  async function requestRender() {
    const selection = state.data.tweets.flatMap((tweet, index) => state.included[index]
      ? [{ id: tweet.id, translation: state.translations[index] || "" }]
      : []);
    const payload = await requestJson("/api/render", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        tweet: state.data.query?.canonicalUrl || state.data.canonicalUrl,
        snapshotId: state.data.snapshotId,
        selection,
        template: state.template,
        noLikes: !state.showCounts,
        logo: state.logo,
        customLogo: state.logo === "custom" ? state.customLogo : "",
        fontSize: state.fontSize,
        timeZone: state.timeZone,
        language: i18n.getLanguage()
      })
    });
    return waitForTask(payload.task_id);
  }

  // What the reader sees of a post. Counts move constantly and do not matter.
  function contentFingerprint(tweet) {
    const parts = (post) => post ? [post.text, post.author?.name, post.author?.screenName, (post.media || []).map((item) => item.url)] : null;
    return JSON.stringify([parts(tweet), parts(tweet.quote)]);
  }

  // The server keeps each query for a limited time and forgets it on restart.
  // Read the same posts again and carry the editor's work over, instead of
  // asking the user to copy every translation out and paste it back in.
  async function refreshExpiredQuery() {
    const previous = state.data;
    const selected = previous.tweets.filter((tweet, index) => state.included[index]);
    const payload = await requestJson("/api/tweet", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: previous.query?.canonicalUrl || previous.canonicalUrl })
    });
    const next = new Map((payload.tweets || []).map((tweet) => [tweet.id, tweet]));
    loadData(payload, {
      keep: {
        translations: new Map(previous.tweets.map((tweet, index) => [tweet.id, state.translations[index] || ""])),
        included: new Set(selected.map((tweet) => tweet.id))
      }
    });
    const missing = selected.filter((tweet) => !next.has(tweet.id)).length;
    if (missing) return { outcome: "missing", count: missing };
    const changed = selected.some((tweet) => contentFingerprint(next.get(tweet.id)) !== contentFingerprint(tweet));
    return { outcome: changed ? "changed" : "unchanged" };
  }

  async function downloadPng() {
    if (exporting || queryController || !state.data) return;
    const button = $("#download-button");
    if (!state.included.some(Boolean)) {
      setStatus(message("export.selectFirst"), "error");
      return;
    }
    button.disabled = true;
    exporting = true;
    clearExportResult();
    updateWorkflow();
    button.textContent = t("export.generating");
    try {
      setExportStatus(message("export.progress"));
      let filename;
      try {
        filename = await requestRender();
      } catch (error) {
        if (error.code !== "SNAPSHOT_EXPIRED") throw error;
        setExportStatus(message("export.refreshing"));
        let refreshed;
        try {
          refreshed = await refreshExpiredQuery();
        } catch (refreshError) {
          // Nothing was replaced: the editor still holds every translation.
          setExportStatus(errorMessage(refreshError, "error.queryUnavailable", "export.refreshFailed"), "error");
          return;
        }
        // The image must show exactly what the preview shows. If the posts
        // themselves changed, the user confirms the new preview first.
        if (refreshed.outcome !== "unchanged") {
          setExportStatus(message(refreshed.outcome === "missing" ? "export.refreshedMissing" : "export.refreshedChanged",
            { count: refreshed.count }), "error");
          return;
        }
        setExportStatus(message("export.progress"));
        filename = await requestRender();
      }
      const exportData = state.data;
      let imageResponse;
      try {
        imageResponse = await fetch(`/cache/${encodeURIComponent(filename)}.png`, { cache: "no-store" });
      } catch {
        throw localError("error.network", {}, "NETWORK_ERROR");
      }
      if (!imageResponse.ok) throw failedResponse(imageResponse, localError("export.downloadFailed"));
      const blob = await imageResponse.blob();
      const source = exportData.query?.screenName || exportData.id;
      const name = `TweetToaster-${source}-${exportData.id}.png`;
      window.saveAs(blob, name);
      setExportStatus("");
      showExportResult(blob, name, filename);
    } catch (error) {
      setExportStatus(errorMessage(error, "export.renderFailed", "export.failure"), "error");
    } finally {
      exporting = false;
      updateWorkflow();
      button.textContent = t("export.download");
    }
  }

  function parseBotTranslations(value, focalIndex, length) {
    const translations = Array.from({ length }, () => "");
    const text = String(value || "");
    const markers = [...text.matchAll(/^##(\d+)\s*$/gm)];
    if (!markers.length) {
      translations[focalIndex] = text;
      return translations;
    }
    markers.forEach((marker, index) => {
      const target = Number(marker[1]) - 1;
      const start = marker.index + marker[0].length;
      const end = markers[index + 1]?.index ?? text.length;
      if (target >= 0 && target < length) translations[target] = text.slice(start, end).replace(/^\s*\n/, "").trimEnd();
    });
    return translations;
  }

  async function renderForBot(payload) {
    window.__tweetToasterReady = false;
    document.body.classList.add("render-mode");
    i18n.setLanguage(payload.language || "zh", { persist: false, emit: false });
    state.data = payload.data;
    // Browser downloads send an explicit selection and must match the editor preview.
    // Only the legacy Bot translation string keeps the old per-reply variant behavior.
    state.botMode = !Array.isArray(payload.selection);
    state.focalIndex = payload.data.focalIndex;
    state.logo = payload.logo || "official";
    state.customLogo = payload.customLogo || "";
    state.fontSize = Number(payload.fontSize) || 26;
    // Preserve the editor's timezone; legacy Bot requests keep the server default.
    state.timeZone = payload.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone;
    state.showCounts = !payload.noLikes;
    state.template = payload.template || "";
    if (Array.isArray(payload.selection)) {
      const selected = new Map(payload.selection.map((item) => [String(item.id), String(item.translation || "")]));
      const available = new Set(payload.data.tweets.map((tweet) => tweet.id));
      if ([...selected.keys()].some((id) => !available.has(id))) {
        throw localError("export.selectionMissing", {}, "SELECTION_NOT_FOUND");
      }
      state.translations = payload.data.tweets.map((tweet) => selected.get(tweet.id) || "");
      state.included = payload.data.tweets.map((tweet) => selected.has(tweet.id));
      if (!state.included.some(Boolean)) throw localError("export.selectionUnavailable", {}, "SELECTION_NOT_FOUND");
    } else {
      state.translations = parseBotTranslations(payload.translate, payload.data.focalIndex, payload.data.tweets.length);
      state.included = payload.data.tweets.map((tweet, index) => tweet.focal || index <= payload.data.focalIndex);
    }
    if (/^https:\/\//.test(state.template)) state.template = "";
    renderPreview();
    await waitForImages($("#capture"));
    window.__tweetToasterReady = true;
    return true;
  }

  function reset() {
    if (exporting) return;
    queryController?.abort();
    queryController = null;
    $("#query-button").disabled = false;
    $("#query-button").textContent = t("query.button");
    $("#tweet-form").removeAttribute("aria-busy");
    state.data = null;
    state.translations = [];
    state.included = [];
    clearExportResult();
    rememberQuery(null);
    $("#capture").replaceChildren(emptyPreview.cloneNode(true));
    i18n.apply($("#capture"));
    $("#translation-list").replaceChildren();
    $("#translation-panel").hidden = true;
    $("#preview-hint").textContent = t("preview.noPosts");
    $("#tweet-url").value = "";
    updateWorkflow();
    setView("edit");
    viewScroll.edit = viewScroll.preview = 0;
    $(".settings-scroll").scrollTop = 0;
    window.scrollTo(0, 0);
    $("#tweet-url").focus({ preventScroll: true });
    setExportStatus("");
  }

  async function loadTemplateParam(value) {
    try {
      // Only this site's own template files. The address comes from a link
      // somebody else may have written, so it must not choose where we fetch.
      const url = new URL(value, location.href);
      if (url.origin !== location.origin || !/\.txt$/i.test(url.pathname)) throw localError("template.loadFailed");
      // A link to a bundled template selects it like the library would, and
      // never replaces the user's own HTML draft.
      const bundled = /^\/templates?\/[^/]+$/i.test(url.pathname) &&
        state.catalog.find((item) => item.file === decodeURIComponent(url.pathname.split("/").pop()));
      if (bundled) {
        await applyAssetChoice(catalogChoice(bundled.id), { persist: false });
        return true;
      }
      let response;
      try {
        response = await fetch(url);
      } catch {
        throw localError("error.network", {}, "NETWORK_ERROR");
      }
      if (!response.ok) throw failedResponse(response, localError("template.readFailed", { status: response.status }));
      const template = await response.text();
      if (new Blob([template]).size > 64 * 1024) throw localError("template.tooLarge");
      assetRequest += 1;
      state.template = template;
      state.activeAsset = "draft";
      state.logo = "none";
      state.customLogo = "";
      // Shown for this visit. It becomes the saved draft only if the user edits it.
      $("#template-input").value = template;
      refreshAssetSelect();
      renderPreview();
      return true;
    } catch (error) {
      setStatus(errorMessage(error, "template.loadFailed"), "error");
      return false;
    }
  }

  function bind() {
    const languageSwitch = $("#language-switch");
    languageSwitch.addEventListener("click", (event) => {
      const option = event.target.closest("button[data-language]");
      if (option && !exporting) i18n.setLanguage(option.dataset.language);
    });
    languageSwitch.addEventListener("keydown", (event) => {
      if (exporting || !["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      const language = event.key === "Home" ? "en" : event.key === "End" ? "zh" : i18n.getLanguage() === "en" ? "zh" : "en";
      i18n.setLanguage(language);
      languageSwitch.querySelector(`[data-language="${language}"]`).focus();
    });
    window.addEventListener("tweettoaster:languagechange", localizeInterface);
    $("#tweet-form").addEventListener("submit", (event) => {
      event.preventDefault();
      queryTweet($("#tweet-url").value);
    });
    $("#logo-select").addEventListener("change", async (event) => {
      if (event.target.value === "manage") {
        refreshAssetSelect();
        renderAssetLibrary();
        $("#asset-library").showModal();
        return;
      }
      try {
        await applyAssetChoice(event.target.value);
      } catch (error) {
        setStatus(errorMessage(error, "template.loadFailed"), "error");
      }
    });
    $("#custom-logo").addEventListener("change", async (event) => {
      const file = event.target.files?.[0];
      if (!file) return;
      try {
        await storeUploadedLogo(file);
      } catch (error) {
        setStatus(errorMessage(error, "assets.logoSaveFailed"), "error");
      } finally {
        event.target.value = "";
      }
    });
    $("#font-size-select").addEventListener("change", (event) => {
      state.fontSize = Number(event.target.value);
      preferences.fontSize = state.fontSize;
      writePreferences();
      renderPreview();
    });
    $("#show-counts").addEventListener("change", (event) => {
      state.showCounts = event.target.checked;
      preferences.showCounts = state.showCounts;
      writePreferences();
      renderPreview();
    });
    $("#template-input").addEventListener("input", (event) => {
      state.template = event.target.value;
      state.draftTemplate = event.target.value;
      state.logo = "none";
      if (state.activeAsset !== "draft") {
        state.activeAsset = "draft";
        preferences.activeAsset = "draft";
        writePreferences();
        refreshAssetSelect();
      }
      persistDraftTemplate(event.target.value);
      renderPreview();
    });
    $("#save-template").addEventListener("click", () => saveAdvancedTemplate().catch((error) => setStatus(errorMessage(error), "error")));
    $("#clear-template").addEventListener("click", () => {
      applyAssetChoice(preferences.favorites.find((choice) => catalogItemFromChoice(choice)) || "none")
        .catch((error) => setStatus(errorMessage(error), "error"));
    });
    $("#manage-assets").addEventListener("click", () => {
      $("#asset-search").value = "";
      renderAssetLibrary();
      $("#asset-library").showModal();
    });
    $("#close-library").addEventListener("click", () => $("#asset-library").close());
    $("#asset-search").addEventListener("input", renderAssetLibrary);
    $("#upload-logo").addEventListener("click", () => $("#custom-logo").click());
    $("#select-all").addEventListener("click", () => setSelection("all"));
    $("#recommended-selection").addEventListener("click", () => setSelection("recommended"));
    $("#select-none").addEventListener("click", () => setSelection("none"));
    $("#download-button").addEventListener("click", downloadPng);
    $("#share-image").addEventListener("click", shareExport);
    $("#reset-button").addEventListener("click", reset);
    // Mobile browsers freeze or discard background tabs without warning;
    // these are the last moments at which pending work can still be saved.
    const flushTranslations = () => { if (translationTimer) writeSavedTranslations(); };
    window.addEventListener("pagehide", flushTranslations);
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") flushTranslations(); });
    $("#edit-view-button").addEventListener("click", () => setView("edit"));
    $("#preview-view-button").addEventListener("click", () => setView("preview"));
    $("#show-preview-button").addEventListener("click", () => setView(document.body.dataset.view === "preview" ? "edit" : "preview"));
    $(".view-switch").addEventListener("keydown", (event) => {
      if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      const view = event.key === "Home" ? "edit" : event.key === "End" ? "preview" : document.body.dataset.view === "edit" ? "preview" : "edit";
      if (view === "preview" && !state.data) return;
      setView(view);
      $(`#${view}-view-button`).focus();
    });
    const resizeObserver = new ResizeObserver(fitPreview);
    resizeObserver.observe($("#capture"));
    resizeObserver.observe($(".preview-scroll"));
    const actionObserver = new ResizeObserver(() => {
      document.documentElement.style.setProperty("--action-height", `${$("#action-bar").offsetHeight}px`);
    });
    actionObserver.observe($("#action-bar"));
    mobileLayout.addEventListener("change", fitPreview);
  }

  window.TweetToaster = { renderForBot, loadData };
  document.addEventListener("DOMContentLoaded", async () => {
    emptyPreview = $("#capture .empty-preview").cloneNode(true);
    bind();
    localizeInterface();
    const params = new URLSearchParams(location.search);
    if (params.get("render") === "1") {
      document.body.classList.add("render-mode");
      return;
    }
    try {
      await initializeAssetLibrary();
    } catch (error) {
      state.logo = "official";
      state.activeAsset = "none";
      refreshAssetSelect();
      setStatus(errorMessage(error, "assets.libraryUnavailable"), "error");
    }
    if (params.get("template")) await loadTemplateParam(params.get("template"));
    if (params.get("tweet")) {
      $("#tweet-url").value = params.get("tweet");
      queryTweet(params.get("tweet"));
    }
  });
})();
