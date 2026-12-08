import { GIFEncoder, quantize, applyPalette } from "./vendor/gifenc.esm.js";
import { encodeAnimation } from "./vendor/wasm-webp/index.js";

const DEFAULTS = {
  width: 140,
  height: 140,
  padding: 25,
  radius: 12,
  background: "transparent",
};
const MASK_SCALE = 16;
const PREVIEW_MASK_SCALE = 8;
const ALPHA_CUTOFF = 128;
/** Outside this coverage = hard-kill (true geometric round-rect cut). */
const MASK_HARD_CLEAR = 0.02;
/** Above this coverage always stays opaque (solid interior). */
const MASK_SOLID = 0.97;
/** 8×8 Bayer matrix normalized to 0..1 — stable across GIF frames (no shimmer). */
const BAYER8 = [
  [0 / 64, 48 / 64, 12 / 64, 60 / 64, 3 / 64, 51 / 64, 15 / 64, 63 / 64],
  [32 / 64, 16 / 64, 44 / 64, 28 / 64, 35 / 64, 19 / 64, 47 / 64, 31 / 64],
  [8 / 64, 56 / 64, 4 / 64, 52 / 64, 11 / 64, 59 / 64, 7 / 64, 55 / 64],
  [40 / 64, 24 / 64, 36 / 64, 20 / 64, 43 / 64, 27 / 64, 39 / 64, 23 / 64],
  [2 / 64, 50 / 64, 14 / 64, 62 / 64, 1 / 64, 49 / 64, 13 / 64, 61 / 64],
  [34 / 64, 18 / 64, 46 / 64, 30 / 64, 33 / 64, 17 / 64, 45 / 64, 29 / 64],
  [10 / 64, 58 / 64, 6 / 64, 54 / 64, 9 / 64, 57 / 64, 5 / 64, 53 / 64],
  [42 / 64, 26 / 64, 38 / 64, 22 / 64, 41 / 64, 25 / 64, 37 / 64, 21 / 64],
];

const els = {
  dropzone: document.getElementById("dropzone"),
  dropVeil: document.getElementById("drop-veil"),
  fileInput: document.getElementById("file-input"),
  emptyState: document.getElementById("empty-state"),
  previewBoard: document.getElementById("preview-board"),
  exportBtn: document.getElementById("export-btn"),
  exportBtnFill: document.getElementById("export-btn-fill"),
  exportBtnLabel: document.getElementById("export-btn-label"),
  exportFormat: document.getElementById("export-format"),
  resetBtn: document.getElementById("reset-btn"),
  clearDoneBtn: document.getElementById("clear-done-btn"),
  queuePanel: document.getElementById("queue-panel"),
  queueCount: document.getElementById("queue-count"),
  fps: document.getElementById("fps"),
  fpsValue: document.getElementById("fps-value"),
  maxDuration: document.getElementById("max-duration"),
  durationValue: document.getElementById("duration-value"),
  loopPreview: document.getElementById("loop-preview"),
  status: document.getElementById("status"),
  specWidth: document.getElementById("spec-width"),
  specHeight: document.getElementById("spec-height"),
  specPadding: document.getElementById("spec-padding"),
  specRadius: document.getElementById("spec-radius"),
  specWidthRange: document.getElementById("spec-width-range"),
  specHeightRange: document.getElementById("spec-height-range"),
  specPaddingRange: document.getElementById("spec-padding-range"),
  specRadiusRange: document.getElementById("spec-radius-range"),
  specBg: document.getElementById("spec-bg"),
  specBgColor: document.getElementById("spec-bg-color"),
  specBgSwatch: document.getElementById("spec-bg-swatch"),
};

/** @type {{id:string,file:File,name:string,url:string,width:number,height:number,duration:number,status:string,fit:{scale:number,panX:number,panY:number}}[]} */
let queue = [];
let activeId = null;
let exporting = false;
let dragDepth = 0;
let jobSeq = 0;

/** @type {null | {jobId:string, mode:"pan"|"scale", pointerId:number, startX:number, startY:number, panX:number, panY:number, scale:number, centerX:number, centerY:number, startDist:number}} */
let fitGesture = null;

function defaultFit() {
  return { scale: 1, panX: 0, panY: 0 };
}

function getJobFit(job) {
  if (!job.fit) job.fit = defaultFit();
  return job.fit;
}

function setStatus(message, type = "") {
  if (!els.status) return;
  els.status.textContent = message;
  els.status.classList.remove("is-error", "is-ok");
  if (type) els.status.classList.add(type);
}

function formatSeconds(value) {
  return Number(value).toFixed(1);
}

function clamp(n, min, max) {
  return Math.min(max, Math.max(min, n));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeHex(color) {
  const value = String(color || "").trim().toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(value)) return value;
  if (/^#[0-9a-f]{3}$/.test(value)) {
    return `#${value[1]}${value[1]}${value[2]}${value[2]}${value[3]}${value[3]}`;
  }
  return "#dfff4f";
}

function readBackground() {
  const preset = els.specBg.value || DEFAULTS.background;
  if (preset === "custom") {
    return normalizeHex(els.specBgColor.value);
  }
  return preset;
}

function syncBgControls() {
  const preset = els.specBg.value;
  const isTransparent = preset === "transparent";
  const isCustom = preset === "custom";
  els.specBgColor.disabled = isTransparent;
  if (preset === "#ffffff" || preset === "#000000") {
    els.specBgColor.value = preset;
  }
  if (isCustom && els.specBgColor.disabled) {
    els.specBgColor.disabled = false;
  }
  if (els.specBgSwatch) {
    els.specBgSwatch.classList.toggle("is-transparent", isTransparent);
    els.specBgSwatch.title = isTransparent ? "透明背景" : "背景颜色";
  }
}

function readSpecs() {
  let width = Math.round(Number(els.specWidth.value) || DEFAULTS.width);
  let height = Math.round(Number(els.specHeight.value) || DEFAULTS.height);
  let padding = Math.round(Number(els.specPadding.value) || 0);
  let radius = Math.round(Number(els.specRadius.value) || 0);
  const background = readBackground();

  width = clamp(width, 64, 512);
  height = clamp(height, 64, 512);
  const maxPad = Math.floor((Math.min(width, height) - 8) / 2);
  padding = clamp(padding, 0, Math.max(0, maxPad));
  const contentW = width - padding * 2;
  const contentH = height - padding * 2;
  radius = clamp(radius, 0, Math.floor(Math.min(contentW, contentH) / 2));

  return { width, height, padding, contentW, contentH, radius, background };
}

