/*
 * Swaps the generated claude.ai avatar for a user-supplied picture.
 *
 * The avatar's URL differs per account and changes whenever the avatar is
 * regenerated, so nothing is hardcoded: the script learns the current URL from
 * the account menu on the page and remembers it for the next load.
 *
 * Two mechanisms run together, both driven by the same selectors:
 *   1. A <style> rule using `content: url(...)`, which wins even while React
 *      is re-rendering and covers the element before it ever paints.
 *   2. A MutationObserver that rewrites img.src, so the original avatar is
 *      never fetched.
 * claude.ai's CSP allows `img-src data: blob: *`, so both are permitted.
 */
(() => {
  "use strict";

  const api = globalThis.browser ?? globalThis.chrome;

  const STYLE_ID = "claude-pfp-style";
  const ORIGINAL_ATTR = "data-claude-pfp-original";

  /* Everything that depends on claude.ai's DOM lives here. */
  const AVATAR_IMG = '[data-cds="Avatar"] img';
  // The account button in the sidebar footer: whatever it shows is *your* avatar.
  const SELF_IMG = '[data-testid="user-menu-button"] img';
  const GENERATED_IMG = 'img[src^="https://assets-proxy.anthropic.com/"][src$=".svg"]';
  // Ours already. Keeps the style rule matching after mechanism 2 rewrites src.
  const SWAPPED_IMG = `img[${ORIGINAL_ATTR}]`;
  // What the popup lists under "detected on claude.ai".
  const RECORDABLE = `${AVATAR_IMG}, ${GENERATED_IMG}`;

  const DEFAULTS = { enabled: true, image: "", mode: "auto", learnedUrl: "" };
  const settings = { ...DEFAULTS };

  const seen = new Map();
  const SEEN_LIMIT = 16;
  let seenFlushTimer = 0;
  let rescanQueued = false;

  // Derived from settings; rebuilt by refresh() whenever settings change.
  let targetSelector = "";
  let styleCss = "";

  const escapeCss = (value) => value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');

  /* ---------- what counts as a target ---------- */

  // One definition per mode, in CSS, so the stylesheet and the observer can
  // never disagree about which images they own.
  function selectorsForMode() {
    switch (settings.mode) {
      case "all":
        return [AVATAR_IMG];
      case "avatars":
        return [AVATAR_IMG, GENERATED_IMG];
      default:
        // The account menu identifies the avatar wherever it is rendered; the
        // learned URL then catches the same picture elsewhere (settings, etc).
        return settings.learnedUrl
          ? [SELF_IMG, `img[src="${escapeCss(settings.learnedUrl)}"]`]
          : [SELF_IMG];
    }
  }

  function refresh() {
    const selectors = selectorsForMode();
    targetSelector = selectors.join(", ");
    styleCss =
      settings.enabled && settings.image
        ? `${[...selectors, SWAPPED_IMG].join(", ")} {\n` +
          `  content: url("${escapeCss(settings.image)}") !important;\n` +
          `  object-fit: cover !important;\n` +
          `}\n`
        : "";
  }

  function isTarget(img) {
    const src = img.getAttribute("src");
    return Boolean(src) && src !== settings.image && img.matches(targetSelector);
  }

  /* ---------- the two mechanisms ---------- */

  function updateStyle() {
    let el = document.getElementById(STYLE_ID);
    if (!el) {
      if (!styleCss) return;
      el = document.createElement("style");
      el.id = STYLE_ID;
      document.documentElement.appendChild(el);
    }
    if (el.textContent !== styleCss) el.textContent = styleCss;
  }

  function applyTo(img) {
    if (!styleCss || !isTarget(img)) return;
    const original = img.getAttribute("src");
    if (!original.startsWith("data:")) img.setAttribute(ORIGINAL_ATTR, original);
    img.removeAttribute("srcset");
    img.setAttribute("src", settings.image);
  }

  /* ---------- walking the page ---------- */

  function visit(img) {
    learn(img);
    applyTo(img);
  }

  function scan(root) {
    if (!root || root.nodeType !== Node.ELEMENT_NODE) return;
    if (root.localName === "img") visit(root);
    else for (const img of root.querySelectorAll("img")) visit(img);
  }

  const applyAll = () => scan(document.documentElement);

  // learn() can fire mid-scan; collapse the rescan into one pass afterwards
  // instead of restarting the walk for every image already in flight.
  function queueRescan() {
    if (rescanQueued) return;
    rescanQueued = true;
    queueMicrotask(() => {
      rescanQueued = false;
      applyAll();
    });
  }

  /* ---------- learning which URL is the avatar ---------- */

  function learn(img) {
    // Read through a swap we already made, so the original URL survives.
    const src = img.getAttribute(ORIGINAL_ATTR) || img.getAttribute("src") || "";
    if (!src || src.startsWith("data:")) return;

    const known = src === settings.learnedUrl;
    const self = known || img.matches(SELF_IMG);
    if (self && !known) {
      settings.learnedUrl = src;
      api.storage.local.set({ learnedUrl: src }).catch(() => {});
      refresh();
      updateStyle();
      queueRescan();
    }

    if (img.matches(RECORDABLE)) record(src, self, img.getAttribute("alt") || "");
  }

  // Feeds the popup's "detected on claude.ai" list.
  function record(url, self, alt) {
    const prev = seen.get(url);
    if (prev ? prev.self === self && prev.alt === alt : seen.size >= SEEN_LIMIT) return;
    seen.set(url, { url, alt, self });
    if (seenFlushTimer) return;
    seenFlushTimer = setTimeout(() => {
      seenFlushTimer = 0;
      const list = [...seen.values()].sort((a, b) => Number(b.self) - Number(a.self)).slice(0, 8);
      api.storage.local.set({ detected: list }).catch(() => {});
    }, 1000);
  }

  /* ---------- wiring ---------- */

  const observer = new MutationObserver((records) => {
    for (const record of records) {
      if (record.type !== "attributes") {
        for (const node of record.addedNodes) scan(node);
      } else if (record.target.localName === "img") {
        // The filter also matches iframe/script/source src changes, which are
        // frequent on this page and can never be avatars.
        visit(record.target);
      }
    }
  });

  function start() {
    updateStyle();
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["src", "srcset"],
    });
    applyAll();
  }

  function boot() {
    refresh();
    if (document.documentElement) return start();
    // document_start can beat <html> into existence in rare cases.
    new MutationObserver((_records, self) => {
      if (!document.documentElement) return;
      self.disconnect();
      start();
    }).observe(document, { childList: true, subtree: true });
  }

  api.storage.local
    .get(DEFAULTS)
    .then((stored) => Object.assign(settings, stored))
    .catch(() => {})
    .then(boot);

  api.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    let touched = false;
    for (const key of Object.keys(DEFAULTS)) {
      if (changes[key] && changes[key].newValue !== settings[key]) {
        settings[key] = changes[key].newValue;
        touched = true;
      }
    }
    if (!touched) return;
    refresh();
    // Put back whatever we swapped out before, so switching modes or images
    // does not leave stale pictures behind.
    for (const img of document.querySelectorAll(SWAPPED_IMG)) {
      const original = img.getAttribute(ORIGINAL_ATTR);
      img.removeAttribute(ORIGINAL_ATTR);
      if (img.getAttribute("src") !== original) img.setAttribute("src", original);
    }
    updateStyle();
    applyAll();
  });
})();
