(function () {
  "use strict";

  const STORAGE_KEY = "tweetToaster.language.v1";
  // Keep both languages together so a new UI message cannot silently omit one.
  // These strings describe the application, never user text or template artwork.
  const entries = {
    "nav.workspace": ["工作区视图", "Workspace view"],
    "nav.edit": ["编辑内容", "Edit"],
    "nav.preview": ["预览图片", "Preview"],
    "nav.back": ["返回编辑", "Back to edit"],
    "query.label": ["X 主页、@用户名或推文链接", "X profile, @handle or post link"],
    "query.placeholder": ["@用户名或 x.com 链接", "@handle or x.com link"],
    "query.button": ["查询", "Load"],
    "query.loading": ["查询中…", "Loading…"],
    "query.reading": ["正在查询推文…", "Loading posts…"],
    "query.help": ["主页仅显示本人近期推文。", "Profiles show the account's own recent posts."],
    "query.failedKept": ["{message}下面仍是上一次的结果。", "{message} The previous posts are still shown."],
    "status.undo": ["撤销", "Undo"],
    "editor.title": ["推文与译文", "Posts"],
    "editor.help": ["勾选要出图的推文或回复；译文可留空。", "Select posts or replies to include. Translations are optional."],
    "editor.selection": ["批量选择", "Select posts"],
    "editor.target": ["本条", "This post"],
    "editor.targetOnly": ["仅本条", "This post"],
    "editor.all": ["全选", "All"],
    "editor.allLabel": ["全选", "Select all"],
    "editor.none": ["全不选", "None"],
    "editor.noneLabel": ["全不选", "Select none"],
    "editor.include": ["选中第 {index} 条推文（@{handle}）", "Include post {index} (@{handle})"],
    "editor.translate": ["第 {index} 条推文的译文（@{handle}）", "Translation for post {index} (@{handle})"],
    "editor.translationPlaceholder": ["输入译文（留空则只显示原文）", "Enter a translation (leave blank for original only)"],
    "editor.latest": ["最新", "Latest"],
    "editor.replies": ["回复 · {count}", "Replies · {count}"],
    "editor.kept": ["译文：{text}", "Translation: {text}"],
    "editor.selectedCount": ["已选 {selected} / {count}", "{selected} of {count} selected"],
    "editor.context": ["上文", "Earlier post"],
    "editor.firstThree": ["前 3 条", "First 3"],
    "style.title": ["样式", "Style"],
    "style.template": ["落款", "Signature"],
    "style.fontSize": ["译文字号", "Translation size"],
    "style.standard": ["标准", "Standard"],
    "style.compact": ["紧凑", "Compact"],
    "style.large": ["醒目", "Large"],
    "style.showCounts": ["显示回复、转发、喜欢的数量", "Show engagement counts"],
    "assets.loading": ["正在读取落款…", "Loading signatures…"],
    "assets.manage": ["全部落款…", "All signatures…"],
    "assets.none": ["不显示落款", "No signature"],
    "assets.draft": ["HTML 模板草稿", "HTML template draft"],
    "assets.unselected": ["未选择落款", "No signature selected"],
    "assets.favorites": ["常用", "Favorites"],
    "assets.inUse": ["使用中", "In use"],
    "assets.useNamed": ["使用“{name}”", "Use “{name}”"],
    "assets.pin": ["加入常用", "Add to favorites"],
    "assets.unpin": ["移出常用", "Remove from favorites"],
    "assets.favorite": ["常用", "Favorite"],
    "assets.delete": ["删除", "Delete"],
    "assets.deleted": ["已删除“{name}”。", "Deleted “{name}”."],
    "assets.noArtwork": ["仅译文，无图案", "Text only, no artwork"],
    "assets.noMatches": ["没有匹配的落款。可以上传自己的 Logo。", "No matching signatures. You can upload your own logo."],
    "assets.localLogo": ["上传的 Logo · {size} KB", "Uploaded logo · {size} KB"],
    "assets.localTemplate": ["HTML 模板", "HTML template"],
    "assets.itemCount": ["{count} 项", "{count} items"],
    "assets.itemCount.one": ["{count} 项", "{count} item"],
    "assets.persistUnavailable": ["没能保存到浏览器，关闭页面后会丢失；现在仍可使用。", "The browser could not save this. You can still use it in this session."],
    "assets.deleteUnavailable": ["已从页面移除，但浏览器没能删除保存的副本，下次打开可能再次出现。", "Removed from this page, but the browser could not delete its saved copy. It may come back next time."],
    "assets.storageUnavailable": ["浏览器不允许保存数据；上传的 Logo 和模板只在本次打开期间可用。", "This browser does not allow saving. Uploaded logos and templates work only in this session."],
    "assets.catalogUnavailable": ["内置落款暂时读取不到，仍可继续查询和出图。", "The built-in signatures could not be loaded. You can still load posts and export images."],
    "assets.libraryUnavailable": ["落款暂时不可用，仍可继续查询和出图。", "Signatures are unavailable right now. You can still load posts and export images."],
    "assets.logoSaveFailed": ["没能保存这个 Logo，请换一张图片再试。", "This logo could not be saved. Please try another image."],
    "assets.invalidLogo": ["Logo 仅支持 PNG、JPEG 或 WebP 图片。", "Logos must be PNG, JPEG or WebP images."],
    "assets.logoTooLarge": ["这张 Logo 超过 {limit} MB，无法用于出图，请换一张更小的图片。", "This logo is larger than {limit} MB and cannot be used for export. Please choose a smaller image."],
    "assets.defaultLogo": ["我的 Logo", "My logo"],
    "assets.logoSaved": ["已保存“{name}”。", "Saved “{name}”."],
    "library.title": ["落款", "Signatures"],
    "library.help": ["点选即可使用；加入常用的会出现在下拉菜单里。", "Click one to use it. Favorites also appear in the dropdown."],
    "library.done": ["完成", "Done"],
    "library.search": ["搜索角色、字幕组或落款名称", "Search characters, groups or signatures"],
    "library.upload": ["上传 Logo", "Upload logo"],
    "library.privacy": ["Logo 只存在此浏览器，保留原尺寸；仅在下载时临时上传用于出图。", "Logos stay in this browser at their original size and are sent only while exporting."],
    "library.mine": ["我的落款", "My signatures"],
    "library.builtin": ["内置落款", "Built-in signatures"],
    "template.advanced": ["高级 HTML 模板", "Advanced HTML template"],
    "template.help": [" 为译文；脚本等不安全内容会被移除。", " is replaced with your translation. Scripts and other unsafe content are removed."],
    "template.name": ["模板名称", "Template name"],
    "template.save": ["保存到我的落款", "Save to my signatures"],
    "template.disable": ["停用 HTML 模板", "Stop using HTML"],
    "template.privacy": ["草稿自动保存在此浏览器。", "Drafts are saved automatically in this browser."],
    "template.empty": ["请先输入模板 HTML。", "Enter your template HTML first."],
    "template.missingToken": ["模板里必须有 {T}，译文才有地方显示。", "Include {T} in your template so the translation can appear."],
    "template.defaultName": ["我的模板 {count}", "My template {count}"],
    "template.saved": ["已保存“{name}”。", "Saved “{name}”."],
    "template.readFailed": ["模板读取失败（{status}）。", "Could not load the template ({status})."],
    "template.tooLarge": ["模板文件过大。", "The template file is too large."],
    "template.loadFailed": ["无法读取这个模板。", "Could not load this template."],
    "footer.privacy": ["译文保存在此浏览器，仅在下载时上传用于出图；生成的图片会自动清理。", "Translations are saved in this browser and sent only while exporting. Generated images are cleared automatically."],
    "translations.restored": ["已恢复 {count} 条之前写过的译文。", "Restored {count} translations you wrote earlier."],
    "translations.restored.one": ["已恢复 {count} 条之前写过的译文。", "Restored {count} translation you wrote earlier."],
    "preview.title": ["图片预览", "Image preview"],
    "preview.zoom": ["预览缩放", "Preview zoom"],
    "preview.fitWidth": ["适合宽度", "Fit width"],
    "preview.fitPage": ["显示整张", "Whole image"],
    "preview.size": ["约 1280 × {height} px", "About 1280 × {height} px"],
    "preview.noPosts": ["暂无推文", "No posts loaded"],
    "preview.emptyTitle": ["暂无预览", "No preview yet"],
    "preview.emptyHelp": ["输入用户名或推文链接开始查询。", "Enter a handle or post link to get started."],
    "preview.postCount": ["{count} 条推文", "{count} posts"],
    "preview.postCount.one": ["{count} 条推文", "{count} post"],
    "preview.noSelection": ["没有选中推文", "No posts selected"],
    "preview.noSelectionHelp": ["勾选推文后会显示在这里。", "Tick posts to see them here."],
    "post.verified": ["已认证", "Verified"],
    "post.unknownUser": ["未知用户", "Unknown user"],
    "post.media": ["推文媒体", "Post media"],
    "post.replyingTo": ["回复 ", "Replying to "],
    "post.replies": ["{count} 回复", "{count} replies"],
    "post.replies.one": ["{count} 回复", "{count} reply"],
    "post.reposts": ["{count} 转发", "{count} reposts"],
    "post.reposts.one": ["{count} 转发", "{count} repost"],
    "post.likes": ["{count} 喜欢", "{count} likes"],
    "post.likes.one": ["{count} 喜欢", "{count} like"],
    "post.translationLogo": ["翻译组 Logo", "Translation group logo"],
    "export.reset": ["重新开始", "Start over"],
    "export.cleared": ["已清空。", "Cleared."],
    "export.download": ["下载 PNG", "Download PNG"],
    "export.generating": ["正在生成…", "Creating…"],
    "export.progress": ["正在生成图片，请稍候…", "Creating your image. Please wait…"],
    "export.selectFirst": ["请先勾选至少一条要出图的推文。", "Select at least one post to export."],
    "export.renderFailed": ["请稍后重试。", "Please try again."],
    "export.timeout": ["等待时间过长，请稍后重试。", "It took too long. Please try again."],
    "export.downloadFailed": ["下载中断，请重试。", "The download was interrupted. Please try again."],
    "export.failure": ["图片生成失败：{message}", "Export failed: {message}"],
    "export.done": ["PNG 已生成", "PNG ready"],
    "export.doneStale": ["PNG 已生成，不含之后的修改", "PNG ready, without your latest edits"],
    "export.share": ["分享…", "Share…"],
    "export.shareMobile": ["分享 / 存相册", "Share / save"],
    "export.open": ["打开图片", "Open image"],
    "export.shareFailed": ["无法调起系统分享；请点“打开图片”，再长按图片保存。", "Sharing is unavailable. Tap “Open image”, then press and hold the image to save it."],
    "export.shareFailedMouse": ["没能打开系统分享，请点“打开图片”另存。", "Sharing did not open. Use “Open image” to save it."],
    "export.refreshing": ["查询已过期，正在重新读取推文，译文会保留…", "This query expired. Reloading the posts and keeping your translations…"],
    "export.refreshFailed": ["查询已过期，重新读取推文时失败：{message}译文已保留，可稍后再次下载。", "This query expired and the posts could not be reloaded: {message} Your translations are kept. Please try the download again shortly."],
    "export.refreshedMissing": ["已重新读取推文，但有 {count} 条选中的推文已不在结果中，未生成图片。译文已保留，请检查选择后再下载；主页较旧的推文可改用具体推文链接。", "The posts were reloaded, but {count} selected posts are no longer in the results, so no image was generated. Your translations are kept. Review the selection and download again, or use a specific post link for older profile posts."],
    "export.refreshedMissing.one": ["已重新读取推文，但有 {count} 条选中的推文已不在结果中，未生成图片。译文已保留，请检查选择后再下载；主页较旧的推文可改用具体推文链接。", "The posts were reloaded, but {count} selected post is no longer in the results, so no image was generated. Your translations are kept. Review the selection and download again, or use a specific post link for older profile posts."],
    "export.refreshedChanged": ["推文内容在查询之后有变化，预览已更新、译文已保留。请确认预览后再次点击下载。", "These posts changed after you loaded them. The preview is updated and your translations are kept. Check the preview, then download again."],
    "export.selectionMissing": ["部分选中的推文已经读取不到，请重新查询；仍能读取的推文会保留译文。", "Some selected posts are no longer available. Load the posts again; translations are kept for the posts that can still be read."],
    "export.selectionUnavailable": ["选中的推文已经读取不到，请重新查询；仍能读取的推文会保留译文。", "The selected posts are no longer available. Load the posts again; translations are kept for the posts that can still be read."],
    "error.queryUnavailable": ["查询不到这个主页或推文，请稍后重试或改用具体推文链接。", "Could not load this profile or post. Please try again or use a specific post link."],
    "error.generic": ["操作失败，请稍后重试。", "Something went wrong. Please try again."],
    "error.network": ["网络连接失败，请检查网络后重试。", "Network error. Check your connection and try again."],
    "error.badResponse": ["服务暂时不可用（{status}），请稍后重试。", "The service is temporarily unavailable ({status}). Please try again."],
    "error.RATE_LIMITED": ["操作过于频繁，请稍等片刻再试。", "Too many requests. Please wait a moment and try again."],
    "error.TOO_MANY_JOBS": ["还有图片正在生成，请等它完成后再试。", "You already have exports in progress. Please wait for them to finish."],
    "error.SERVER_BUSY": ["服务器繁忙，请稍后重试。", "The server is busy. Please try again shortly."],
    "error.PROVIDER_BUSY": ["查询的人较多，请稍后重试。", "Many people are loading posts right now. Please try again shortly."],
    "error.PAYLOAD_TOO_LARGE": ["提交的内容过大，请换用更小的 Logo 或缩短模板。", "The request is too large. Use a smaller logo or a shorter template."],
    "error.TRANSLATION_TOO_LARGE": ["译文过长，请缩短后重试。", "The translation is too long. Please shorten it."],
    "error.IMAGE_TOO_TALL": ["图片过长，请减少选中的推文或缩短译文后重试。", "The image would be too tall. Select fewer posts or shorten the translations."],
    "error.RENDER_FAILED": ["请稍后重试。", "Please try again."],
    "error.CROSS_SITE_REQUEST": ["不支持来自其他网站的请求。", "Requests from other websites are not allowed."],
    "error.INVALID_JSON": ["请求内容无效，请刷新页面后重试。", "The request is invalid. Refresh the page and try again."],
    "error.METHOD_NOT_ALLOWED": ["请求内容无效，请刷新页面后重试。", "The request is invalid. Refresh the page and try again."],
    "error.TEMPLATE_NOT_FOUND": ["找不到这个模板。", "The template was not found."],
    "error.TEMPLATE_FETCH_FAILED": ["模板下载失败，请稍后重试。", "The template could not be downloaded. Please try again."],
    "error.INVALID_REMOTE_URL": ["这个地址无效。", "This address is invalid."],
    "error.UNSUPPORTED_REMOTE_HOST": ["不支持这个来源。", "This source is not supported."],
    "error.REMOTE_FETCH_FAILED": ["图片或模板下载失败，请稍后重试。", "An image or template could not be downloaded. Please try again."],
    "error.REMOTE_TIMEOUT": ["图片或模板下载超时，请稍后重试。", "Downloading an image or template took too long. Please try again."],
    "error.REMOTE_NOT_IMAGE": ["这个地址不是图片。", "This address is not an image."],
    "error.INVALID_INPUT": ["请输入 @用户名、X 主页或推文链接。", "Enter an @handle, X profile or post link."],
    "error.INVALID_URL": ["请输入具体的推文链接。", "Enter a specific post link."],
    "error.INVALID_SELECTION": ["请选择 1–30 条推文，并检查译文内容。", "Select 1–30 posts and check their translations."],
    "error.INVALID_TIME_ZONE": ["时区无效，请刷新页面后重试。", "The time zone is invalid. Refresh the page and try again."],
    "error.INVALID_LANGUAGE": ["界面语言无效，请选择 EN 或中文。", "Choose English or Chinese as the interface language."],
    "error.INVALID_SNAPSHOT": ["查询结果已失效，请重新查询；译文会保留。", "These results have expired. Load the posts again; your translations are kept."],
    "error.SNAPSHOT_MISMATCH": ["查询结果已失效，请重新查询；译文会保留。", "These results have expired. Load the posts again; your translations are kept."],
    "error.SNAPSHOT_EXPIRED": ["查询结果已失效，请重新查询；译文会保留。", "These results have expired. Load the posts again; your translations are kept."],
    "error.SNAPSHOT_UNAVAILABLE": ["暂时查询不到推文，请稍后重试。", "Posts can't be loaded right now. Please try again shortly."],
    "error.SNAPSHOT_TOO_LARGE": ["内容太多，请改用具体推文链接。", "There is too much here. Please use a specific post link."],
    "error.SELECTION_NOT_FOUND": ["部分选中的推文已经读取不到，请重新查询；仍能读取的推文会保留译文。", "Some selected posts are no longer available. Load the posts again; translations are kept for the posts that can still be read."],
    "error.TWEET_NOT_FOUND": ["推文不存在、已删除或暂时无法读取。", "This post was deleted, does not exist, or is temporarily unavailable."],
    "error.TIMELINE_NOT_FOUND": ["这个主页近期没有可读取的本人推文，请改用具体推文链接。", "No recent posts by this account could be read. Please use a specific post link."],
    "error.TIMELINE_UNAVAILABLE": ["暂时查询不到这个主页，请稍后重试或改用具体推文链接。", "This profile can't be loaded right now. Try again later or use a specific post link."],
    "error.PROVIDER_ERROR": ["暂时查询不到推文，请稍后重试。", "Posts can't be loaded right now. Please try again shortly."],
    "error.PROVIDER_UNAVAILABLE": ["暂时查询不到推文，请稍后重试。", "Posts can't be loaded right now. Please try again shortly."],
    "error.TEMPLATE_TOO_LARGE": ["模板文件过大。", "The template file is too large."],
    "error.INVALID_LOGO": ["Logo 仅支持 PNG、JPEG 或 WebP 图片。", "Logos must be PNG, JPEG or WebP images."],
    "error.LOGO_TOO_LARGE": ["Logo 过大，请换一张更小的图片。", "This logo is too large. Please choose a smaller image."],
    "error.QUEUE_FULL": ["服务器繁忙，请稍后重试。", "The server is busy. Please try again shortly."],
    "error.QUEUE_CLOSED": ["服务器繁忙，请稍后重试。", "The server is busy. Please try again shortly."],
    "error.JOB_TIMEOUT": ["生成超时，请稍后重试。", "It took too long. Please try again."],
    "error.JOB_NOT_FOUND": ["这次生成已失效，请重新下载。", "This export has expired. Please download again."],
    "error.JOB_FAILED": ["请稍后重试。", "Please try again."],
    "error.RENDER_TIMEOUT": ["生成超时，请稍后重试。", "It took too long. Please try again."],
    "error.RENDERER_CLOSED": ["服务器繁忙，请稍后重试。", "The server is busy. Please try again shortly."],
    "error.REMOTE_BODY_TOO_LARGE": ["文件过大。", "The file is too large."],
    "error.NOT_FOUND": ["请求内容无效，请刷新页面后重试。", "The request is invalid. Refresh the page and try again."],
    "error.BAD_REQUEST": ["请求内容无效，请检查输入后重试。", "The request is invalid. Check your input and try again."],
    "error.INTERNAL_ERROR": ["服务器暂时无法完成请求，请稍后重试。", "The server could not complete the request. Please try again."]
  };

  const messages = { zh: {}, en: {} };
  for (const [key, pair] of Object.entries(entries)) {
    messages.zh[key] = pair[0];
    messages.en[key] = pair[1];
  }
  Object.freeze(messages.zh);
  Object.freeze(messages.en);
  Object.freeze(messages);

  function normalizeLanguage(value) {
    if (typeof value !== "string") return null;
    if (/^zh(?:-|$)/i.test(value)) return "zh";
    if (/^en(?:-|$)/i.test(value)) return "en";
    return null;
  }

  function initialLanguage() {
    try {
      const saved = normalizeLanguage(localStorage.getItem(STORAGE_KEY));
      if (saved) return saved;
    } catch {
      // Storage may be blocked in private browsing; switching still works.
    }
    const preferred = navigator.languages?.length ? navigator.languages : [navigator.language];
    for (const candidate of preferred) {
      const supported = normalizeLanguage(candidate);
      if (supported) return supported;
    }
    return "en";
  }

  let language = initialLanguage();

  function t(key, params = {}) {
    if (!params || typeof params !== "object") params = {};
    if (Number(params.count) === 1 && messages.en[`${key}.one`]) key = `${key}.one`;
    const message = messages[language][key] ?? messages.en[key] ?? key;
    return message.replace(/\{([A-Za-z][A-Za-z0-9_]*)\}/g, (token, name) =>
      Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : token);
  }

  function matchingElements(root, selector) {
    const elements = [...root.querySelectorAll(selector)];
    if (root.matches?.(selector)) elements.unshift(root);
    return elements;
  }

  function apply(root = document) {
    for (const node of matchingElements(root, "[data-i18n]")) {
      node.textContent = t(node.dataset.i18n);
    }
    const allowedAttributes = new Set(["title", "aria-label", "placeholder"]);
    for (const node of matchingElements(root, "[data-i18n-attr]")) {
      for (const entry of node.dataset.i18nAttr.split(";")) {
        const separator = entry.indexOf(":");
        const attribute = entry.slice(0, separator).trim();
        const key = entry.slice(separator + 1).trim();
        if (separator > 0 && allowedAttributes.has(attribute) && key) node.setAttribute(attribute, t(key));
      }
    }
    document.documentElement.lang = language === "zh" ? "zh-CN" : "en";
    const control = document.querySelector("#language-switch");
    if (control) {
      control.dataset.language = language;
      for (const button of control.querySelectorAll("button[data-language]")) {
        const selected = button.dataset.language === language;
        button.setAttribute("aria-checked", String(selected));
        button.tabIndex = selected ? 0 : -1;
      }
    }
  }

  function setLanguage(value, { persist = true, emit = true } = {}) {
    const next = normalizeLanguage(value);
    if (!next) return false;
    const changed = language !== next;
    language = next;
    if (persist) {
      try { localStorage.setItem(STORAGE_KEY, language); } catch { /* Session-only is fine. */ }
    }
    apply();
    if (changed && emit) window.dispatchEvent(new CustomEvent("tweettoaster:languagechange", { detail: { language } }));
    return true;
  }

  function error(value, fallbackKey = "error.generic") {
    if (value?.i18nKey) return t(value.i18nKey, value.params);
    if (value?.code && messages.en[`error.${value.code}`]) return t(`error.${value.code}`);
    const message = typeof value === "string" ? value : value?.message;
    if (message) {
      // Translate known local errors even if the user switched during a request.
      const known = Object.keys(entries).find((key) => messages.zh[key] === message || messages.en[key] === message);
      if (known) return t(known);
      if (language === "zh" || !/[\u3400-\u9fff]/.test(message)) return message;
    }
    return t(fallbackKey);
  }

  window.TweetToasterI18n = Object.freeze({
    t, getLanguage: () => language, setLanguage, getLocale: () => language === "zh" ? "zh-CN" : "en-US",
    get locale() { return language === "zh" ? "zh-CN" : "en-US"; },
    apply, error, messages
  });
  apply();
})();