function syncSpecInputs(specs = readSpecs(), { rewriteFields = true } = {}) {
  if (rewriteFields) {
    els.specWidth.value = String(specs.width);
    els.specHeight.value = String(specs.height);
    els.specPadding.value = String(specs.padding);
    els.specRadius.value = String(specs.radius);
  }
  els.specWidthRange.value = String(specs.width);
  els.specHeightRange.value = String(specs.height);
  els.specPaddingRange.max = String(Math.max(0, Math.floor((Math.min(specs.width, specs.height) - 8) / 2)));
  els.specRadiusRange.max = String(Math.max(0, Math.floor(Math.min(specs.contentW, specs.contentH) / 2)));
  els.specPaddingRange.value = String(specs.padding);
  els.specRadiusRange.value = String(specs.radius);
  syncBgControls();

  document.documentElement.style.setProperty("--canvas-w", `${specs.width}px`);
  document.documentElement.style.setProperty("--canvas-h", `${specs.height}px`);
  document.documentElement.style.setProperty("--ar-w", String(specs.width));
  document.documentElement.style.setProperty("--ar-h", String(specs.height));
  document.documentElement.style.setProperty("--pad", `${specs.padding}px`);
  document.documentElement.style.setProperty("--thumb-w", `${specs.contentW}px`);
  document.documentElement.style.setProperty("--thumb-h", `${specs.contentH}px`);
  document.documentElement.style.setProperty("--corner", `${specs.radius}px`);

  // Refresh live previews to match the latest export specs.
  paintAllPreviews();
}

function bindSpecPair(numberEl, rangeEl) {
  const commitNumber = () => {
    syncSpecInputs(readSpecs(), { rewriteFields: true });
    updateExportLabel();
  };

  numberEl.addEventListener("input", () => {
    // Allow empty/partial typing without clamping the field back (e.g. "" -> 64).
    if (numberEl.value.trim() === "") return;
    const n = Number(numberEl.value);
    if (!Number.isFinite(n)) return;
    rangeEl.value = String(n);
    syncSpecInputs(readSpecs(), { rewriteFields: false });
    updateExportLabel();
  });
  numberEl.addEventListener("change", commitNumber);
  numberEl.addEventListener("blur", commitNumber);

  rangeEl.addEventListener("input", () => {
    numberEl.value = rangeEl.value;
    syncSpecInputs(readSpecs(), { rewriteFields: true });
    updateExportLabel();
  });
}

function allJobVideos() {
  return [...els.previewBoard.querySelectorAll(".job-video")];
}

function syncControls() {
  els.fpsValue.textContent = `${els.fps.value} FPS`;
  els.durationValue.textContent = `${formatSeconds(els.maxDuration.value)} s`;
  const loop = els.loopPreview.checked;
  for (const video of allJobVideos()) {
    video.loop = loop;
  }
  syncSpecInputs();
  updateExportLabel();
}

function readExportFormat() {
  return els.exportFormat?.value === "webp" ? "webp" : "gif";
}

function formatLabel(format = readExportFormat()) {
  return format === "webp" ? "WebP" : "GIF";
}

function setExportProgress(pct, labelText) {
  const p = Math.max(0, Math.min(100, Math.round(pct)));
  els.exportBtn.style.setProperty("--export-progress", `${p}%`);
  els.exportBtn.classList.toggle("is-busy", exporting);
  if (labelText != null && els.exportBtnLabel) {
    els.exportBtnLabel.textContent = labelText;
  }
  els.exportBtn.setAttribute("aria-valuenow", String(p));
}

function updateExportLabel() {
  const n = queue.length;
  const label = formatLabel();
  if (!exporting) {
    els.exportBtn.classList.remove("is-busy");
    els.exportBtn.style.setProperty("--export-progress", "0%");
    if (els.exportBtnLabel) {
      els.exportBtnLabel.textContent = n > 1 ? `批量导出 ${label}（${n}）` : `导出 ${label}`;
    }
  }
  // Keep clickable look during export — block re-entry via `exporting`, not opacity fade.
  els.exportBtn.disabled = n === 0;
  els.exportBtn.setAttribute("aria-disabled", exporting || n === 0 ? "true" : "false");
}

function jobBaseName(job) {
  return job.name
    .replace(/\.(mp4|m4v|mov|webm|avi|mkv)$/i, "")
    .replace(/[^\w\u4e00-\u9fff-]+/g, "_")
    .slice(0, 40);
}

function sanitizeJobName(raw) {
  return String(raw || "")
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "")
    .trim()
    .slice(0, 120);
}

function beginRenameJob(card, job) {
  const nameEl = card.querySelector(".job-name");
  if (!nameEl || nameEl.classList.contains("is-editing")) return;

  const input = document.createElement("input");
  input.type = "text";
  input.className = "job-name-input";
  input.value = job.name;
  input.setAttribute("aria-label", "重命名");
  input.spellcheck = false;

  nameEl.classList.add("is-editing");
  nameEl.replaceChildren(input);
  input.focus();
  input.select();

  let finished = false;
  const finish = (commit) => {
    if (finished) return;
    finished = true;
    if (commit) {
      const next = sanitizeJobName(input.value);
      if (next) job.name = next;
    }
    nameEl.classList.remove("is-editing");
    nameEl.textContent = job.name;
    nameEl.title = job.name;
  };

  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation();
      finish(true);
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      finish(false);
    }
  });
  input.addEventListener("blur", () => finish(true));
  input.addEventListener("click", (e) => e.stopPropagation());
  input.addEventListener("pointerdown", (e) => e.stopPropagation());
  input.addEventListener("dblclick", (e) => e.stopPropagation());
}

function statusLabel(status) {
  if (status === "ready") return "待导出";
  if (status === "running") return "导出中";
  if (status === "done") return "完成";
  if (status === "error") return "失败";
  return status;
}

function paintCardPreview(card) {
  const video = card.querySelector(".job-video");
  const canvas = card.querySelector(".job-preview");
  if (!video || !canvas || video.readyState < 2) return;

  const job = queue.find((item) => item.id === card.dataset.id);
  const specs = readSpecs();
  if (canvas.width !== specs.width || canvas.height !== specs.height) {
    canvas.width = specs.width;
    canvas.height = specs.height;
  }
  const ctx = canvas.getContext("2d", { alpha: true });
  // Preview keeps soft alpha so rounded corners look smooth on the checkerboard.
  renderFrame(ctx, video, specs, PREVIEW_MASK_SCALE, {
    edgeMode: "soft",
    fit: job ? getJobFit(job) : defaultFit(),
  });
  if (job && job.id === activeId) {
    drawFitOverlay(ctx, specs, getJobFit(job));
  }
}

