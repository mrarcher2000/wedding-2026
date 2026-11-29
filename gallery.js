// ---------------------------------------------------------------------------
// Photo & video gallery.
//
// Uploads: ask our server for a presigned R2 URL (POST /api/gallery/upload-url),
// then PUT the file straight to R2 from the browser, with a progress bar.
// Browsing: GET /api/gallery returns every item with short-lived view and
// download URLs. See server.js and README.md.
// ---------------------------------------------------------------------------

const PASSWORD_KEY = "wedding-gallery-password";
const NAME_KEY = "wedding-gallery-uploader";
const PARALLEL_UPLOADS = 3;

const $ = (id) => document.getElementById(id);

const lockSection = $("gallery-lock");
const lockForm = $("gallery-lock-form");
const lockStatus = $("gallery-lock-status");
const appEl = $("gallery-app");
const unavailableEl = $("gallery-unavailable");

const uploadForm = $("upload-form");
const fileInput = $("file-input");
const dropzone = $("dropzone");
const uploaderInput = $("uploader-name");
const uploadBtn = $("upload-btn");
const queueEl = $("upload-queue");
const uploadStatus = $("upload-status");

const grid = $("gallery-grid");
const emptyEl = $("gallery-empty");
const countEl = $("gallery-count");

let config = { passwordRequired: false, maxUploadMb: 2048 };
let password = localStorage.getItem(PASSWORD_KEY) || "";
let items = [];
let filter = "all";
let pendingFiles = [];

// ---------- API helpers ----------

