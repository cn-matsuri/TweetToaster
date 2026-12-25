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
    zoom: "width",
    template: "",
    botMode: false,
    focalIndex: 0,
    activeAsset: "builtin:matsuri",
    catalog: [],
    userAssets: [],
    libraryOrder: null,
    draftTemplate: "",
    editing: -1
  };

  const LOGOS = {
    official: "img/gongfang_official.png",
    keke: "img/gongfang_keke.png",
    magic: "img/magic_small.png"
  };

  const DEFAULT_FAVORITES = ["builtin:matsuri", "builtin:suisei", "builtin:shion", "builtin:fubuki"];
  const PREFERENCES_KEY = "tweetToaster.preferences.v1";
  const TRANSLATIONS_KEY = "tweetToaster.translations.v1";
  const PICKS_KEY = "tweetToaster.picks.v1";
  const DATABASE_NAME = "tweetToasterAssets";
  const DRAFT_ID = "advanced-template-draft";
  const ZOOMS = ["width", "page", "100", "75", "50"];
  const isMac = /Mac|iPhone|iPad/.test(navigator.platform);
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
  // The very condition of section 13 in index.css. Panes side by side need the
  // width of a laptop, or of half a large screen if a mouse is there; stacked
  // style controls also need some height.
  const mobileLayout = window.matchMedia("(max-width: 899.98px), (max-width: 1199.98px) and (max-height: 599.98px), (max-width: 1099.98px) and (pointer: coarse), (max-width: 1099.98px) and (pointer: none)");
  const touchDevice = window.matchMedia("(pointer: coarse)");
  const viewScroll = { edit: 0, preview: 0 };
  let emptyPreview;
  let previewFrame;
  let followEditing = true;
  let following = -1; // The post the picture stays with while its images are still arriving.
  let queryController;
  let exporting = false;
  let revision = 0; // Counts changes to the picture, to tell whether an export is still current.
  let exportedRevision = 0;
  let statusState = { message: "", type: "info" };
  let exportStatusState = { message: "", type: "info" };

  function fitPreview() {
    cancelAnimationFrame(previewFrame);
    previewFrame = requestAnimationFrame(sizePreview);
  }

  // Scales the card into its pane and gives its frame the resulting height,
  // which is what the pane scrolls.
  function sizePreview() {
    if (document.body.classList.contains("render-mode")) return;
    const scroll = $(".preview-scroll");
    if (!scroll.clientWidth) return;
    const style = getComputedStyle(scroll);
    const available = scroll.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
    const capture = $("#capture");
    const fitted = Math.min(1, Math.max(0, available / 640));
    let scale = fitted;
    if (!mobileLayout.matches && state.data) {
      const height = scroll.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom);
      if (state.zoom === "page") scale = Math.min(fitted, Math.max(.03, height / capture.offsetHeight));
      else if (state.zoom !== "width") scale = Number(state.zoom) / 100;
    }
    updatePreviewSize(capture.offsetHeight);
    capture.style.transform = `scale(${scale})`;
    $("#capture-frame").style.width = `${640 * scale}px`;
    $("#capture-frame").style.height = `${capture.offsetHeight * scale}px`;
  }

  // The export has the same layout at twice the pixels. The server's fonts can
  // break a line differently, so the height is announced as approximate; the
  // exact size is shown once the picture exists.
  function updatePreviewSize(height) {
    $("#preview-size").textContent = state.data && state.included.some(Boolean)
      ? t("preview.size", { height: Math.round(height / 5) * 10 })
      : "1280px PNG";
  }

  function previewCard(index) {
    const id = state.data?.tweets[index]?.id;
    return id && [...$("#capture").querySelectorAll(".tweet-stack > .tweet-card")].find((node) => node.dataset.tweetId === id);
  }

  // On a desktop both panes are visible, so the picture follows the post being
  // translated: its translation, and as much of the post above it as fits.
  function revealInPreview(index) {
    if (mobileLayout.matches || !followEditing) return;
    following = index;
    requestAnimationFrame(() => requestAnimationFrame(() => {
      const card = previewCard(index);
      if (!card) return;
      sizePreview(); // The pane cannot scroll further than the frame is high.
      const scroll = $(".preview-scroll");
      const view = scroll.getBoundingClientRect();
      const block = card.nextElementSibling?.classList.contains("translation-block") ? card.nextElementSibling : card;
      const top = card.getBoundingClientRect().top - view.top;
      const bottom = block.getBoundingClientRect().bottom - view.top;
      const margin = 24;
      if (top >= 0 && bottom <= view.height) return;
      const target = bottom - top + margin * 2 <= view.height ? top - margin : bottom - view.height + margin;
      const calm = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      scroll.scrollTo({ top: scroll.scrollTop + target, behavior: calm ? "auto" : "smooth" });
    }));
  }

  // A new signature or size shows on the translations: bring one into view,
  // the one being worked on if there is one.
  function revealTranslation() {
    const shown = (index) => state.included[index] && state.translations[index]?.trim();
    const index = shown(state.editing) ? state.editing : state.included.findIndex((_, position) => shown(position));
    if (index >= 0) revealInPreview(index);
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
    document.body.classList.toggle("has-picture", loaded && state.included.some(Boolean));
    document.body.classList.toggle("is-loading", Boolean(queryController));
    $("#preview-view-button").disabled = !loaded;
    // The desktop frame does not rearrange itself when posts arrive.
    $("#action-bar").hidden = !loaded && mobileLayout.matches;
    $("#download-button").disabled = exporting || Boolean(queryController) || !state.included.some(Boolean);
    $("#download-button").setAttribute("aria-busy", String(exporting));
    $("#reset-button").disabled = exporting || !(loaded || queryController);
    const count = loaded ? t("editor.selectedCount", { selected: state.included.filter(Boolean).length, count: state.included.length }) : "";
    if ($("#tweet-count").textContent !== count) $("#tweet-count").textContent = count; // A live region: every write is read out.
    const emptyTitle = !loaded && $("#capture .empty-preview h2");
    if (emptyTitle) {
      emptyTitle.dataset.i18n = queryController ? "query.reading" : "preview.emptyTitle";
      emptyTitle.textContent = t(emptyTitle.dataset.i18n);
      emptyTitle.nextElementSibling.hidden = Boolean(queryController);
    }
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
        showCounts: value.showCounts !== false,
        zoom: ZOOMS.includes(value.zoom) ? value.zoom : "width",
        plainAsset: typeof value.plainAsset === "string" ? value.plainAsset : null
      };
    } catch {
      return { favorites: [...DEFAULT_FAVORITES], activeAsset: "builtin:matsuri", fontSize: 26, showCounts: true, zoom: "width", plainAsset: null };
    }
  }

  const preferences = readPreferences();
  state.fontSize = preferences.fontSize;
  state.showCounts = preferences.showCounts;
  state.zoom = preferences.zoom;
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
      setStyleStatus(message("assets.persistUnavailable"), "error");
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
      setStyleStatus(message("assets.persistUnavailable"), "error");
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
      return null; // Unreadable or blocked: what this page remembers has to do.
    }
  }

  let savedTranslations = readSavedTranslations() || new Map();
  const changedTranslations = new Map(); // By this tab, since it last wrote: the entry, or null once emptied.

  // Other tabs write the same store. Start from what is there now and apply
  // only what this tab changed; writing back a whole old copy would undo the
  // work done elsewhere.
  function refreshSavedTranslations() {
    savedTranslations = readSavedTranslations() || savedTranslations;
    for (const [id, entry] of changedTranslations) {
      if (entry) savedTranslations.set(id, entry);
      else savedTranslations.delete(id);
    }
  }

  function writeSavedTranslations() {
    clearTimeout(translationTimer);
    translationTimer = null;
    refreshSavedTranslations();
    const newest = [...savedTranslations].sort((a, b) => b[1].at - a[1].at);
    // Drop the oldest half and retry when the browser's quota is exhausted.
    for (let keep = Math.min(newest.length, MAX_SAVED_TRANSLATIONS); ; keep = Math.floor(keep / 2)) {
      try {
        localStorage.setItem(TRANSLATIONS_KEY, JSON.stringify(newest.slice(0, keep).map(([id, entry]) => [id, entry.text, entry.at])));
        changedTranslations.clear();
        return;
      } catch {
        if (keep === 0) return; // Storage is unavailable; this session still works.
      }
    }
  }

  function rememberTranslation(id, text) {
    if (state.botMode) return;
    const entry = text.trim() ? { text, at: Date.now() } : null;
    if (!entry && !savedTranslations.has(id)) return;
    changedTranslations.set(id, entry);
    if (entry) savedTranslations.set(id, entry);
    else savedTranslations.delete(id);
    clearTimeout(translationTimer);
    translationTimer = setTimeout(writeSavedTranslations, 400);
  }

  const canonicalUrl = (data) => data?.query?.canonicalUrl || data?.canonicalUrl;

  // Which posts are ticked, for this tab: a reload brings back the same picture.
  function rememberPicks() {
    if (state.botMode || document.body.classList.contains("render-mode")) return;
    try {
      sessionStorage.setItem(PICKS_KEY, JSON.stringify({ url: canonicalUrl(state.data), picks: [...currentWork().picks] }));
    } catch { /* Without storage the usual selection applies. */ }
  }

  function savedPicks(data) {
    try {
      const saved = JSON.parse(sessionStorage.getItem(PICKS_KEY));
      if (saved?.url !== canonicalUrl(data)) return null;
      const picks = new Map(saved.picks);
      return data.tweets.some((tweet) => picks.get(tweet.id)) ? picks : null;
    } catch {
      return null;
    }
  }

  // For every post on screen, what was written for it and whether it is ticked.
  const currentWork = () => ({
    translations: new Map(state.data.tweets.map((tweet, index) => [tweet.id, state.translations[index] || ""])),
    picks: new Map(state.data.tweets.map((tweet, index) => [tweet.id, Boolean(state.included[index])]))
  });

  function writeStatus(element, value) {
    const { message: text, type, mirrored, action } = value;
    element.hidden = !text || Boolean(mirrored);
    element.className = `status${["error", "success", "progress"].includes(type) ? ` ${type}` : ""}`;
    const translated = typeof text === "string" ? text
      : text.error ? i18n.error(text.error, text.fallback) : t(text.key, text.params);
    element.textContent = text?.prefix ? t(text.prefix, { message: translated }) : translated;
    if (text && action) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "status-action";
      button.textContent = t("status.undo");
      button.addEventListener("click", action, { once: true });
      element.append(button);
    }
  }

  // A message belongs next to what it is about: under the link field, among the
  // style controls, or inside the library, which covers both while it is open.
  function placeStatus(area) {
    const slot = $($("#asset-library").open ? "#library-status" : area === "style" ? "#style-status" : "#query-status");
    const status = $("#status");
    if (status.parentElement !== slot) slot.append(status);
  }

  function setStatus(text, type = "info", area = "query", action) {
    statusState = { message: text, type, action, area };
    placeStatus(area);
    writeStatus($("#status"), statusState);
  }

  const setStyleStatus = (text, type, action) => setStatus(text, type, "style", action);

  // The user has just dealt with what a message among the style controls was about.
  function dismissStyleError() {
    if (statusState.area === "style" && statusState.type === "error") setStatus("");
  }

  // News is over once the next edit is made. Errors stay until they are dealt with.
  function dismissNotice() {
    if (statusState.message && !statusState.mirrored && !queryController && statusState.type !== "error") setStatus("");
  }

  function setExportStatus(text, type = "info") {
    exportStatusState = { message: text, type };
    writeStatus($("#export-status"), exportStatusState);
    // #status keeps carrying the text for scripts that watch it, but the same
    // sentence is not shown (or read out) twice, and clearing it leaves other
    // messages alone.
    if (!text && !statusState.mirrored) return;
    statusState = { message: text, type, mirrored: true };
    writeStatus($("#status"), statusState);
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

  const isCustomHtml = (choice) => choice === "draft" || userAssetFromChoice(choice)?.kind === "template";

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
      addSelectOption(select, state.activeAsset, choiceName(state.activeAsset));
    }
    if (pinnedChoices.length) {
      const group = document.createElement("optgroup");
      group.label = t("assets.favorites");
      for (const choice of pinnedChoices) addSelectOption(group, choice, choiceName(choice));
      select.append(group);
    }
    addSelectOption(select, "none", t("assets.none"));
    select.value = activeChoiceExists(state.activeAsset) ? state.activeAsset : "none";
    select.title = choiceName(state.activeAsset);
    $("#clear-template").disabled = !isCustomHtml(state.activeAsset);
    renderSignatureArt();
  }

  // The signature in use, readable at a glance on the button that changes it.
  function renderSignatureArt() {
    const tile = $("#signature-art");
    const item = catalogItemFromChoice(state.activeAsset);
    const asset = userAssetFromChoice(state.activeAsset);
    const source = item ? `/templates/${item.logo}` : asset ? customAssetImage(asset) : "";
    if (!source) return tile.replaceChildren(choiceName(state.activeAsset));
    if (tile.querySelector("img")?.getAttribute("src") === source) return;
    const image = document.createElement("img");
    image.src = source;
    image.alt = "";
    explainBlankArtwork(image);
    tile.replaceChildren(image);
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
      updateTemplateHint();
    } else if (choice === "draft") {
      updateTemplateHint();
      // An unfinished draft waits in its box; the picture keeps a signature that works.
      if (!isUsableHtml($("#template-input").value)) return leaveCustomHtml({ persist });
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
      if (!isCustomHtml(choice)) preferences.plainAsset = choice;
      writePreferences();
    }
    refreshAssetSelect();
    renderPreview();
    revealTranslation();
  }

  // Leaving custom HTML returns to the signature that was in use before it.
  // If that one is gone, none: never some other group's.
  function leaveCustomHtml(options) {
    const before = preferences.plainAsset;
    return applyAssetChoice(before && activeChoiceExists(before) && !isCustomHtml(before) ? before : "none", options);
  }

  // Without {T} the translation has nowhere to go.
  const isUsableHtml = (html) => html.includes("{T}");

  function updateTemplateHint({ reveal = false } = {}) {
    const html = $("#template-input").value;
    const hint = $("#template-hint");
    const appeared = hint.hidden;
    hint.hidden = isUsableHtml(html) || !html.trim();
    if (reveal && appeared && !hint.hidden) hint.scrollIntoView({ block: "nearest" });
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
    const focused = document.activeElement?.closest(".asset-card")?.dataset.choice === choice;
    refreshAssetSelect();
    renderAssetLibrary();
    if (focused) assetCard(choice)?.querySelector(".pin-button").focus();
  }

  function createAssetCard({ choice, name, subtitle, image, custom = false }) {
    const active = state.activeAsset === choice;
    const card = document.createElement("article");
    card.className = `asset-card${custom ? " custom" : ""}${active ? " active" : ""}`;
    card.dataset.choice = choice;

    // The artwork and its name are one large button: picking a signature is
    // the reason to be here, so it takes one click anywhere on the card.
    const use = document.createElement("button");
    use.className = "asset-use";
    use.type = "button";
    if (active) use.setAttribute("aria-current", "true");
    use.title = t("assets.useNamed", { name });
    const preview = document.createElement("span");
    preview.className = `asset-preview${image ? "" : " template-icon"}`;
    if (image) {
      const logo = document.createElement("img");
      logo.src = image;
      logo.alt = "";
      logo.loading = "lazy";
      explainBlankArtwork(logo);
      preview.append(logo);
    } else {
      preview.textContent = "{T} HTML";
    }
    const body = document.createElement("span");
    body.className = "asset-card-body";
    const title = document.createElement("strong");
    title.textContent = name;
    const detail = document.createElement("small");
    detail.textContent = subtitle;
    body.append(title, detail);
    use.append(preview, body);
    use.addEventListener("click", async () => {
      dismissStyleError();
      try {
        await applyAssetChoice(choice);
        $("#asset-library").close();
      } catch (error) {
        setStyleStatus(errorMessage(error, "template.loadFailed"), "error");
      }
    });
    card.append(use);
    if (active) {
      const badge = document.createElement("span");
      badge.className = "asset-in-use";
      badge.textContent = t("assets.inUse");
      card.append(badge);
    }

    const actions = document.createElement("div");
    actions.className = "asset-card-actions";
    const iconButton = (className, label, title, action) => {
      const button = document.createElement("button");
      button.className = `icon-button ${className}`;
      button.type = "button";
      button.title = title;
      button.setAttribute("aria-label", label);
      button.addEventListener("click", () => action().catch((error) => setStyleStatus(errorMessage(error), "error")));
      actions.append(button);
      return button;
    };
    if (custom) iconButton("remove-button", t("assets.delete"), t("assets.delete"), () => removeUserAsset(choice));
    const userAsset = userAssetFromChoice(choice);
    const pinned = Boolean(userAsset ? userAsset.pinned : preferences.favorites.includes(choice));
    // The name stays, the pressed state tells; the tooltip says what a click does.
    iconButton("pin-button", t("assets.favorite"), t(pinned ? "assets.unpin" : "assets.pin"), () => togglePinned(choice))
      .setAttribute("aria-pressed", String(pinned));
    card.append(actions);
    return card;
  }

  // One bundled template ships a banner without a single visible pixel. An
  // empty frame looks like a broken image, so say what it is instead.
  function explainBlankArtwork(image) {
    image.addEventListener("load", () => {
      const canvas = document.createElement("canvas");
      [canvas.width, canvas.height] = [48, 8];
      const context = canvas.getContext("2d");
      context.fillStyle = "#fff";
      context.fillRect(0, 0, 48, 8);
      context.drawImage(image, 0, 0, 48, 8);
      if (context.getImageData(0, 0, 48, 8).data.every((value) => value > 250)) image.replaceWith(t("assets.noArtwork"));
    }, { once: true });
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
    const visible = (state.libraryOrder || state.catalog).filter((item) => !item.hidden &&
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
    if (!asset) return;
    let deleted = true;
    if (persistentStorageAvailable) {
      try {
        await deleteStoredAsset(asset.id);
      } catch {
        deleted = false;
      }
    }
    if (asset.previewUrl) URL.revokeObjectURL(asset.previewUrl);
    const position = state.userAssets.indexOf(asset);
    const wasActive = state.activeAsset === choice;
    state.userAssets = state.userAssets.filter((item) => item !== asset);
    // Never put another group's signature in its place.
    if (wasActive) await applyAssetChoice("none");
    refreshAssetSelect();
    renderAssetLibrary();
    if (!deleted) return setStyleStatus(message("assets.deleteUnavailable"), "error");
    setStyleStatus(message("assets.deleted", { name: asset.name }), "info", async () => {
      if (userAssetFromChoice(choice)) return; // Already back: a double click.
      const { previewUrl, ...restored } = asset;
      state.userAssets.splice(position, 0, restored);
      setStyleStatus("");
      if (persistentStorageAvailable) await persistAsset(restored);
      // A signature chosen since then stays.
      if (wasActive && state.activeAsset === "none") await applyAssetChoice(choice);
      refreshAssetSelect();
      if ($("#asset-library").open) {
        renderAssetLibrary();
        assetCard(choice)?.querySelector(".asset-use").focus();
      } else $("#manage-assets").focus();
    });
    $("#status .status-action").focus();
  }

  const assetCard = (choice) => [...document.querySelectorAll(".asset-card")].find((card) => card.dataset.choice === choice);

  async function saveAdvancedTemplate() {
    const html = $("#template-input").value;
    // On a phone the save button can be a screen below where messages appear.
    const answer = (...status) => {
      setStyleStatus(...status);
      if (mobileLayout.matches) $("#status").scrollIntoView({ block: "nearest" });
    };
    if (!html.trim()) return answer(message("template.empty"), "error");
    if (!isUsableHtml(html)) return answer(message("template.missingToken"), "error");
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
    if (persisted) answer(message("template.saved", { name }), "success");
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
    if (persisted) setStyleStatus(message("assets.logoSaved", { name }), "success");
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
      setStyleStatus(message("assets.storageUnavailable"), "error");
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
    const card = previewCard(index);
    if (!card) return renderPreview();
    if (card.nextElementSibling?.classList.contains("translation-block")) card.nextElementSibling.remove();
    const translation = state.translations[index]?.trim();
    if (translation) card.after(translationNode(translation, index));
    fitPreview();
    revealInPreview(index);
  }

  function renderPreview() {
    if (!state.data) return;
    clearExportResult();
    rememberPicks();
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
      const empty = document.createElement("div");
      empty.className = "empty-preview";
      const title = document.createElement("h2");
      title.textContent = t("preview.noSelection");
      const help = document.createElement("p");
      help.textContent = t("preview.noSelectionHelp");
      empty.append(title, help);
      capture.append(empty);
    }
    updateWorkflow();
    fitPreview();
  }

  function buildEditor() {
    const list = $("#translation-list");
    // The list may be rebuilt under someone who is typing in it.
    const typing = document.activeElement?.closest("#translation-list textarea");
    const caret = typing && { id: typing.dataset.tweetId, from: typing.selectionStart, to: typing.selectionEnd };
    list.replaceChildren();
    const firstReply = state.data.tweets.findIndex((tweet) => tweet.relation === "reply");
    state.data.tweets.forEach((tweet, index) => {
      if (index === firstReply && index > 0) {
        const group = document.createElement("h3");
        group.className = "list-group";
        group.dataset.count = state.data.tweets.length - index;
        group.textContent = t("editor.replies", { count: group.dataset.count });
        list.append(group);
      }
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
      // Show what tells the posts apart: the author in a conversation, the
      // time among the posts of one account.
      if (state.data.mode === "timeline") {
        const time = document.createElement("time");
        if (tweet.createdAt) time.dateTime = tweet.createdAt;
        time.textContent = shortTime(tweet.createdAt);
        originalMeta.append(time);
      } else {
        const name = document.createElement("strong");
        name.textContent = tweet.author.name;
        const handle = document.createElement("span");
        handle.className = "original-handle";
        handle.textContent = `@${tweet.author.screenName}`;
        originalMeta.append(name, handle);
      }
      if (relationLabel(tweet, index)) {
        const label = document.createElement("span");
        label.className = "relation-label";
        label.textContent = relationLabel(tweet, index);
        originalMeta.append(label);
      }
      const original = document.createElement("div");
      original.className = "original";
      applyLanguage(original, tweet.lang);
      original.textContent = tweet.text;
      // Leaving a post out keeps its translation, and says so.
      const kept = document.createElement("div");
      kept.className = "kept-translation";
      kept.textContent = keptTranslation(index);
      originalWrap.append(originalMeta, original, kept);
      header.append(include, originalWrap);
      const textarea = document.createElement("textarea");
      textarea.placeholder = t("editor.translationPlaceholder");
      textarea.value = state.translations[index] || "";
      textarea.dataset.index = index;
      textarea.dataset.tweetId = tweet.id;
      textarea.setAttribute("aria-label", t("editor.translate", { handle: tweet.author.screenName, index: index + 1 }));
      textarea.disabled = !state.included[index];
      include.addEventListener("change", () => {
        state.included[index] = include.checked;
        item.classList.toggle("disabled", !include.checked);
        textarea.disabled = !include.checked;
        kept.textContent = keptTranslation(index);
        dismissNotice();
        renderPreview();
        if (include.checked) revealInPreview(index);
      });
      // Anywhere on a post that is left out brings it in. Once it is in, its
      // text can be selected and copied without toggling anything.
      item.addEventListener("click", (event) => {
        if (state.included[index] || event.target === include || !getSelection().isCollapsed) return;
        include.click();
        if (!mobileLayout.matches) textarea.focus({ preventScroll: true });
      });
      textarea.addEventListener("focus", () => {
        state.editing = index;
        revealInPreview(index);
      });
      textarea.addEventListener("input", () => {
        state.translations[index] = textarea.value;
        rememberTranslation(tweet.id, textarea.value);
        dismissNotice();
        clearExportResult();
        updateTranslationPreview(index);
      });
      item.append(header, textarea);
      list.append(item);
    });
    const field = caret && [...list.querySelectorAll("textarea")].find((node) => node.dataset.tweetId === caret.id && !node.disabled);
    if (field) {
      focusQuietly(field);
      field.setSelectionRange(caret.from, caret.to);
    }
  }

  // Focus set by the page, not by the user: the picture stays where it is.
  function focusQuietly(field) {
    followEditing = false;
    field.focus({ preventScroll: true });
    followEditing = true;
    state.editing = Number(field.dataset.index);
  }

  function keptTranslation(index) {
    const text = state.translations[index]?.trim();
    return text ? t("editor.kept", { text }) : "";
  }

  // From the picture back to the field that produced it.
  function editFromPreview(event) {
    if (mobileLayout.matches || !state.data || !getSelection().isCollapsed) return;
    const node = event.target.closest(".tweet-card, .translation-block");
    const card = node?.classList.contains("translation-block") ? node.previousElementSibling : node;
    const index = card ? state.data.tweets.findIndex((tweet) => tweet.id === card.dataset.tweetId) : -1;
    const field = index >= 0 && $(`#translation-list textarea[data-index="${index}"]`);
    if (!field) return;
    field.closest(".translation-item").scrollIntoView({ block: "nearest" });
    focusQuietly(field);
  }

  // Enough to tell posts of one account apart: the time this year, else the date.
  function shortTime(value) {
    const date = value ? new Date(value) : null;
    if (!date || Number.isNaN(date.valueOf())) return "";
    const thisYear = date.getFullYear() === new Date().getFullYear();
    return new Intl.DateTimeFormat(i18n.getLocale(), { timeZone: state.timeZone, month: "numeric", day: "numeric",
      ...(thisYear ? { hour: "2-digit", minute: "2-digit", hour12: false } : { year: "numeric" }) }).format(date);
  }

  function relationLabel(tweet, index) {
    if (state.data.mode === "timeline" && index === 0) return t("editor.latest");
    if (["reply", "timeline"].includes(tweet.relation)) return "";
    return t(tweet.relation === "target" ? "editor.target" : "editor.context");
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
      const label = item.querySelector(".relation-label");
      if (label) label.textContent = relationLabel(tweet, index);
      const time = item.querySelector("time");
      if (time) time.textContent = shortTime(tweet.createdAt);
      item.querySelector(".kept-translation").textContent = keptTranslation(index);
    });
    const group = $("#translation-list .list-group");
    if (group) group.textContent = t("editor.replies", { count: group.dataset.count });
    $("#recommended-selection").textContent = t(state.data.mode === "timeline" ? "editor.firstThree" : "editor.targetOnly");
  }

  function localizeInterface() {
    $("#query-button").textContent = t(queryController ? "query.loading" : "query.button");
    $("#download-button").textContent = t(exporting ? "export.generating" : "export.download");
    $("#download-button").title = `${t("export.download")} (${isMac ? "⌘S" : "Ctrl+S"})`;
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
    refreshSavedTranslations();
    state.translations = data.tweets.map((tweet) =>
      keep?.translations.get(tweet.id) ?? savedTranslations.get(tweet.id)?.text ?? "");
    // Earlier picks stand. A post that was not there when they were made (or
    // any post, the first time) is included if it is recommended or if the
    // user has already translated it.
    const picks = keep?.picks || savedPicks(data);
    state.included = data.tweets.map((tweet, index) => picks?.get(tweet.id) ??
      ((!picks && recommended[index]) || Boolean(state.translations[index])));
    buildEditor();
    renderPreview();
    localizeEditor();
    $("#translation-panel").hidden = false;
    $("#style-panel").hidden = false;
    if (keep) return 0;
    state.editing = following = -1;
    $("#translation-list").scrollTop = 0;
    $(".preview-scroll").scrollTop = 0;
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

  // A result may arrive long after it was asked for. It moves the cursor only
  // if the user is still waiting for it, not if they went on to something else
  // or have begun to type another link.
  function stillWaiting(asked) {
    if (mobileLayout.matches || touchDevice.matches || $("#asset-library").open || $("#tweet-url").value !== asked) return false;
    const focused = document.activeElement;
    return !focused || focused === document.body || $("#tweet-form").contains(focused);
  }

  // Ready to type: the first ticked post that still has no translation.
  function focusFirstField() {
    const open = state.included.findIndex((included, index) => included && !state.translations[index]?.trim());
    const index = open >= 0 ? open : state.included.indexOf(true);
    const field = index >= 0 && $(`#translation-list textarea[data-index="${index}"]`);
    if (!field) return;
    field.closest(".translation-item").scrollIntoView({ block: "nearest" });
    focusQuietly(field);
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
    if (mobileLayout.matches || touchDevice.matches) $("#tweet-url").blur(); // Puts the on-screen keyboard away.
    setStatus(message("query.reading"), "progress");
    try {
      const payload = await requestJson("/api/tweet", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url }),
        signal: controller.signal
      });
      if (controller.signal.aborted) return;
      // Reading the same posts again refreshes them; it does not start over.
      const again = state.data && canonicalUrl(state.data) === canonicalUrl(payload);
      const waiting = stillWaiting(url);
      const restored = loadData(payload, again ? { keep: currentWork() } : {});
      rememberQuery(canonicalUrl(payload));
      setStatus(restored ? message("translations.restored", { count: restored }) : "");
      if (waiting) focusFirstField();
    } catch (error) {
      if (controller.signal.aborted) return;
      setStatus(errorMessage(error, "error.queryUnavailable", state.data ? "query.failedKept" : undefined), "error");
      if (stillWaiting(url)) {
        $("#tweet-url").focus();
        $("#tweet-url").select();
      }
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

  // Called for every change to the picture.
  function clearExportResult() {
    revision += 1;
    if (!exporting && exportStatusState.type === "error" && exportStatusState.message) setExportStatus("");
    if (!lastExport) return;
    lastExport = null;
    $("#export-result").hidden = true;
  }

  // The download itself is still automatic. This row is the way out when the
  // browser cannot download a generated file (in-app browsers such as WeChat),
  // and the way into the photo library on phones (the system share sheet).
  async function pngSize(blob) {
    try {
      const header = new DataView(await blob.slice(16, 24).arrayBuffer());
      const megabytes = blob.size / 1024 / 1024;
      const weight = megabytes >= 1 ? `${megabytes.toFixed(1)} MB` : `${Math.max(1, Math.round(blob.size / 1024))} KB`;
      return `${header.getUint32(0)} × ${header.getUint32(4)} px · ${weight}`;
    } catch {
      return ""; // The picture is fine without its caption.
    }
  }

  function showExportResult(blob, name, filename, details) {
    let file = null;
    let shareable = false;
    try {
      file = new File([blob], name, { type: "image/png" });
      shareable = Boolean(navigator.canShare?.({ files: [file] }));
    } catch {
      // No File constructor or no Web Share: the link below still works.
    }
    // Anything typed while the server was drawing is not in this picture.
    lastExport = { file, stale: revision !== exportedRevision };
    $("#open-image").href = `/cache/${encodeURIComponent(filename)}.png`;
    $("#share-image").hidden = !shareable;
    $("#export-details").textContent = details;
    localizeExportResult();
    $("#export-result").hidden = false;
  }

  // On a phone the share sheet is how a picture reaches the photo library.
  function localizeExportResult() {
    $("#share-image").textContent = t(touchDevice.matches ? "export.shareMobile" : "export.share");
    $("#export-done").textContent = t(lastExport?.stale ? "export.doneStale" : "export.done");
  }

  async function shareExport() {
    if (!lastExport?.file) return;
    try {
      await navigator.share({ files: [lastExport.file] });
    } catch (error) {
      if (error?.name !== "AbortError") setExportStatus(message(touchDevice.matches ? "export.shareFailed" : "export.shareFailedMouse"), "error");
    }
  }

  async function requestRender() {
    exportedRevision = revision;
    const selection = state.data.tweets.flatMap((tweet, index) => state.included[index]
      ? [{ id: tweet.id, translation: state.translations[index] || "" }]
      : []);
    const payload = await requestJson("/api/render", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        tweet: canonicalUrl(state.data),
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
      body: JSON.stringify({ url: canonicalUrl(previous) })
    });
    const next = new Map((payload.tweets || []).map((tweet) => [tweet.id, tweet]));
    loadData(payload, { keep: currentWork() });
    const missing = selected.filter((tweet) => !next.has(tweet.id)).length;
    if (missing) return { outcome: "missing", count: missing };
    const changed = selected.some((tweet) => contentFingerprint(next.get(tweet.id)) !== contentFingerprint(tweet));
    return { outcome: changed ? "changed" : "unchanged" };
  }

  async function downloadPng() {
    if (exporting || queryController || !state.data) return;
    const button = $("#download-button");
    const pressed = document.activeElement === button;
    if (!state.included.some(Boolean)) {
      setExportStatus(message("export.selectFirst"), "error");
      return;
    }
    button.disabled = true;
    exporting = true;
    clearExportResult();
    updateWorkflow();
    button.textContent = t("export.generating");
    try {
      setExportStatus(message("export.progress"), "progress");
      let filename;
      try {
        filename = await requestRender();
      } catch (error) {
        if (error.code !== "SNAPSHOT_EXPIRED") throw error;
        setExportStatus(message("export.refreshing"), "progress");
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
        setExportStatus(message("export.progress"), "progress");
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
      showExportResult(blob, name, filename, await pngSize(blob));
    } catch (error) {
      setExportStatus(errorMessage(error, "export.renderFailed", "export.failure"), "error");
    } finally {
      exporting = false;
      updateWorkflow();
      button.textContent = t("export.download");
      // Disabling the button while it worked dropped the keyboard focus.
      if (pressed && document.activeElement === document.body) button.focus({ preventScroll: true });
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
    const before = state.data && { data: state.data, work: currentWork() };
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
    setStatus("");
    try { sessionStorage.removeItem(PICKS_KEY); } catch { /* Nothing was stored. */ }
    if (before) setStatus(message("export.cleared"), "info", "query", () => {
      queryController?.abort();
      loadData(before.data, { keep: before.work });
      $("#tweet-url").value = canonicalUrl(before.data);
      rememberQuery(canonicalUrl(before.data));
      setStatus("");
      if (!mobileLayout.matches && !touchDevice.matches) focusFirstField();
    });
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
      updateTemplateHint();
      refreshAssetSelect();
      renderPreview();
      return true;
    } catch (error) {
      setStyleStatus(errorMessage(error, "template.loadFailed"), "error");
      return false;
    }
  }

  function openLibrary() {
    $("#asset-search").value = "";
    // What is in use comes first, then the favorites. The order is settled as
    // the library opens: starring a card must not move it under the pointer.
    const rank = (item) => {
      const choice = catalogChoice(item.id);
      return choice === state.activeAsset ? 0 : preferences.favorites.includes(choice) ? 1 : 2;
    };
    state.libraryOrder = [...state.catalog].sort((a, b) => rank(a) - rank(b));
    renderAssetLibrary();
    $("#asset-library").showModal();
    for (const scroller of [".library-shell", ".library-body"]) $(scroller).scrollTop = 0;
    // Type to search at once, except where that would raise a keyboard over the list.
    if (!touchDevice.matches) $("#asset-search").focus();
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
    $("#tweet-url").addEventListener("keydown", (event) => {
      if (!queryController || event.isComposing) return;
      // The button is disabled while loading; a corrected link must not wait.
      if (event.key === "Enter") {
        event.preventDefault();
        if (!event.repeat) queryTweet(event.target.value);
      }
    });
    // Coming back to the field means the next link: select the old one, so
    // that pasting replaces it instead of splicing the two together.
    let entering = false;
    $("#tweet-url").addEventListener("pointerdown", (event) => { entering = document.activeElement !== event.target; });
    $("#tweet-url").addEventListener("click", (event) => {
      if (entering && !touchDevice.matches && event.target.selectionStart === event.target.selectionEnd) event.target.select();
      entering = false;
    });
    $("#logo-select").addEventListener("change", async (event) => {
      dismissStyleError();
      try {
        await applyAssetChoice(event.target.value);
      } catch (error) {
        refreshAssetSelect(); // Back to the one still in use.
        setStyleStatus(errorMessage(error, "template.loadFailed"), "error");
      }
    });
    $("#custom-logo").addEventListener("change", async (event) => {
      const file = event.target.files?.[0];
      if (!file) return;
      try {
        await storeUploadedLogo(file);
      } catch (error) {
        setStyleStatus(errorMessage(error, "assets.logoSaveFailed"), "error");
      } finally {
        event.target.value = "";
      }
    });
    $("#font-size-select").addEventListener("change", (event) => {
      state.fontSize = Number(event.target.value);
      preferences.fontSize = state.fontSize;
      writePreferences();
      renderPreview();
      revealTranslation();
    });
    $("#show-counts").addEventListener("change", (event) => {
      state.showCounts = event.target.checked;
      preferences.showCounts = state.showCounts;
      writePreferences();
      renderPreview();
    });
    $("#template-input").addEventListener("input", (event) => {
      const html = event.target.value;
      state.draftTemplate = html;
      persistDraftTemplate(html);
      // Without {T} the translation has nowhere to go. Half-typed HTML must
      // not wipe it from the picture, so the last working signature stays.
      updateTemplateHint({ reveal: true });
      if (!html.trim() && isCustomHtml(state.activeAsset)) {
        leaveCustomHtml().catch((error) => setStyleStatus(errorMessage(error), "error"));
        return;
      }
      if (!isUsableHtml(html)) return;
      dismissStyleError();
      assetRequest += 1; // A signature still loading must not replace this one.
      state.template = html;
      state.logo = "none";
      state.customLogo = "";
      if (state.activeAsset !== "draft") {
        state.activeAsset = "draft";
        preferences.activeAsset = "draft";
        writePreferences();
        refreshAssetSelect();
      }
      renderPreview();
    });
    $("#save-template").addEventListener("click", () => saveAdvancedTemplate().catch((error) => setStyleStatus(errorMessage(error), "error")));
    $("#clear-template").addEventListener("click", () => {
      leaveCustomHtml().catch((error) => setStyleStatus(errorMessage(error), "error"));
    });
    $("#manage-assets").addEventListener("click", openLibrary);
    // A click beside the library closes it; a text selection that merely ends there does not.
    let pressedOutside = false;
    $("#asset-library").addEventListener("pointerdown", (event) => { pressedOutside = event.target === event.currentTarget; });
    $("#asset-library").addEventListener("click", (event) => {
      if (pressedOutside && event.target === event.currentTarget) event.currentTarget.close();
    });
    // A message shown in the library stays readable after it closes.
    $("#asset-library").addEventListener("close", () => { if ($("#library-status #status")) placeStatus("style"); });
    $("#preview-zoom").value = state.zoom;
    $("#preview-zoom").addEventListener("change", (event) => {
      state.zoom = preferences.zoom = event.target.value;
      writePreferences();
      fitPreview();
    });
    $("#close-library").addEventListener("click", () => $("#asset-library").close());
    $("#asset-search").addEventListener("input", renderAssetLibrary);
    $("#upload-logo").addEventListener("click", () => $("#custom-logo").click());
    $("#select-all").addEventListener("click", () => setSelection("all"));
    $("#recommended-selection").addEventListener("click", () => setSelection("recommended"));
    $("#select-none").addEventListener("click", () => setSelection("none"));
    $("#download-button").addEventListener("click", downloadPng);
    // Saving is what this shortcut means everywhere else; the browser's own
    // "save this web page" is never what someone editing here wants.
    $("#download-button").setAttribute("aria-keyshortcuts", isMac ? "Meta+S" : "Control+S");
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape" && queryController && !event.isComposing && !$("#asset-library").open) {
        queryController.abort();
        setStatus("");
        return;
      }
      if (event.key.toLowerCase() !== "s" || event.altKey || event.shiftKey || !(isMac ? event.metaKey : event.ctrlKey)) return;
      if (!state.data || $("#asset-library").open) return;
      event.preventDefault();
      if (!$("#download-button").disabled) downloadPng();
    });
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
    $("#capture").addEventListener("click", editFromPreview);
    // Photos and signatures arrive after the text and push it down. Stay with
    // the translation meanwhile, until the user scrolls the picture.
    $("#capture").addEventListener("load", () => { if (following >= 0) revealInPreview(following); }, true);
    for (const type of ["wheel", "touchmove", "pointerdown", "keydown"]) {
      $(".preview-scroll").addEventListener(type, () => { following = -1; }, { passive: true });
    }
    const resizeObserver = new ResizeObserver(fitPreview);
    resizeObserver.observe($("#capture"));
    resizeObserver.observe($(".preview-scroll"));
    const actionObserver = new ResizeObserver(() => {
      document.documentElement.style.setProperty("--action-height", `${$("#action-bar").offsetHeight}px`);
    });
    actionObserver.observe($("#action-bar"));
    mobileLayout.addEventListener("change", () => { updateWorkflow(); fitPreview(); });
  }

  window.TweetToaster = { renderForBot, loadData };
  document.addEventListener("DOMContentLoaded", async () => {
    emptyPreview = $("#capture .empty-preview").cloneNode(true);
    bind();
    updateWorkflow();
    localizeInterface();
    const params = new URLSearchParams(location.search);
    if (params.get("render") === "1") {
      document.body.classList.add("render-mode");
      return;
    }
    try {
      await initializeAssetLibrary();
    } catch (error) {
      state.logo = "none";
      state.activeAsset = "none";
      refreshAssetSelect();
      setStyleStatus(errorMessage(error, "assets.libraryUnavailable"), "error");
    }
    if (params.get("template")) await loadTemplateParam(params.get("template"));
    if (params.get("tweet")) {
      $("#tweet-url").value = params.get("tweet");
      queryTweet(params.get("tweet"));
    } else if (!mobileLayout.matches && !touchDevice.matches && document.activeElement === document.body) {
      $("#tweet-url").focus(); // The first task, without reaching for the mouse.
    }
  });
})();