function paintAllPreviews() {
  for (const card of els.previewBoard.querySelectorAll(".job-card")) {
    paintCardPreview(card);
  }
}

let previewLoopId = 0;
function ensurePreviewLoop() {
  if (previewLoopId) return;
  const tick = () => {
    if (!queue.length) {
      previewLoopId = 0;
      return;
    }
    paintAllPreviews();
    previewLoopId = requestAnimationFrame(tick);
  };
  previewLoopId = requestAnimationFrame(tick);
}

function createJobCard(job, index) {
  const card = document.createElement("article");
  card.className = "job-card";
  card.dataset.id = job.id;
  if (job.id === activeId) card.classList.add("is-active");
  if (job.status === "done") card.classList.add("is-done");
  if (job.status === "error") card.classList.add("is-error");

  const specs = readSpecs();
  getJobFit(job);
  card.innerHTML = `
    <div class="job-card-top">
      <span class="job-index">${String(index + 1).padStart(2, "0")}</span>
      <span class="job-state">${statusLabel(job.status)}</span>
      <button class="job-fit-reset text-link" type="button" data-fit-reset="${job.id}" title="复位画面">复位</button>
      <button class="job-remove" type="button" data-remove="${job.id}" aria-label="移除">×</button>
    </div>
    <div class="job-frame" data-fit-frame="${job.id}">
      <canvas class="job-preview" width="${specs.width}" height="${specs.height}"></canvas>
      <video class="job-video" muted playsinline loop autoplay src="${job.url}"></video>
      <div class="job-fit-hint">拖拽移动 · 滚轮/角点缩放</div>
    </div>
    <p class="job-name" title="${job.name.replace(/"/g, "&quot;")}">${job.name}</p>
    <p class="job-meta">${job.width}×${job.height} · ${Number(job.duration).toFixed(2)}s</p>
  `;

  const video = card.querySelector(".job-video");
  video.loop = els.loopPreview.checked;
  const startPaint = () => {
    paintCardPreview(card);
    video.play().catch(() => {});
    ensurePreviewLoop();
  };
  video.addEventListener("loadeddata", startPaint, { once: true });
  video.addEventListener("playing", () => ensurePreviewLoop());
  bindJobFitControls(card, job);

  const nameEl = card.querySelector(".job-name");
  nameEl.addEventListener("dblclick", (e) => {
    e.preventDefault();
    e.stopPropagation();
    beginRenameJob(card, job);
  });

  return card;
}

function renderQueue() {
  const hasItems = queue.length > 0;
  els.queuePanel.hidden = !hasItems;
  els.queueCount.textContent = `${queue.length} 个视频`;
  updateExportLabel();

  const existing = new Map(
    [...els.previewBoard.querySelectorAll(".job-card")].map((card) => [card.dataset.id, card])
  );
  const keepIds = new Set(queue.map((job) => job.id));

  for (const [id, card] of existing) {
    if (!keepIds.has(id)) card.remove();
  }

  if (!hasItems) {
    if (!els.previewBoard.querySelector("#empty-state")) {
      const empty = document.createElement("div");
      empty.id = "empty-state";
      empty.className = "board-empty";
      empty.textContent = "导入视频后，这里会为每个视频生成独立预览处理区";
      els.previewBoard.appendChild(empty);
    }
    return;
  }

  document.getElementById("empty-state")?.remove();

  queue.forEach((job, index) => {
    let card = existing.get(job.id);
    if (!card) {
      card = createJobCard(job, index);
      els.previewBoard.appendChild(card);
    } else {
      card.querySelector(".job-index").textContent = String(index + 1).padStart(2, "0");
      card.querySelector(".job-state").textContent = statusLabel(job.status);
      card.classList.toggle("is-active", job.id === activeId);
      card.classList.toggle("is-done", job.status === "done");
      card.classList.toggle("is-error", job.status === "error");
      // Keep DOM order aligned with queue.
      els.previewBoard.appendChild(card);
    }
  });

  ensurePreviewLoop();
}

function roundRectPath(ctx, x, y, w, h, r) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  if (typeof ctx.roundRect === "function") {
    ctx.roundRect(x, y, w, h, radius);
  } else {
    ctx.moveTo(x + radius, y);
    ctx.arcTo(x + w, y, x + w, y + h, radius);
    ctx.arcTo(x + w, y + h, x, y + h, radius);
    ctx.arcTo(x, y + h, x, y, radius);
    ctx.arcTo(x, y, x + w, y, radius);
    ctx.closePath();
  }
}

function drawCover(ctx, video, x, y, w, h, fit = defaultFit()) {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (!vw || !vh) return;

  const cover = Math.max(w / vw, h / vh);
  const zoom = Math.max(0.2, Number(fit.scale) || 1);
  const dw = vw * cover * zoom;
  const dh = vh * cover * zoom;
  const dx = x + (w - dw) / 2 + (Number(fit.panX) || 0);
  const dy = y + (h - dh) / 2 + (Number(fit.panY) || 0);
  ctx.drawImage(video, 0, 0, vw, vh, dx, dy, dw, dh);
}

function clampJobFit(job, specs) {
  const fit = getJobFit(job);
  fit.scale = clamp(Number(fit.scale) || 1, 0.5, 4);
  const vw = job.width || 1;
  const vh = job.height || 1;
  const cover = Math.max(specs.contentW / vw, specs.contentH / vh);
  const dw = vw * cover * fit.scale;
  const dh = vh * cover * fit.scale;
  const maxX = Math.max(8, (dw - specs.contentW) / 2 + specs.contentW * 0.35);
  const maxY = Math.max(8, (dh - specs.contentH) / 2 + specs.contentH * 0.35);
  fit.panX = clamp(Number(fit.panX) || 0, -maxX, maxX);
  fit.panY = clamp(Number(fit.panY) || 0, -maxY, maxY);
  return fit;
}

function parseRgb(color) {
  if (color === "transparent") return [255, 255, 255];
  const hex = normalizeHex(color);
  return [
    parseInt(hex.slice(1, 3), 16),
    parseInt(hex.slice(3, 5), 16),
    parseInt(hex.slice(5, 7), 16),
  ];
}