async function api(path, options = {}) {
  const res = await fetch(path, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...(password ? { "X-Gallery-Password": password } : {}),
      ...(options.headers || {}),
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

// ---------- Startup / password gate ----------

async function init() {
  uploaderInput.value = localStorage.getItem(NAME_KEY) || "";

  try {
    config = await api("/api/gallery/config");
  } catch {
    return showUnavailable("The gallery can't be reached right now. Please try again later.");
  }
  if (!config.configured) {
    return showUnavailable("The gallery isn't open yet — check back soon!");
  }

  if (config.passwordRequired && !password) return showLock();
  openGallery();
}

function showUnavailable(message) {
  unavailableEl.textContent = message;
  unavailableEl.hidden = false;
}

function showLock(message = "") {
  appEl.hidden = true;
  lockSection.hidden = false;
  lockStatus.textContent = message;
  lockStatus.className = message ? "form-status error" : "form-status";
}

lockForm.addEventListener("submit", (e) => {
  e.preventDefault();
  password = $("gallery-password").value.trim();
  openGallery();
});

async function openGallery() {
  try {
    await loadItems();
  } catch (err) {
    if (err.status === 401) {
      password = "";
      localStorage.removeItem(PASSWORD_KEY);
      return showLock(config.passwordRequired ? "That password didn't work — please try again." : "");
    }
    return showUnavailable(err.message);
  }
  if (password) localStorage.setItem(PASSWORD_KEY, password);
  lockSection.hidden = true;
  appEl.hidden = false;
}

// ---------- Gallery grid ----------

async function loadItems() {
  const data = await api("/api/gallery");
  items = data.items || [];
  renderGrid();
}

function visibleItems() {
  return filter === "all" ? items : items.filter((i) => i.mediaType === filter);
}

function renderGrid() {
  const list = visibleItems();
  grid.replaceChildren(...list.map(renderTile));
  emptyEl.hidden = items.length > 0;

  const photos = items.filter((i) => i.mediaType === "image").length;
  const videos = items.length - photos;
  countEl.textContent = items.length
    ? `${photos} photo${photos === 1 ? "" : "s"} · ${videos} video${videos === 1 ? "" : "s"}`
    : "";
}

function renderTile(item, index) {
  const tile = document.createElement("figure");
  tile.className = `gallery-tile is-${item.mediaType}`;

  const open = document.createElement("button");
  open.type = "button";
  open.className = "gallery-tile-open";
  open.setAttribute("aria-label", `View ${item.filename}`);
  open.addEventListener("click", () => openLightbox(index));

  if (item.mediaType === "video") {
    const video = document.createElement("video");
    // "#t=0.1" makes most browsers paint the first frame as a thumbnail.
    video.src = `${item.viewUrl}#t=0.1`;
    video.preload = "metadata";
    video.muted = true;
    video.playsInline = true;
    open.append(video);
    const badge = document.createElement("span");
    badge.className = "play-badge";
    badge.setAttribute("aria-hidden", "true");
    badge.textContent = "▶";
    open.append(badge);
  } else {
    const img = document.createElement("img");
    img.src = item.viewUrl;
    img.alt = `Photo shared by ${item.uploader}`;
    img.loading = "lazy";
    img.decoding = "async";
    open.append(img);
  }

  const caption = document.createElement("figcaption");
  const who = document.createElement("span");
  who.textContent = item.uploader;
  const dl = document.createElement("a");
  dl.href = item.downloadUrl;
  dl.className = "tile-download";
  dl.textContent = "Download";
  dl.setAttribute("aria-label", `Download ${item.filename}`);
  caption.append(who, dl);

  tile.append(open, caption);
  return tile;
}

document.querySelectorAll(".filter-btn").forEach((btn) => {
  btn.addEventListener("click", () => {
    filter = btn.dataset.filter;
    document.querySelectorAll(".filter-btn").forEach((b) => b.classList.toggle("is-active", b === btn));
    renderGrid();
  });
});

// ---------- Lightbox ----------

const lightbox = $("lightbox");
const stage = $("lightbox-stage");
const lbCaption = $("lightbox-caption");
const lbDownload = $("lightbox-download");
let lbIndex = 0;

function openLightbox(index) {
  lbIndex = index;
  showLightboxItem();
  lightbox.hidden = false;
  document.body.classList.add("no-scroll");
  $("lightbox-close").focus();
}

function closeLightbox() {
  lightbox.hidden = true;
  stage.replaceChildren(); // stops any playing video
  document.body.classList.remove("no-scroll");
}

function showLightboxItem() {
  const list = visibleItems();
  if (!list.length) return closeLightbox();
  lbIndex = (lbIndex + list.length) % list.length;
  const item = list[lbIndex];

  let media;
  if (item.mediaType === "video") {
    media = document.createElement("video");
    media.controls = true;
    media.autoplay = true;
    media.playsInline = true;
  } else {
    media = document.createElement("img");
    media.alt = `Photo shared by ${item.uploader}`;
  }
  media.src = item.viewUrl;
  stage.replaceChildren(media);

  const date = new Date(item.uploadedAt).toLocaleDateString(undefined, { month: "short", day: "numeric" });
  lbCaption.textContent = `Shared by ${item.uploader} · ${date} · ${lbIndex + 1} of ${list.length}`;
  lbDownload.href = item.downloadUrl;
}

$("lightbox-close").addEventListener("click", closeLightbox);
$("lightbox-prev").addEventListener("click", () => { lbIndex--; showLightboxItem(); });
$("lightbox-next").addEventListener("click", () => { lbIndex++; showLightboxItem(); });
lightbox.addEventListener("click", (e) => {
  if (e.target === lightbox || e.target === stage) closeLightbox();
});
document.addEventListener("keydown", (e) => {
  if (lightbox.hidden) return;
  if (e.key === "Escape") closeLightbox();
  if (e.key === "ArrowLeft") { lbIndex--; showLightboxItem(); }
  if (e.key === "ArrowRight") { lbIndex++; showLightboxItem(); }
});

// Basic swipe support on phones.
let touchX = null;
lightbox.addEventListener("touchstart", (e) => { touchX = e.touches[0].clientX; }, { passive: true });
lightbox.addEventListener("touchend", (e) => {
  if (touchX === null) return;
  const dx = e.changedTouches[0].clientX - touchX;
  touchX = null;
  if (Math.abs(dx) > 50) { lbIndex += dx < 0 ? 1 : -1; showLightboxItem(); }
});

// ---------- Uploading ----------

function formatSize(bytes) {
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function setPendingFiles(fileList) {
  const maxBytes = config.maxUploadMb * 1024 * 1024;
  pendingFiles = [];
  queueEl.replaceChildren();

  for (const file of fileList) {
    const row = document.createElement("li");
    row.className = "upload-row";
    row.innerHTML = '<span class="upload-name"></span><span class="upload-state muted"></span><progress max="100" value="0"></progress>';
    row.querySelector(".upload-name").textContent = `${file.name} (${formatSize(file.size)})`;
    const state = row.querySelector(".upload-state");

    const isMedia = /^(image|video)\//.test(file.type);
    if (!isMedia) {
      state.textContent = "Not a photo or video — skipped";
      row.classList.add("is-error");
    } else if (file.size > maxBytes) {
      state.textContent = `Too large (max ${config.maxUploadMb} MB)`;
      row.classList.add("is-error");
    } else {
      state.textContent = "Ready";
      pendingFiles.push({ file, row, state, progress: row.querySelector("progress") });
    }
    queueEl.append(row);
  }

  uploadBtn.disabled = pendingFiles.length === 0;
  uploadStatus.textContent = "";
  uploadStatus.className = "form-status";
}

fileInput.addEventListener("change", () => setPendingFiles(fileInput.files));

["dragenter", "dragover"].forEach((type) =>
  dropzone.addEventListener(type, (e) => { e.preventDefault(); dropzone.classList.add("is-dragging"); })
);
["dragleave", "drop"].forEach((type) =>
  dropzone.addEventListener(type, (e) => { e.preventDefault(); dropzone.classList.remove("is-dragging"); })
);
dropzone.addEventListener("drop", (e) => setPendingFiles(e.dataTransfer.files));

function putToR2(url, entry) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", url);
    xhr.setRequestHeader("Content-Type", entry.file.type);
    xhr.upload.addEventListener("progress", (e) => {
      if (e.lengthComputable) entry.progress.value = Math.round((e.loaded / e.total) * 100);
    });
    xhr.addEventListener("load", () =>
      xhr.status >= 200 && xhr.status < 300 ? resolve() : reject(new Error(`Upload failed (${xhr.status})`))
    );
    xhr.addEventListener("error", () => reject(new Error("Network error — check your connection")));
    xhr.send(entry.file);
  });
}

