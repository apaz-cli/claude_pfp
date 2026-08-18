"use strict";

const api = globalThis.browser ?? globalThis.chrome;

const MAX_EDGE = 512; // avatars never render bigger than this
const PASSTHROUGH_TYPES = new Set(["image/gif", "image/svg+xml"]); // resizing would kill animation / crispness
const PASSTHROUGH_LIMIT = 2 * 1024 * 1024;

const MODE_HINTS = {
  auto: "Finds your avatar in the account menu and replaces it everywhere it appears.",
  avatars: "Also replaces generated avatars that are not yours, wherever they show up.",
  all: "Replaces every avatar, including uploaded photos of other people.",
};

const el = (id) => document.getElementById(id);
const ui = {
  enabled: el("enabled"),
  preview: el("preview"),
  previewImg: el("previewImg"),
  previewEmpty: el("previewEmpty"),
  chooseBtn: el("chooseBtn"),
  clearBtn: el("clearBtn"),
  file: el("file"),
  imageUrl: el("imageUrl"),
  urlBtn: el("urlBtn"),
  mode: el("mode"),
  modeHint: el("modeHint"),
  detectedEmpty: el("detectedEmpty"),
  forgetBtn: el("forgetBtn"),
  chips: el("chips"),
  status: el("status"),
  pickHint: el("pickHint"),
};

let statusTimer = 0;

/*
 * Firefox tears down a toolbar popup as soon as a file dialog opens, so the
 * change event lands in a dead document and the pick is silently lost
 * (bugzilla 1658694 / 1378527). The supported workaround is to run the file
 * input from a tab, so in popup view "Choose image…" opens the options tab
 * instead. Assume popup until proven otherwise: guessing wrong that way just
 * opens a tab, guessing wrong the other way loses the user's file.
 */
let isPopupView = true;

// Single owner of every popup-vs-tab difference, so behaviour and wording
// cannot start out disagreeing with each other.
function applyView(isPopup) {
  isPopupView = isPopup;
  ui.chooseBtn.textContent = isPopup ? "Choose image in a tab…" : "Choose image…";
  ui.chooseBtn.title = isPopup
    ? "Firefox closes this popup when a file dialog opens, so picking happens in a tab."
    : "";
  ui.pickHint.textContent = isPopup
    ? "or drop an image here, or paste one with Ctrl+V — both work right here."
    : "or drop an image here, or paste one with Ctrl+V";
}

async function detectView() {
  const tab = await api.tabs.getCurrent().catch(() => null);
  applyView(!tab);
}

async function openInTab() {
  try {
    await api.runtime.openOptionsPage();
  } catch {
    await api.tabs.create({ url: api.runtime.getURL("popup.html") });
  }
  window.close();
}

function setStatus(text, isError = false) {
  ui.status.textContent = text;
  ui.status.classList.toggle("error", isError);
  clearTimeout(statusTimer);
  if (text && !isError) {
    statusTimer = setTimeout(() => {
      ui.status.textContent = "";
    }, 2500);
  }
}

function showPreview(image) {
  const has = Boolean(image);
  ui.previewImg.hidden = !has;
  ui.previewEmpty.hidden = has;
  ui.previewImg.src = has ? image : "";
}

/* ---------- image handling ---------- */

function readAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(new Error("Could not read that file."));
    reader.readAsDataURL(file);
  });
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("That file is not an image Firefox can decode."));
    img.src = src;
  });
}