/** Sharp RGB at 1:1 — never upscale the whole frame then downscale (that caused WebP blur). */
function sampleSharpContent(specs, video, fit = defaultFit()) {
  const { width, height, padding, contentW, contentH } = specs;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d", { alpha: true, willReadFrequently: true });
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.clearRect(0, 0, width, height);
  drawCover(ctx, video, padding, padding, contentW, contentH, fit);
  return ctx.getImageData(0, 0, width, height);
}

/** Only the round-rect mask is supersampled, then averaged down for smooth coverage. */
function sampleCoverageMask(specs, maskScale = MASK_SCALE) {
  const { width, height, padding, contentW, contentH, radius } = specs;
  const mw = Math.max(1, Math.round(width * maskScale));
  const mh = Math.max(1, Math.round(height * maskScale));
  const hi = document.createElement("canvas");
  hi.width = mw;
  hi.height = mh;
  const hctx = hi.getContext("2d", { alpha: true });
  hctx.clearRect(0, 0, mw, mh);
  hctx.fillStyle = "#ffffff";
  roundRectPath(
    hctx,
    padding * maskScale,
    padding * maskScale,
    contentW * maskScale,
    contentH * maskScale,
    radius * maskScale
  );
  hctx.fill();

  const out = document.createElement("canvas");
  out.width = width;
  out.height = height;
  const octx = out.getContext("2d", { alpha: true, willReadFrequently: true });
  octx.imageSmoothingEnabled = true;
  octx.imageSmoothingQuality = "high";
  octx.clearRect(0, 0, width, height);
  octx.drawImage(hi, 0, 0, mw, mh, 0, 0, width, height);
  return octx.getImageData(0, 0, width, height);
}

function chooseMatteRgb(contentData, coverageData) {
  const d = contentData.data;
  const c = coverageData.data;
  let sum = 0;
  let count = 0;
  for (let i = 0; i < d.length; i += 16) {
    if (c[i + 3] < 220) continue;
    sum += d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114;
    count += 1;
  }
  const avg = count ? sum / count : 128;
  return avg >= 150 ? [0, 0, 0] : [255, 255, 255];
}

function drawFitOverlay(ctx, specs, fit) {
  const { padding, contentW, contentH, radius } = specs;
  const x = padding;
  const y = padding;
  ctx.save();
  ctx.strokeStyle = "rgba(17, 17, 17, 0.55)";
  ctx.lineWidth = 1.25;
  ctx.setLineDash([4, 3]);
  roundRectPath(ctx, x + 0.5, y + 0.5, contentW - 1, contentH - 1, Math.max(0, radius - 1));
  ctx.stroke();
  ctx.setLineDash([]);

  const handle = 7;
  const points = [
    [x, y],
    [x + contentW, y],
    [x, y + contentH],
    [x + contentW, y + contentH],
  ];
  ctx.fillStyle = "#111";
  ctx.strokeStyle = "#dfff4f";
  ctx.lineWidth = 1.5;
  for (const [px, py] of points) {
    ctx.beginPath();
    ctx.rect(px - handle / 2, py - handle / 2, handle, handle);
    ctx.fill();
    ctx.stroke();
  }

  ctx.fillStyle = "rgba(17, 17, 17, 0.55)";
  ctx.font = "10px Manrope, sans-serif";
  ctx.fillText(`${Math.round((fit.scale || 1) * 100)}%`, x + 6, y + contentH - 8);
  ctx.restore();
}

/**
 * Sharp subject + smooth corners:
 * - RGB drawn at final resolution (crisp)
 * - Only round-rect coverage is supersampled (smooth edge)
 * - soft: real AA alpha (WebP / preview)
 * - matte: GIF 1-bit path — geometric round-rect cut + Bayer dither + white/black matte
 */
function renderFrame(outCtx, video, specs, maskScale = MASK_SCALE, { edgeMode = "auto", fit = defaultFit() } = {}) {
  const { width, height, background } = specs;
  const content = sampleSharpContent(specs, video, fit);
  const coverage = sampleCoverageMask(specs, maskScale);
  const src = content.data;
  const cov = coverage.data;
  const out = outCtx.createImageData(width, height);
  const dst = out.data;

  const mode =
    background !== "transparent" ? "opaque" : edgeMode === "matte" ? "matte" : "soft";

  if (mode === "opaque") {
    const bg = parseRgb(background);
    for (let i = 0; i < dst.length; i += 4) {
      const a = cov[i + 3] / 255;
      dst[i] = Math.round(src[i] * a + bg[0] * (1 - a));
      dst[i + 1] = Math.round(src[i + 1] * a + bg[1] * (1 - a));
      dst[i + 2] = Math.round(src[i + 2] * a + bg[2] * (1 - a));
      dst[i + 3] = 255;
    }
  } else if (mode === "soft") {
    for (let i = 0; i < dst.length; i += 4) {
      const a = cov[i + 3] / 255;
      if (a <= 0) {
        dst[i] = 0;
        dst[i + 1] = 0;
        dst[i + 2] = 0;
        dst[i + 3] = 0;
      } else {
        // Straight alpha: keep sharp RGB, only coverage softens the corner.
        dst[i] = src[i];
        dst[i + 1] = src[i + 1];
        dst[i + 2] = src[i + 2];
        dst[i + 3] = Math.round(a * 255);
      }
    }
  } else {
    // GIF cannot do partial alpha. Approximate a soft round-rect by:
    // 1) hard-cutting anything outside the supersampled mask
    // 2) Bayer-dithering the coverage fringe (stable across frames)
    // 3) baking white/black matte into kept fringe RGB
    const matte = chooseMatteRgb(content, coverage);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = (y * width + x) * 4;
        const a = cov[i + 3] / 255;
        if (a <= MASK_HARD_CLEAR) {
          dst[i] = 0;
          dst[i + 1] = 0;
          dst[i + 2] = 0;
          dst[i + 3] = 0;
          continue;
        }

        const threshold = BAYER8[y & 7][x & 7];
        const keep = a >= MASK_SOLID || a > threshold * 0.9 + 0.05;
        if (!keep) {
          dst[i] = 0;
          dst[i + 1] = 0;
          dst[i + 2] = 0;
          dst[i + 3] = 0;
          continue;
        }

        dst[i] = Math.round(src[i] * a + matte[0] * (1 - a));
        dst[i + 1] = Math.round(src[i + 1] * a + matte[1] * (1 - a));
        dst[i + 2] = Math.round(src[i + 2] * a + matte[2] * (1 - a));
        dst[i + 3] = 255;
      }
    }
  }

  outCtx.clearRect(0, 0, width, height);
  outCtx.putImageData(out, 0, 0);
}