async function uploadOne(entry, uploader) {
  entry.state.textContent = "Uploading…";
  try {
    const { url } = await api("/api/gallery/upload-url", {
      method: "POST",
      body: JSON.stringify({
        filename: entry.file.name,
        contentType: entry.file.type,
        size: entry.file.size,
        uploader,
      }),
    });
    await putToR2(url, entry);
    entry.progress.value = 100;
    entry.state.textContent = "Done ✓";
    entry.row.classList.add("is-done");
    return true;
  } catch (err) {
    entry.state.textContent = err.message;
    entry.row.classList.add("is-error");
    return false;
  }
}

uploadForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  if (!pendingFiles.length) return;

  const uploader = uploaderInput.value.trim();
  localStorage.setItem(NAME_KEY, uploader);

  uploadBtn.disabled = true;
  fileInput.disabled = true;
  uploadStatus.className = "form-status";
  uploadStatus.textContent = `Uploading ${pendingFiles.length} file${pendingFiles.length === 1 ? "" : "s"}… please keep this page open.`;

  const queue = [...pendingFiles];
  let ok = 0;
  const workers = Array.from({ length: Math.min(PARALLEL_UPLOADS, queue.length) }, async () => {
    while (queue.length) {
      if (await uploadOne(queue.shift(), uploader)) ok++;
    }
  });
  await Promise.all(workers);

  const failed = pendingFiles.length - ok;
  pendingFiles = [];
  fileInput.value = "";
  fileInput.disabled = false;

  uploadStatus.className = failed ? "form-status error" : "form-status success";
  uploadStatus.textContent = failed
    ? `${ok} uploaded, ${failed} failed — you can try those again.`
    : `Thank you! ${ok} file${ok === 1 ? "" : "s"} added to the gallery.`;

  try { await loadItems(); } catch { /* grid will refresh next visit */ }
});

init();
