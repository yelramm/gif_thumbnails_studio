import { GIFEncoder, quantize, applyPalette } from "./vendor/gifenc.esm.js";
import { encodeAnimation } from "./vendor/wasm-webp/index.js";

const DEFAULTS = {
  width: 140,
  height: 140,
  padding: 25,
  radius: 12,
  background: "transparent",
};
const SUPER_SCALE = 4;
const EXPORT_SCALE = 12;
const ALPHA_CUTOFF = 128;
const MATTE_CLEAR_ALPHA = 10;

const els = {
  dropzone: document.getElementById("dropzone"),
  dropVeil: document.getElementById("drop-veil"),
  fileInput: document.getElementById("file-input"),
  emptyState: document.getElementById("empty-state"),
  previewBoard: document.getElementById("preview-board"),
  exportBtn: document.getElementById("export-btn"),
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
  progress: document.getElementById("progress"),
  progressBar: document.getElementById("progress-bar"),
  progressText: document.getElementById("progress-text"),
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

/** @type {{id:string,file:File,name:string,url:string,width:number,height:number,duration:number,status:string}[]} */
let queue = [];
let activeId = null;
let exporting = false;
let dragDepth = 0;
let jobSeq = 0;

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

function updateExportLabel() {
  const n = queue.length;
  const label = formatLabel();
  els.exportBtn.textContent = n > 1 ? `批量导出 ${label}（${n}）` : `导出 ${label}`;
  els.exportBtn.disabled = exporting || n === 0;
}

function jobBaseName(job) {
  return job.name
    .replace(/\.(mp4|m4v|mov|webm|avi|mkv)$/i, "")
    .replace(/[^\w\u4e00-\u9fff-]+/g, "_")
    .slice(0, 40);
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

  const specs = readSpecs();
  if (canvas.width !== specs.width || canvas.height !== specs.height) {
    canvas.width = specs.width;
    canvas.height = specs.height;
  }
  const ctx = canvas.getContext("2d", { alpha: true });
  // Preview keeps soft alpha so rounded corners look smooth on the checkerboard.
  renderFrame(ctx, video, specs, 2, { edgeMode: "soft" });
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
  card.innerHTML = `
    <div class="job-card-top">
      <span class="job-index">${String(index + 1).padStart(2, "0")}</span>
      <span class="job-state">${statusLabel(job.status)}</span>
      <button class="job-remove" type="button" data-remove="${job.id}" aria-label="移除">×</button>
    </div>
    <div class="job-frame">
      <canvas class="job-preview" width="${specs.width}" height="${specs.height}"></canvas>
      <video class="job-video" muted playsinline loop autoplay src="${job.url}"></video>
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

function drawCover(ctx, video, x, y, w, h) {
  const vw = video.videoWidth;
  const vh = video.videoHeight;
  if (!vw || !vh) return;

  const scale = Math.max(w / vw, h / vh);
  const sw = w / scale;
  const sh = h / scale;
  const sx = (vw - sw) / 2;
  const sy = (vh - sh) / 2;
  ctx.drawImage(video, sx, sy, sw, sh, x, y, w, h);
}

function buildRoundedContent(video, specs, scale) {
  const { width, height, padding, contentW, contentH, radius } = specs;
  const hiW = width * scale;
  const hiH = height * scale;
  const hiPad = padding * scale;
  const hiContentW = contentW * scale;
  const hiContentH = contentH * scale;
  const hiRadius = radius * scale;

  const hiCanvas = document.createElement("canvas");
  hiCanvas.width = hiW;
  hiCanvas.height = hiH;
  const hiCtx = hiCanvas.getContext("2d", { alpha: true });

  // Draw photo clipped to round-rect (browser AA on clip edge).
  hiCtx.clearRect(0, 0, hiW, hiH);
  hiCtx.save();
  hiCtx.imageSmoothingEnabled = true;
  hiCtx.imageSmoothingQuality = "high";
  roundRectPath(hiCtx, hiPad, hiPad, hiContentW, hiContentH, hiRadius);
  hiCtx.clip();
  drawCover(hiCtx, video, hiPad, hiPad, hiContentW, hiContentH);
  hiCtx.restore();

  // Coverage mask uses canvas AA (no hard binary cut) for PS-like soft silhouette.
  const mask = document.createElement("canvas");
  mask.width = hiW;
  mask.height = hiH;
  const maskCtx = mask.getContext("2d", { alpha: true });
  maskCtx.clearRect(0, 0, hiW, hiH);
  maskCtx.fillStyle = "#ffffff";
  roundRectPath(maskCtx, hiPad, hiPad, hiContentW, hiContentH, hiRadius);
  maskCtx.fill();

  hiCtx.globalCompositeOperation = "destination-in";
  hiCtx.drawImage(mask, 0, 0);
  hiCtx.globalCompositeOperation = "source-over";

  return { hiCanvas, hiW, hiH };
}

function chooseMatteHex(hiCanvas) {
  const ctx = hiCanvas.getContext("2d", { willReadFrequently: true });
  const { width, height } = hiCanvas;
  const data = ctx.getImageData(0, 0, width, height).data;
  let sum = 0;
  let count = 0;
  for (let i = 0; i < data.length; i += 32) {
    if (data[i + 3] < 200) continue;
    sum += data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114;
    count += 1;
  }
  const avg = count ? sum / count : 128;
  // Bright subject → black matte fringe; dark subject → white matte fringe.
  return avg >= 150 ? "#000000" : "#ffffff";
}

/**
 * Transparent round-rect like Photoshop:
 * - soft: keep real smooth alpha (WebP / preview)
 * - matte: secretly composite on white/black, bake AA fringe into RGB,
 *   then punch only the pure outside back to transparent (GIF-friendly)
 */
function renderFrame(outCtx, video, specs, scale = SUPER_SCALE, { edgeMode = "auto" } = {}) {
  const { width, height, background } = specs;
  const { hiCanvas, hiW, hiH } = buildRoundedContent(video, specs, scale);

  outCtx.imageSmoothingEnabled = true;
  outCtx.imageSmoothingQuality = "high";
  outCtx.clearRect(0, 0, width, height);

  if (background !== "transparent") {
    const composed = document.createElement("canvas");
    composed.width = hiW;
    composed.height = hiH;
    const cctx = composed.getContext("2d", { alpha: false });
    cctx.fillStyle = background;
    cctx.fillRect(0, 0, hiW, hiH);
    cctx.imageSmoothingEnabled = true;
    cctx.imageSmoothingQuality = "high";
    cctx.drawImage(hiCanvas, 0, 0);
    outCtx.drawImage(composed, 0, 0, hiW, hiH, 0, 0, width, height);
    return;
  }

  const mode = edgeMode === "auto" ? "soft" : edgeMode;

  if (mode === "soft") {
    outCtx.drawImage(hiCanvas, 0, 0, hiW, hiH, 0, 0, width, height);
    return;
  }

  // Matte bake → key outside back to transparent.
  const matteHex = chooseMatteHex(hiCanvas);
  const matted = document.createElement("canvas");
  matted.width = hiW;
  matted.height = hiH;
  const mctx = matted.getContext("2d", { alpha: false });
  mctx.fillStyle = matteHex;
  mctx.fillRect(0, 0, hiW, hiH);
  mctx.imageSmoothingEnabled = true;
  mctx.imageSmoothingQuality = "high";
  mctx.drawImage(hiCanvas, 0, 0);

  // Coverage guide (soft alpha) at output size — never key holes inside the subject.
  const cover = document.createElement("canvas");
  cover.width = width;
  cover.height = height;
  const coverCtx = cover.getContext("2d", { alpha: true });
  coverCtx.imageSmoothingEnabled = true;
  coverCtx.imageSmoothingQuality = "high";
  coverCtx.clearRect(0, 0, width, height);
  coverCtx.drawImage(hiCanvas, 0, 0, hiW, hiH, 0, 0, width, height);
  const coverData = coverCtx.getImageData(0, 0, width, height).data;

  outCtx.drawImage(matted, 0, 0, hiW, hiH, 0, 0, width, height);
  const img = outCtx.getImageData(0, 0, width, height);
  const data = img.data;
  for (let i = 0; i < data.length; i += 4) {
    if (coverData[i + 3] <= MATTE_CLEAR_ALPHA) {
      data[i] = 0;
      data[i + 1] = 0;
      data[i + 2] = 0;
      data[i + 3] = 0;
    } else {
      data[i + 3] = 255;
    }
  }
  outCtx.putImageData(img, 0, 0);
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

async function grabExportFrame(video, ctx, specs, t, { edgeMode = "soft", scale = EXPORT_SCALE } = {}) {
  let lastData = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    const seekTo = attempt === 0 ? t : Math.min(video.duration || t + 0.05, t + attempt * 0.04);
    await seekVideo(video, seekTo);
    await waitForPaintedFrame(video);
    if (video.readyState < 2) {
      await sleep(40);
    }

    renderFrame(ctx, video, specs, scale, { edgeMode });
    lastData = ctx.getImageData(0, 0, specs.width, specs.height);
    if (video.videoWidth > 0 && !contentLooksEmpty(lastData, specs)) {
      return lastData;
    }
    await sleep(30 + attempt * 20);
  }
  return lastData;
}

function buildTransparentIndex(rgba, paletteSize = 255, transparent) {
  const opaqueSamples = [];
  const solid = new Uint8ClampedArray(rgba.length);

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

  const colors =
    opaqueSamples.length === 0
      ? [[0, 0, 0]]
      : quantize(new Uint8Array(opaqueSamples), Math.max(2, Math.min(paletteSize, 255)));

  const mapped = applyPalette(solid, colors);
  const palette = transparent
    ? [[0, 0, 0], ...colors].slice(0, 256)
    : colors.slice(0, 256);
  while (palette.length < 2) palette.push([0, 0, 0]);

  const index = new Uint8Array((rgba.length / 4) | 0);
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

  els.progress.hidden = true;
  els.progressBar.style.width = "0%";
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
          scale: EXPORT_SCALE,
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
      // Transparent GIF: matte on white/black to bake AA, then key outside back to transparent.
      const frame = await grabExportFrame(work, ctx, specs, t, {
        edgeMode: transparent ? "matte" : "soft",
        scale: EXPORT_SCALE,
      });
      const { index, palette } = buildTransparentIndex(frame.data, 255, transparent);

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
  els.progressBar.style.width = "0%";
  els.progressText.textContent = `开始批量导出 ${label}…`;
  els.progress.hidden = false;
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

      els.progressText.textContent = `批量导出 ${label} ${q + 1}/${queue.length}：${job.name}`;
      els.progressBar.style.width = `${Math.round((q / queue.length) * 100)}%`;

      try {
        const result = await encodeJob(job, specs, format, (frame, total, phase) => {
          const local = frame / total;
          const overall = ((q + local) / queue.length) * 100;
          els.progressBar.style.width = `${Math.round(overall)}%`;
          const phaseText = phase === "encode" && format === "webp" && frame === total
            ? "编码中"
            : `${frame}/${total} 帧`;
          els.progressText.textContent = `批量 ${q + 1}/${queue.length} · ${job.name} · ${phaseText}`;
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

    els.progressBar.style.width = "100%";
    els.progressText.textContent = "批量完成";
    if (failed === 0) {
      setStatus(
        `已批量导出 ${success} 个 ${label}（${specs.width}×${specs.height}，圆角 ${specs.radius}px）。`,
        "is-ok"
      );
    } else {
      setStatus(`完成 ${success} 个，失败 ${failed} 个。可在队列中查看。`, "is-error");
    }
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