/**
 * Final geometric cut with the same round-rect as Radius:
 * anything outside the supersampled mask is forced transparent before GIF quantize.
 */
function cutToRoundRectMask(imageData, specs, maskScale = MASK_SCALE) {
  const coverage = sampleCoverageMask(specs, maskScale);
  const cov = coverage.data;
  const rgba = imageData.data;
  for (let i = 0; i < rgba.length; i += 4) {
    if (cov[i + 3] / 255 <= MASK_HARD_CLEAR) {
      rgba[i] = 0;
      rgba[i + 1] = 0;
      rgba[i + 2] = 0;
      rgba[i + 3] = 0;
    }
  }
  return imageData;
}

function waitForVideoEvent(video, eventName, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`等待 ${eventName} 超时`));
    }, timeoutMs);

    const onOk = () => {
      cleanup();
      resolve();
    };
    const onErr = () => {
      cleanup();
      reject(new Error("视频无法解码"));
    };
    const cleanup = () => {
      clearTimeout(timer);
      video.removeEventListener(eventName, onOk);
      video.removeEventListener("error", onErr);
    };

    video.addEventListener(eventName, onOk, { once: true });
    video.addEventListener("error", onErr, { once: true });
  });
}

async function seekVideo(video, time) {
  const target = Math.max(0, time);
  if (Math.abs(video.currentTime - target) < 0.0005 && video.readyState >= 2) {
    return;
  }
  video.currentTime = target;
  await waitForVideoEvent(video, "seeked");
}

async function waitForPaintedFrame(video) {
  if (typeof video.requestVideoFrameCallback === "function") {
    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      const id = video.requestVideoFrameCallback(() => finish());
      setTimeout(() => {
        try {
          video.cancelVideoFrameCallback?.(id);
        } catch {
          /* ignore */
        }
        finish();
      }, 250);
    });
    return;
  }
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
}

async function primeVideoDecoder(video) {
  if (video.readyState < 1) {
    await waitForVideoEvent(video, "loadedmetadata");
  }
  if (video.readyState < 2) {
    await waitForVideoEvent(video, "loadeddata");
  }

  // Warm the decoder so frame 0 is not an empty clear color.
  const warmAt = Math.min(0.08, Math.max(0, (video.duration || 0.2) * 0.05));
  await seekVideo(video, warmAt);
  await waitForPaintedFrame(video);
  await seekVideo(video, 0);
  await waitForPaintedFrame(video);

  if (!video.videoWidth || !video.videoHeight) {
    throw new Error("视频画面尚未就绪");
  }
}

function contentLooksEmpty(imageData, specs) {
  const { width, padding, contentW, contentH } = specs;
  const data = imageData.data;
  let samples = 0;
  let colorful = 0;
  const stepX = Math.max(1, Math.floor(contentW / 8));
  const stepY = Math.max(1, Math.floor(contentH / 8));

  for (let y = padding; y < padding + contentH; y += stepY) {
    for (let x = padding; x < padding + contentW; x += stepX) {
      const i = (y * width + x) * 4;
      const r = data[i];
      const g = data[i + 1];
      const b = data[i + 2];
      const a = data[i + 3];
      samples += 1;
      // Opaque and not near flat fill noise.
      if (a > 16 && (Math.abs(r - g) > 8 || Math.abs(g - b) > 8 || Math.abs(r - b) > 8 || r < 240 || g < 240 || b < 240)) {
        colorful += 1;
      }
    }
  }
  return samples > 0 && colorful / samples < 0.08;
}

async function grabExportFrame(video, ctx, specs, t, { edgeMode = "soft", maskScale = MASK_SCALE, fit = defaultFit() } = {}) {
  let lastData = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    const seekTo = attempt === 0 ? t : Math.min(video.duration || t + 0.05, t + attempt * 0.04);
    await seekVideo(video, seekTo);
    await waitForPaintedFrame(video);
    if (video.readyState < 2) {
      await sleep(40);
    }

    renderFrame(ctx, video, specs, maskScale, { edgeMode, fit });
    lastData = ctx.getImageData(0, 0, specs.width, specs.height);
    if (video.videoWidth > 0 && !contentLooksEmpty(lastData, specs)) {
      return lastData;
    }
    await sleep(30 + attempt * 20);
  }
  return lastData;
}

function canvasPointFromEvent(canvas, event, specs) {
  const rect = canvas.getBoundingClientRect();
  const x = ((event.clientX - rect.left) / Math.max(1, rect.width)) * specs.width;
  const y = ((event.clientY - rect.top) / Math.max(1, rect.height)) * specs.height;
  return { x, y };
}

function hitFitHandle(point, specs) {
  const { padding, contentW, contentH } = specs;
  const handles = [
    { id: "tl", x: padding, y: padding },
    { id: "tr", x: padding + contentW, y: padding },
    { id: "bl", x: padding, y: padding + contentH },
    { id: "br", x: padding + contentW, y: padding + contentH },
  ];
  const threshold = 12;
  for (const handle of handles) {
    if (Math.hypot(point.x - handle.x, point.y - handle.y) <= threshold) {
      return handle.id;
    }
  }
  return null;
}