// Center-crops to a square and shrinks to at most MAX_EDGE, so a 6 MB phone
// photo does not end up living in extension storage.
async function toAvatarDataUrl(file) {
  if (!file.type.startsWith("image/")) throw new Error("That is not an image file.");

  if (PASSTHROUGH_TYPES.has(file.type)) {
    if (file.size > PASSTHROUGH_LIMIT) {
      throw new Error("GIF/SVG files must be under 2 MB.");
    }
    return readAsDataUrl(file);
  }

  // Decode straight from the blob: base64 would inflate a phone photo by a
  // third only for the decoder to undo it, and the canvas re-encodes anyway.
  const objectUrl = URL.createObjectURL(file);
  let img;
  try {
    img = await loadImage(objectUrl);
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
  const w = img.naturalWidth;
  const h = img.naturalHeight;
  if (!w || !h) return readAsDataUrl(file);

  const edge = Math.min(w, h);
  const size = Math.min(MAX_EDGE, edge);
  const canvas = document.createElement("canvas");
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext("2d");
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(img, (w - edge) / 2, (h - edge) / 2, edge, edge, 0, 0, size, size);

  const webp = canvas.toDataURL("image/webp", 0.92);
  return webp.startsWith("data:image/webp") ? webp : canvas.toDataURL("image/png");
}

async function useFile(file) {
  try {
    const image = await toAvatarDataUrl(file);
    await save({ image });
    showPreview(image);
    ui.imageUrl.value = "";
    setStatus(`Saved (${Math.round(image.length / 1024)} KB).`);
  } catch (err) {
    setStatus(err.message, true);
  }
}

/* ---------- storage ---------- */

async function save(patch) {
  await api.storage.local.set(patch);
}

async function load() {
  const stored = await api.storage.local.get({
    enabled: true,
    image: "",
    mode: "auto",
    learnedUrl: "",
    detected: [],
  });

  ui.enabled.checked = stored.enabled;
  ui.mode.value = stored.mode;
  showPreview(stored.image);
  if (stored.image && !stored.image.startsWith("data:")) ui.imageUrl.value = stored.image;
  renderMode();
  renderDetected(stored.detected, stored.learnedUrl);
}

function renderMode() {
  ui.modeHint.textContent = MODE_HINTS[ui.mode.value];
}

// Read-only: the content script finds these itself. Shown so it is obvious
// whether detection has happened yet, and which avatar is being replaced.
const shown = { detected: [], learnedUrl: "" };

function renderDetected(list, learnedUrl) {
  ui.chips.textContent = "";
  const items = Array.isArray(list) ? list : [];
  shown.detected = items;
  shown.learnedUrl = learnedUrl;
  ui.detectedEmpty.hidden = items.length > 0;
  ui.forgetBtn.hidden = items.length === 0 && !learnedUrl;
  for (const item of items) {
    const chip = document.createElement("span");
    chip.className = "chip";
    const mine = item.self || (learnedUrl && item.url === learnedUrl);
    const label = item.alt || item.url.split("/").pop();
    chip.textContent = mine ? `${label} — yours` : label;
    chip.title = item.url;
    if (mine) chip.classList.add("chip-self");
    ui.chips.appendChild(chip);
  }
}

/* ---------- events ---------- */

ui.chooseBtn.addEventListener("click", () => {
  if (isPopupView) openInTab();
  else ui.file.click();
});
ui.file.addEventListener("change", () => {
  const file = ui.file.files[0];
  if (file) useFile(file);
  ui.file.value = "";
});

ui.clearBtn.addEventListener("click", async () => {
  await save({ image: "" });
  showPreview("");
  ui.imageUrl.value = "";
  setStatus("Picture removed.");
});

ui.enabled.addEventListener("change", () => {
  save({ enabled: ui.enabled.checked });
  setStatus(ui.enabled.checked ? "Enabled." : "Disabled.");
});

ui.mode.addEventListener("change", () => {
  save({ mode: ui.mode.value });
  renderMode();
  setStatus("Saved.");
});

ui.forgetBtn.addEventListener("click", async () => {
  await save({ learnedUrl: "", detected: [] });
  renderDetected([], "");
  setStatus("Forgotten. Reload claude.ai to detect again.");
});

function applyUrl() {
  const value = ui.imageUrl.value.trim();
  if (!value) {
    setStatus("Enter an image URL first.", true);
    return;
  }
  if (!/^(https?:|data:image\/)/.test(value)) {
    setStatus("Use an http(s) or data:image URL.", true);
    return;
  }
  save({ image: value });
  showPreview(value);
  setStatus("Saved. The image is loaded from that URL each time.");
}

ui.urlBtn.addEventListener("click", applyUrl);
ui.imageUrl.addEventListener("keydown", (event) => {
  if (event.key === "Enter") applyUrl();
});

for (const type of ["dragenter", "dragover"]) {
  document.addEventListener(type, (event) => {
    event.preventDefault();
    ui.preview.classList.add("drag");
  });
}
for (const type of ["dragleave", "dragend"]) {
  document.addEventListener(type, () => ui.preview.classList.remove("drag"));
}
document.addEventListener("drop", (event) => {
  event.preventDefault();
  ui.preview.classList.remove("drag");
  const file = event.dataTransfer?.files?.[0];
  if (file) useFile(file);
});

document.addEventListener("paste", (event) => {
  const target = event.target;
  if (target instanceof HTMLInputElement && target.type === "url") return;
  const file = [...(event.clipboardData?.files || [])][0];
  if (file) {
    event.preventDefault();
    useFile(file);
  }
});

api.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (!changes.detected && !changes.learnedUrl) return;
  renderDetected(
    changes.detected ? changes.detected.newValue : shown.detected,
    changes.learnedUrl ? changes.learnedUrl.newValue : shown.learnedUrl,
  );
});

applyView(true); // safe default until detectView() resolves
detectView();
load().catch((err) => setStatus(err.message, true));