function bindJobFitControls(card, job) {
  const frame = card.querySelector(".job-frame");
  const canvas = card.querySelector(".job-preview");
  if (!frame || !canvas) return;

  frame.addEventListener("pointerdown", (e) => {
    if (exporting) return;
    if (e.button != null && e.button !== 0) return;
    if (e.target.closest(".job-remove, .job-fit-reset")) return;

    activeId = job.id;
    card.classList.add("is-active");
    for (const other of els.previewBoard.querySelectorAll(".job-card")) {
      other.classList.toggle("is-active", other === card);
    }

    const specs = readSpecs();
    const fit = clampJobFit(job, specs);
    const point = canvasPointFromEvent(canvas, e, specs);
    const handle = hitFitHandle(point, specs);
    const centerX = specs.padding + specs.contentW / 2 + fit.panX;
    const centerY = specs.padding + specs.contentH / 2 + fit.panY;
    fitGesture = {
      jobId: job.id,
      mode: handle ? "scale" : "pan",
      pointerId: e.pointerId,
      startX: point.x,
      startY: point.y,
      panX: fit.panX,
      panY: fit.panY,
      scale: fit.scale,
      centerX,
      centerY,
      startDist: Math.max(8, Math.hypot(point.x - centerX, point.y - centerY)),
    };
    frame.classList.add("is-fitting");
    frame.setPointerCapture(e.pointerId);
    e.preventDefault();
    e.stopPropagation();
    paintCardPreview(card);
  });

  frame.addEventListener("pointermove", (e) => {
    if (!fitGesture || fitGesture.jobId !== job.id || fitGesture.pointerId !== e.pointerId) return;
    const specs = readSpecs();
    const fit = getJobFit(job);
    const point = canvasPointFromEvent(canvas, e, specs);

    if (fitGesture.mode === "pan") {
      fit.panX = fitGesture.panX + (point.x - fitGesture.startX);
      fit.panY = fitGesture.panY + (point.y - fitGesture.startY);
    } else {
      const dist = Math.max(8, Math.hypot(point.x - fitGesture.centerX, point.y - fitGesture.centerY));
      fit.scale = fitGesture.scale * (dist / fitGesture.startDist);
    }
    clampJobFit(job, specs);
    paintCardPreview(card);
    e.preventDefault();
  });

  const endGesture = (e) => {
    if (!fitGesture || fitGesture.jobId !== job.id) return;
    if (e && fitGesture.pointerId !== e.pointerId) return;
    fitGesture = null;
    frame.classList.remove("is-fitting");
    paintCardPreview(card);
  };

  frame.addEventListener("pointerup", endGesture);
  frame.addEventListener("pointercancel", endGesture);

  frame.addEventListener(
    "wheel",
    (e) => {
      if (exporting) return;
      e.preventDefault();
      activeId = job.id;
      const specs = readSpecs();
      const fit = getJobFit(job);
      const factor = e.deltaY > 0 ? 0.94 : 1.06;
      fit.scale *= factor;
      clampJobFit(job, specs);
      paintCardPreview(card);
      ensurePreviewLoop();
    },
    { passive: false }
  );
}

function buildTransparentIndex(rgba, width, height, paletteSize = 255, transparent) {
  const opaqueSamples = [];
  const solid = new Uint8ClampedArray(rgba.length);
  const pixelCount = width * height;

  for (let i = 0; i < rgba.length; i += 4) {
    const isClear = transparent && rgba[i + 3] < ALPHA_CUTOFF;
    if (!isClear) {
      opaqueSamples.push(rgba[i], rgba[i + 1], rgba[i + 2], 255);
      solid[i] = rgba[i];
      solid[i + 1] = rgba[i + 1];
      solid[i + 2] = rgba[i + 2];
      solid[i + 3] = 255;
    } else {
      solid[i] = 0;
      solid[i + 1] = 0;
      solid[i + 2] = 0;
      solid[i + 3] = 255;
    }
  }

  // Bias palette toward matte AA fringe so 1-bit GIF transparency keeps soft corners.
  if (transparent && width > 0 && height > 0) {
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const p = y * width + x;
        const i = p * 4;
        if (rgba[i + 3] < ALPHA_CUTOFF) continue;
        let fringe = x === 0 || y === 0 || x === width - 1 || y === height - 1;
        if (!fringe) {
          const n = [
            p - 1,
            p + 1,
            p - width,
            p + width,
          ];
          for (const q of n) {
            if (q < 0 || q >= pixelCount) continue;
            if (rgba[q * 4 + 3] < ALPHA_CUTOFF) {
              fringe = true;
              break;
            }
          }
        }
        if (!fringe) continue;
        for (let k = 0; k < 16; k++) {
          opaqueSamples.push(rgba[i], rgba[i + 1], rgba[i + 2], 255);
        }
      }
    }
  }

  const colors =
    opaqueSamples.length === 0
      ? [[0, 0, 0]]
      : quantize(new Uint8Array(opaqueSamples), Math.max(2, Math.min(paletteSize, 255)));

  const mapped = applyPalette(solid, colors);
  const palette = transparent
    ? [[0, 0, 0], ...colors].slice(0, 256)
    : colors.slice(0, 256);
  while (palette.length < 2) palette.push([0, 0, 0]);

  const index = new Uint8Array(pixelCount);
  for (let p = 0, i = 0; p < index.length; p++, i += 4) {
    if (transparent && rgba[i + 3] < ALPHA_CUTOFF) {
      index[p] = 0;
    } else {
      index[p] = transparent ? mapped[p] + 1 : mapped[p];
    }
  }

  return { index, palette };
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

function resetDragState() {
  dragDepth = 0;
  els.dropzone.classList.remove("is-dragging");
  els.dropVeil.hidden = true;
}

function setDragging(active) {
  if (active) {
    els.dropzone.classList.add("is-dragging");
    els.dropVeil.hidden = false;
  } else {
    resetDragState();
  }
}

function isVideoFile(file) {
  if (!file) return false;
  const name = (file.name || "").toLowerCase();
  if (file.type && file.type.startsWith("video/")) return true;
  return (
    name.endsWith(".mp4") ||
    name.endsWith(".m4v") ||
    name.endsWith(".mov") ||
    name.endsWith(".webm") ||
    name.endsWith(".avi") ||
    name.endsWith(".mkv")
  );
}

function collectVideoFiles(fileListLike) {
  const files = fileListLike ? [...fileListLike] : [];
  return files.filter(isVideoFile);
}

function pickDroppedFiles(dataTransfer) {
  if (!dataTransfer) return [];

  if (dataTransfer.files?.length) {
    return collectVideoFiles(dataTransfer.files);
  }

  const collected = [];
  if (dataTransfer.items?.length) {
    for (const item of dataTransfer.items) {
      if (item.kind === "file") {
        const file = item.getAsFile();
        if (file && isVideoFile(file)) collected.push(file);
      }
    }
  }
  return collected;
}

function probeVideoFile(file, url) {
  return new Promise((resolve, reject) => {
    const probe = document.createElement("video");
    probe.preload = "metadata";
    probe.muted = true;
    probe.playsInline = true;

    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("读取超时"));
    }, 15000);

    const cleanup = () => {
      clearTimeout(timer);
      probe.removeAttribute("src");
      try {
        probe.load();
      } catch {
        /* ignore */
      }
      probe.remove();
    };

    probe.onloadedmetadata = () => {
      const meta = {
        width: probe.videoWidth,
        height: probe.videoHeight,
        duration: probe.duration,
      };
      cleanup();
      resolve(meta);
    };
    probe.onerror = () => {
      cleanup();
      reject(new Error("无法解码"));
    };
    probe.src = url;
  });
}

async function selectJob(id) {
  const job = queue.find((item) => item.id === id);
  if (!job) return;

  activeId = id;
  renderQueue();

  for (const video of allJobVideos()) {
    const card = video.closest(".job-card");
    if (card?.dataset.id === id) {
      try {
        await video.play();
      } catch {
        /* ignore */
      }
    } else {
      video.pause();
    }
  }

  const activeCard = els.previewBoard.querySelector(`.job-card[data-id="${id}"]`);
  activeCard?.scrollIntoView({ block: "nearest", behavior: "smooth" });
}

async function addFiles(files) {
  if (exporting) return;
  resetDragState();

  const videos = collectVideoFiles(files);
  if (!videos.length) {
    setStatus("请选择视频文件（推荐 MP4）。", "is-error");
    return;
  }

  let added = 0;
  for (const file of videos) {
    const url = URL.createObjectURL(file);
    try {
      const meta = await probeVideoFile(file, url);
      jobSeq += 1;
      queue.push({
        id: `job-${jobSeq}`,
        file,
        name: file.name,
        url,
        width: meta.width,
        height: meta.height,
        duration: meta.duration,
        status: "ready",
        fit: defaultFit(),
      });
      added += 1;
    } catch (err) {
      console.error(err);
      URL.revokeObjectURL(url);
      setStatus(`跳过无法读取的文件：${file.name}`, "is-error");
    }
  }

  if (!added) return;

  if (!activeId) {
    await selectJob(queue[0].id);
  } else {
    renderQueue();
  }

  setStatus(`已加入 ${added} 个视频，队列共 ${queue.length} 个。`, "is-ok");
}

function removeJob(id) {
  if (exporting) return;
  const index = queue.findIndex((job) => job.id === id);
  if (index < 0) return;

  const [removed] = queue.splice(index, 1);
  URL.revokeObjectURL(removed.url);

  if (activeId === id) {
    activeId = queue[0]?.id || null;
    renderQueue();
    if (activeId) selectJob(activeId);
  } else {
    renderQueue();
  }
}

function clearQueue({ keepStatus = false } = {}) {
  if (exporting) return;
  resetDragState();

  for (const job of queue) {
    URL.revokeObjectURL(job.url);
  }
  queue = [];
  activeId = null;

  setExportProgress(0);
  renderQueue();
  if (!keepStatus) setStatus("");
}

function clearDoneJobs() {
  if (exporting) return;
  const keep = [];
  for (const job of queue) {
    if (job.status === "done") {
      URL.revokeObjectURL(job.url);
    } else {
      keep.push(job);
    }
  }
  queue = keep;
  if (!queue.some((job) => job.id === activeId)) {
    activeId = queue[0]?.id || null;
  }
  renderQueue();
  if (activeId) selectJob(activeId);
}

async function encodeJob(job, specs, format, onFrameProgress) {
  const work = document.createElement("video");
  work.muted = true;
  work.playsInline = true;
  work.preload = "auto";
  work.crossOrigin = "anonymous";
  work.src = job.url;

  try {
    await primeVideoDecoder(work);

    const fps = Number(els.fps.value);
    const maxDuration = Number(els.maxDuration.value);
    const duration = Math.min(work.duration || 0, maxDuration);
    const frameCount = Math.max(1, Math.round(duration * fps));
    const delayCs = Math.max(2, Math.round(100 / fps));
    const delayMs = Math.max(20, Math.round(1000 / fps));
    const transparent = specs.background === "transparent";
    const isWebp = format === "webp";
    const base = jobBaseName(job) || "padgif";

    const canvas = document.createElement("canvas");
    canvas.width = specs.width;
    canvas.height = specs.height;
    const ctx = canvas.getContext("2d", { willReadFrequently: true, alpha: true });

    if (isWebp) {
      /** @type {{data:Uint8Array,duration:number,config:{lossless:number,quality:number}}[]} */
      const frames = [];

      for (let i = 0; i < frameCount; i++) {
        const t = Math.min(duration, i / fps);
        // Soft alpha + lossless WebP = Photoshop-like smooth transparent corners.
        const frame = await grabExportFrame(work, ctx, specs, t, {
          edgeMode: "soft",
          maskScale: MASK_SCALE,
          fit: clampJobFit(job, specs),
        });
        frames.push({
          data: new Uint8Array(frame.data),
          duration: delayMs,
          config: { lossless: 1, quality: 100 },
        });

        if (onFrameProgress) onFrameProgress(i + 1, frameCount, "capture");
      }

      if (onFrameProgress) onFrameProgress(frameCount, frameCount, "encode");
      const bytes = await encodeAnimation(specs.width, specs.height, true, frames);
      if (!bytes) throw new Error("WebP 编码失败");

      return {
        blob: new Blob([bytes], { type: "image/webp" }),
        filename: `${base}-${specs.width}x${specs.height}.webp`,
        frameCount,
        format: "webp",
      };
    }

    const gif = GIFEncoder();

    for (let i = 0; i < frameCount; i++) {
      const t = Math.min(duration, i / fps);
      // Transparent GIF: dithered round-rect mask + matte, then a final geometric cut.
      const frame = await grabExportFrame(work, ctx, specs, t, {
        edgeMode: transparent ? "matte" : "soft",
        maskScale: MASK_SCALE,
        fit: clampJobFit(job, specs),
      });
      if (transparent) cutToRoundRectMask(frame, specs, MASK_SCALE);
      const { index, palette } = buildTransparentIndex(
        frame.data,
        specs.width,
        specs.height,
        255,
        transparent
      );

      gif.writeFrame(index, specs.width, specs.height, {
        palette,
        delay: delayCs,
        transparent,
        transparentIndex: 0,
        // Full frames so Finder/Quick Look can use frame 0 as a real thumbnail.
        dispose: 1,
        repeat: 0,
      });

      if (onFrameProgress) onFrameProgress(i + 1, frameCount, "encode");
    }

    gif.finish();
    const bytes = gif.bytes();
    return {
      blob: new Blob([bytes], { type: "image/gif" }),
      filename: `${base}-${specs.width}x${specs.height}.gif`,
      frameCount,
      format: "gif",
    };
  } finally {
    work.pause();
    work.removeAttribute("src");
    try {
      work.load();
    } catch {
      /* ignore */
    }
  }
}

async function exportBatch() {
  if (!queue.length || exporting) return;

  const specs = readSpecs();
  syncSpecInputs(specs);
  const format = readExportFormat();
  const label = formatLabel(format);

  exporting = true;
  updateExportLabel();
  setExportProgress(1, queue.length > 1 ? `批量导出 ${label} 1%` : `导出 ${label} 1%`);
  setStatus("");

  for (const video of allJobVideos()) video.pause();

  let success = 0;
  let failed = 0;

  try {
    for (let q = 0; q < queue.length; q++) {
      const job = queue[q];
      job.status = "running";
      activeId = job.id;
      renderQueue();
      await selectJob(job.id);

      const basePct = Math.round((q / queue.length) * 100);
      setExportProgress(
        basePct,
        queue.length > 1
          ? `批量 ${q + 1}/${queue.length} · ${basePct}%`
          : `导出 ${label} ${basePct}%`
      );

      try {
        const result = await encodeJob(job, specs, format, (frame, total) => {
          const local = frame / Math.max(1, total);
          const overall = ((q + local) / queue.length) * 100;
          const pct = Math.round(overall);
          setExportProgress(
            pct,
            queue.length > 1
              ? `批量 ${q + 1}/${queue.length} · ${pct}%`
              : `导出 ${label} ${pct}%`
          );
        });

        downloadBlob(result.blob, result.filename);
        job.status = "done";
        success += 1;
        // Give the browser a beat between multiple downloads.
        if (q < queue.length - 1) await sleep(350);
      } catch (err) {
        console.error(err);
        job.status = "error";
        failed += 1;
      }

      renderQueue();
    }

    setExportProgress(100, "导出完成");
    if (failed === 0) {
      setStatus(
        `已批量导出 ${success} 个 ${label}（${specs.width}×${specs.height}，圆角 ${specs.radius}px）。`,
        "is-ok"
      );
    } else {
      setStatus(`完成 ${success} 个，失败 ${failed} 个。可在队列中查看。`, "is-error");
    }
    await sleep(450);
  } finally {
    exporting = false;
    updateExportLabel();
    if (activeId) {
      try {
        await selectJob(activeId);
      } catch {
        /* ignore */
      }
    }
  }
}

function containsFiles(dataTransfer) {
  if (!dataTransfer) return false;
  if (dataTransfer.types) {
    const types = [...dataTransfer.types];
    return types.includes("Files") || types.includes("application/x-moz-file");
  }
  return Boolean(dataTransfer.files?.length || dataTransfer.items?.length);
}

function onDragEnter(e) {
  e.preventDefault();
  e.stopPropagation();
  if (!containsFiles(e.dataTransfer)) return;
  dragDepth += 1;
  setDragging(true);
}

function onDragOver(e) {
  e.preventDefault();
  e.stopPropagation();
  if (!containsFiles(e.dataTransfer)) return;
  if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
  setDragging(true);
}

function onDragLeave(e) {
  e.preventDefault();
  e.stopPropagation();
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) setDragging(false);
}

function onDrop(e) {
  e.preventDefault();
  e.stopPropagation();
  resetDragState();
  const files = pickDroppedFiles(e.dataTransfer);
  if (files.length) {
    addFiles(files);
  } else {
    setStatus("没有检测到可导入的视频文件。", "is-error");
  }
}

window.addEventListener("dragover", (e) => e.preventDefault());
window.addEventListener("drop", (e) => {
  e.preventDefault();
  resetDragState();
});
window.addEventListener("dragend", () => resetDragState());
document.addEventListener("visibilitychange", () => {
  if (document.hidden) resetDragState();
});

els.dropzone.addEventListener("dragenter", onDragEnter);
els.dropzone.addEventListener("dragover", onDragOver);
els.dropzone.addEventListener("dragleave", onDragLeave);
els.dropzone.addEventListener("drop", onDrop);
els.dropVeil.addEventListener("dragover", onDragOver);
els.dropVeil.addEventListener("drop", onDrop);

els.fileInput.addEventListener("change", () => {
  const files = els.fileInput.files;
  if (!files?.length) return;
  addFiles(files);
  els.fileInput.value = "";
});

els.previewBoard.addEventListener("click", (e) => {
  const removeBtn = e.target.closest("[data-remove]");
  if (removeBtn) {
    e.preventDefault();
    e.stopPropagation();
    removeJob(removeBtn.getAttribute("data-remove"));
    return;
  }
  const resetBtn = e.target.closest("[data-fit-reset]");
  if (resetBtn) {
    e.preventDefault();
    e.stopPropagation();
    const id = resetBtn.getAttribute("data-fit-reset");
    const job = queue.find((item) => item.id === id);
    if (!job || exporting) return;
    job.fit = defaultFit();
    activeId = job.id;
    const card = els.previewBoard.querySelector(`.job-card[data-id="${id}"]`);
    if (card) paintCardPreview(card);
    renderQueue();
    return;
  }
  const item = e.target.closest(".job-card");
  if (item?.dataset.id) selectJob(item.dataset.id);
});

els.fps.addEventListener("input", syncControls);
els.maxDuration.addEventListener("input", syncControls);
els.loopPreview.addEventListener("change", syncControls);
els.exportFormat.addEventListener("change", updateExportLabel);
bindSpecPair(els.specWidth, els.specWidthRange);
bindSpecPair(els.specHeight, els.specHeightRange);
bindSpecPair(els.specPadding, els.specPaddingRange);
bindSpecPair(els.specRadius, els.specRadiusRange);

els.specBg.addEventListener("change", () => {
  if (els.specBg.value === "custom") {
    els.specBgColor.disabled = false;
  }
  syncControls();
});
els.specBgColor.addEventListener("input", () => {
  els.specBg.value = "custom";
  els.specBgColor.disabled = false;
  syncControls();
});
els.specBgColor.addEventListener("change", () => {
  els.specBg.value = "custom";
  syncControls();
});

els.exportBtn.addEventListener("click", exportBatch);
els.resetBtn.addEventListener("click", () => clearQueue());
els.clearDoneBtn.addEventListener("click", () => clearDoneJobs());

syncControls();
resetDragState();
renderQueue();

window.__PADGIF__ = {
  addFiles,
  clearQueue,
  resetDragState,
  readSpecs,
  getState: () => ({
    queueLength: queue.length,
    activeId,
    veilHidden: els.dropVeil.hidden,
    exportDisabled: els.exportBtn.disabled,
    fps: els.fps.value,
    maxDuration: els.maxDuration.value,
    loop: els.loopPreview.checked,
    specs: readSpecs(),
    status: els.status.textContent,
  }),
};

console.info("[PADGIF] ready: batch import + batch export");
