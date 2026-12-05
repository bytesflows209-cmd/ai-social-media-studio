import { FFmpeg } from "@ffmpeg/ffmpeg";
import { toBlobURL } from "@ffmpeg/util";

const $ = (id) => document.getElementById(id);
const DB_NAME = "ai-social-media-studio";
const DB_VERSION = 1;
let ffmpeg;
let activeRecord;
let latestVideoUrl;
let retrySource;
const libraryUrls = [];
const assetUrls = [];
let cloudCapabilities = { checked: false, database: false, mediaStorage: false };

function status(message, kind = "") {
  $("status").textContent = message;
  $("status").className = `status ${kind}`;
}
function auth() {
  return { "Content-Type": "application/json", Authorization: `Bearer ${$("token").value}` };
}
async function post(path, data) {
  const response = await fetch(path, { method: "POST", headers: auth(), body: JSON.stringify(data) });
  if (!response.ok) {
    let message = `Request failed (${response.status})`;
    try { message = (await response.json()).error || message; } catch { /* response was not JSON */ }
    throw new Error(message);
  }
  return response;
}
function openDb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => request.result.createObjectStore("projects", { keyPath: "id" });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}
async function dbRequest(mode, action) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction("projects", mode);
    const request = action(tx.objectStore("projects"));
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    tx.oncomplete = () => db.close();
    tx.onerror = () => reject(tx.error);
  });
}
const persist = (record) => dbRequest("readwrite", (store) => store.put(record));
const allRecords = () => dbRequest("readonly", (store) => store.getAll());
const removeRecord = (id) => dbRequest("readwrite", (store) => store.delete(id));
async function persistQuietly(record) {
  try { await persist(record); return true; }
  catch (error) {
    console.warn("Local project save failed", error?.name || "unknown");
    return false;
  }
}

function showStory(script) {
  const output = $("result");
  output.replaceChildren();
  const title = document.createElement("h2");
  title.textContent = script.title || "Your story";
  output.append(title);
  const hook = document.createElement("p"); hook.textContent = script.hook || ""; output.append(hook);
  for (const scene of script.scenes || []) {
    const section = document.createElement("div"); section.className = "scene";
    const heading = document.createElement("h3"); heading.textContent = `Scene ${scene.scene || ""}: ${scene.visual || ""}`;
    const voice = document.createElement("p"); voice.textContent = scene.voiceover || "";
    section.append(heading, voice); output.append(section);
  }
  const meta = document.createElement("p"); meta.className = "muted";
  meta.textContent = `${script.caption || ""} ${(script.hashtags || []).join(" ")}`;
  output.append(meta); output.classList.remove("hidden");
}
async function imageFor(prompt) {
  return URL.createObjectURL(await (await post("/api/scene-image", { prompt })).blob());
}
async function speechFor(text) {
  return URL.createObjectURL(await (await post("/api/speech", { text, speaker: $("voice").value })).blob());
}
function loadImage(src) {
  return new Promise((resolve, reject) => {
    const image = new Image(); image.onload = () => resolve(image); image.onerror = reject; image.src = src;
  });
}
function audioDuration(src) {
  return new Promise((resolve, reject) => {
    const audio = new Audio(); audio.onloadedmetadata = () => resolve(audio.duration); audio.onerror = reject; audio.src = src;
  });
}
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function drawScene(ctx, image, caption, settings, opacity = 1) {
  ctx.globalAlpha = 1; if (opacity >= 1) { ctx.fillStyle = "#090910"; ctx.fillRect(0, 0, 720, 1280); }
  const scale = Math.max(720 / image.width, 1280 / image.height);
  const width = image.width * scale, height = image.height * scale;
  ctx.globalAlpha = opacity; ctx.drawImage(image, (720 - width) / 2, (1280 - height) / 2, width, height); ctx.globalAlpha = 1;
  if (!caption) return;
  const size = Number(settings.captionSize);
  const font = `800 ${size}px system-ui, sans-serif`;
  ctx.font = font; ctx.textAlign = "center"; ctx.textBaseline = "middle";
  const words = caption.split(/\s+/); const lines = []; let line = "";
  for (const word of words) {
    const next = line ? `${line} ${word}` : word;
    if (ctx.measureText(next).width > 620 && line) { lines.push(line); line = word; } else line = next;
  }
  if (line) lines.push(line);
  const shown = lines.slice(0, 4); const lineHeight = size * 1.25;
  const blockHeight = shown.length * lineHeight + 34;
  const top = settings.captionPosition === "top" ? 70 : settings.captionPosition === "middle" ? (1280 - blockHeight) / 2 : 1280 - blockHeight - 70;
  ctx.fillStyle = "rgba(0,0,0,.72)"; ctx.fillRect(28, top, 664, blockHeight);
  ctx.font = font; ctx.textAlign = "center"; ctx.textBaseline = "middle";
  shown.forEach((text, index) => {
    const y = top + 17 + lineHeight * (index + .5);
    ctx.lineWidth = Math.max(4, size / 8); ctx.strokeStyle = "#08080d"; ctx.strokeText(text, 360, y);
    ctx.fillStyle = settings.captionColor; ctx.fillText(text, 360, y);
  });
}
function videoSettings() {
  return {
    sceneDuration: Math.max(0, Math.min(30, Number($("sceneDuration").value) || 0)),
    transition: $("transition").value,
    captionPosition: $("captionPosition").value,
    captionColor: $("captionColor").value,
    captionSize: Math.max(28, Math.min(64, Number($("captionSize").value) || 44)),
    musicVolume: Math.max(0, Math.min(100, Number($("musicVolume").value) || 0)) / 100,
  };
}
function createThumbnail(image, title, settings) {
  const canvas = document.createElement("canvas"); canvas.width = 720; canvas.height = 1280;
  const ctx = canvas.getContext("2d"); drawScene(ctx, image, title, settings);
  return new Promise((resolve) => canvas.toBlob(resolve, "image/jpeg", .9));
}
async function renderWebm(assets, settings, musicFile) {
  if (!window.MediaRecorder || !HTMLCanvasElement.prototype.captureStream) {
    throw new Error("Video rendering requires a current desktop Chrome, Edge, or Firefox browser.");
  }
  const canvas = document.createElement("canvas"); canvas.width = 720; canvas.height = 1280;
  const ctx = canvas.getContext("2d"); const videoStream = canvas.captureStream(30);
  const audioContext = new AudioContext(); const mix = audioContext.createMediaStreamDestination();
  const narrationUrls = [];
  const narration = assets.map((asset) => {
    const sourceUrl = URL.createObjectURL(asset.audio); narrationUrls.push(sourceUrl);
    const audio = new Audio(sourceUrl);
    const source = audioContext.createMediaElementSource(audio); source.connect(mix); source.connect(audioContext.destination);
    return audio;
  });
  let music, musicUrl;
  if (musicFile) {
    musicUrl = URL.createObjectURL(musicFile); music = new Audio(musicUrl); music.loop = true; music.volume = settings.musicVolume;
    const source = audioContext.createMediaElementSource(music); source.connect(mix); source.connect(audioContext.destination);
  }
  const stream = new MediaStream([...videoStream.getVideoTracks(), ...mix.stream.getAudioTracks()]);
  const mime = ["video/webm;codecs=vp9,opus", "video/webm;codecs=vp8,opus", "video/webm"].find((type) => MediaRecorder.isTypeSupported(type));
  if (!mime) throw new Error("This browser has no supported WebM encoder.");
  const recorder = new MediaRecorder(stream, { mimeType: mime, videoBitsPerSecond: 4500000 }); const chunks = [];
  recorder.ondataavailable = (event) => { if (event.data.size) chunks.push(event.data); };
  const stopped = new Promise((resolve, reject) => { recorder.onstop = resolve; recorder.onerror = () => reject(new Error("Video encoding failed.")); });
  await audioContext.resume(); recorder.start(500); if (music) await music.play().catch(() => {});
  const total = assets.reduce((sum, asset) => sum + asset.duration, 0); let elapsed = 0; let previous;
  for (let i = 0; i < assets.length; i++) {
    const asset = assets[i]; const imageUrl = URL.createObjectURL(asset.image); const image = await loadImage(imageUrl); URL.revokeObjectURL(imageUrl);
    const narrationAudio = narration[i]; narrationAudio.currentTime = 0; narrationAudio.play().catch(() => {});
    const start = performance.now(); const end = start + asset.duration * 1000;
    while (performance.now() < end) {
      const remaining = end - performance.now();
      if (settings.transition === "fade" && previous && remaining > asset.duration * 1000 - 500) {
        const alpha = Math.min(1, (asset.duration * 1000 - remaining) / 500);
        drawScene(ctx, previous, "", settings); drawScene(ctx, image, asset.caption, settings, alpha);
      } else drawScene(ctx, image, asset.caption, settings);
      await wait(33);
    }
    narrationAudio.pause(); previous = image; elapsed += asset.duration;
    $("progress").value = Math.min(92, 55 + 37 * elapsed / total);
  }
  recorder.stop(); if (music) music.pause(); await stopped; await audioContext.close();
  if (musicUrl) URL.revokeObjectURL(musicUrl); narrationUrls.forEach(URL.revokeObjectURL);
  return new Blob(chunks, { type: mime });
}
async function convertToMp4(webm) {
  if (!ffmpeg) {
    status("Loading FFmpeg WebAssembly (~31 MB, first use only)…");
    const instance = new FFmpeg();
    instance.on("progress", ({ progress }) => { $("progress").value = 92 + Math.min(7, Math.round(progress * 7)); });
    instance.on("log", ({ message }) => console.debug("FFmpeg", message));
    // The worker is an ES module, so load FFmpeg's matching ESM core build.
    const base = "https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/esm";
    await instance.load({
      coreURL: await toBlobURL(`${base}/ffmpeg-core.js`, "text/javascript"),
      wasmURL: await toBlobURL(`${base}/ffmpeg-core.wasm`, "application/wasm"),
    });
    ffmpeg = instance;
  }
  status("Converting to MP4 on this device. This can take several minutes…");
  const input = "story-input.webm", output = "story-output.mp4";
  await ffmpeg.writeFile(input, new Uint8Array(await webm.arrayBuffer()));
  await ffmpeg.exec(["-i", input, "-c:v", "libx264", "-preset", "ultrafast", "-crf", "25", "-c:a", "aac", "-b:a", "128k", "-pix_fmt", "yuv420p", "-movflags", "+faststart", output]);
  const data = await ffmpeg.readFile(output);
  await ffmpeg.deleteFile(input); await ffmpeg.deleteFile(output);
  return new Blob([data], { type: "video/mp4" });
}
function saveDownload(link, blob, name) {
  if (link.dataset.url) URL.revokeObjectURL(link.dataset.url);
  const url = URL.createObjectURL(blob); link.href = url; link.download = name; link.dataset.url = url;
}
function setPlatformExportsEnabled(enabled) {
  document.querySelectorAll("[data-export-platform]").forEach((button) => { button.disabled = !enabled; });
}
function exportForPlatform(platform) {
  if (!activeRecord?.video) {
    $("exportStatus").textContent = "Finish MP4 export or open an MP4 project from your local library first.";
    return;
  }
  const safeTitle = (activeRecord.title || "roblox-story").normalize("NFKD").replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-|-$/g, "").slice(0, 80) || "roblox-story";
  const link = document.createElement("a");
  link.href = URL.createObjectURL(activeRecord.video);
  link.download = `${safeTitle}-${platform}.mp4`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 30_000);
  const platformName = { youtube: "YouTube Studio", instagram: "Instagram", facebook: "Facebook" }[platform];
  $("exportStatus").textContent = `Downloaded ${link.download}. Open ${platformName} and upload the MP4 manually.`;
}
async function renderLibrary() {
  const host = $("library");
  try {
    libraryUrls.forEach(URL.revokeObjectURL); libraryUrls.length = 0;
    const rows = (await allRecords()).sort((a, b) => b.updatedAt - a.updatedAt);
    host.replaceChildren();
    if (!rows.length) { host.innerHTML = '<p class="hint">No saved projects yet.</p>'; return; }
    for (const row of rows) {
      const item = document.createElement("article"); item.className = "library-item";
      if (row.thumbnail) { const image = document.createElement("img"); image.className = "thumb"; image.src = URL.createObjectURL(row.thumbnail); libraryUrls.push(image.src); image.alt = ""; item.append(image); }
      const heading = document.createElement("h3"); heading.textContent = row.title || "Untitled story"; item.append(heading);
      const date = document.createElement("p"); date.className = "badge"; date.textContent = `${new Date(row.updatedAt).toLocaleString()} · ${row.status}${row.error ? ` · ${row.error}` : ""}`; item.append(date);
      const view = document.createElement("button"); view.className = "secondary"; view.textContent = "Open"; view.dataset.open = row.id; item.append(view);
      if (row.status === "failed" && row.inputs) { const retry = document.createElement("button"); retry.className = "secondary"; retry.textContent = "Retry production"; retry.dataset.retry = row.id; item.append(retry); }
      if (row.video || row.webm) { const download = document.createElement("button"); download.className = "secondary"; download.textContent = `Download ${row.video ? "MP4" : "WebM"}`; download.dataset.download = row.id; item.append(download); }
      const del = document.createElement("button"); del.className = "danger"; del.textContent = "Delete"; del.dataset.delete = row.id; item.append(del);
      host.append(item);
    }
  } catch (error) { host.textContent = `Local library unavailable: ${error?.message || "storage error"}`; }
}
function renderAssetDownloads(record) {
  assetUrls.forEach(URL.revokeObjectURL); assetUrls.length = 0;
  const host = $("assetDownloads"); host.replaceChildren();
  if (record.script) {
    const scriptLink = document.createElement("a");
    scriptLink.href = URL.createObjectURL(new Blob([JSON.stringify(record.script, null, 2)], { type: "application/json" }));
    assetUrls.push(scriptLink.href); scriptLink.download = `${record.title || "story"}-script.json`; scriptLink.textContent = "Download story script (JSON)"; host.append(scriptLink);
  }
  for (let index = 0; index < (record.assets || []).length; index++) {
    const scene = record.assets[index]; const section = document.createElement("section"); section.className = "scene";
    const heading = document.createElement("h3"); heading.textContent = `Scene ${index + 1} files`; section.append(heading);
    if (scene.image) {
      const image = document.createElement("img"); image.className = "preview"; image.alt = `Scene ${index + 1} artwork`; image.src = URL.createObjectURL(scene.image); assetUrls.push(image.src); section.append(image);
      const link = document.createElement("a"); link.href = image.src; link.download = `${record.title || "story"}-scene-${index + 1}.jpg`; link.textContent = "Download image"; section.append(link);
    }
    if (scene.audio) {
      const audio = document.createElement("audio"); audio.controls = true; audio.src = URL.createObjectURL(scene.audio); assetUrls.push(audio.src); section.append(audio);
      const link = document.createElement("a"); link.href = audio.src; link.download = `${record.title || "story"}-scene-${index + 1}.mp3`; link.textContent = "Download narration"; section.append(link);
    }
    host.append(section);
  }
}
$("library").addEventListener("click", async (event) => {
  const target = event.target; const id = target.dataset.open || target.dataset.download || target.dataset.delete || target.dataset.retry;
  if (!id) return;
  try {
    const record = (await allRecords()).find((row) => row.id === id); if (!record) return;
    if (target.dataset.delete) { await removeRecord(id); await renderLibrary(); return; }
    if (target.dataset.retry) {
      retrySource = record; const input = record.inputs;
      $("idea").value = input.idea; $("audience").value = input.audience; $("duration").value = input.duration_seconds;
      $("language").value = input.language; $("voice").value = input.voice; $("sceneDuration").value = input.settings.sceneDuration;
      $("transition").value = input.settings.transition; $("captionPosition").value = input.settings.captionPosition;
      $("captionColor").value = input.settings.captionColor; $("captionSize").value = input.settings.captionSize;
      $("musicVolume").value = input.settings.musicVolume * 100;
      if (record.music) { const data = new DataTransfer(); data.items.add(new File([record.music], "background-music", { type: record.music.type })); $("music").files = data.files; }
      window.scrollTo({ top: 0, behavior: "smooth" }); $("form").requestSubmit(); return;
    }
    if (target.dataset.download) { const blob = record.video || record.webm; const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = `${record.title || "story"}.${record.video ? "mp4" : "webm"}`; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 30000); return; }
    if (record.script) showStory(record.script); activeRecord = record; setPlatformExportsEnabled(Boolean(record.video)); renderAssetDownloads(record);
    if (record.script || record.assets?.length) $("videoOut").classList.remove("hidden");
    if (record.video || record.webm) {
      const blob = record.video || record.webm; const url = URL.createObjectURL(blob);
      $("video").src = url; $("videoOut").classList.remove("hidden");
      saveDownload($("download"), record.video || record.webm, `${record.title || "story"}.${record.video ? "mp4" : "webm"}`);
      if (record.webm) saveDownload($("webmDownload"), record.webm, `${record.title || "story"}.webm`);
    }
    if (record.thumbnail) { const thumb = URL.createObjectURL(record.thumbnail); $("thumbnail").src = thumb; saveDownload($("thumbnailDownload"), record.thumbnail, `${record.title || "story"}-thumbnail.jpg`); }
    window.scrollTo({ top: 0, behavior: "smooth" });
  } catch (error) { status(`Library action failed: ${error.message}`, "error"); }
});

$("form").addEventListener("submit", async (event) => {
  event.preventDefault(); const button = $("go"); button.disabled = true;
  $("videoOut").classList.add("hidden"); $("progress").classList.remove("hidden"); $("progress").value = 0;
  const urls = []; const settings = retrySource?.settings || videoSettings(); const musicFile = retrySource?.music || $("music").files?.[0] || null;
  const inputs = retrySource?.inputs || { idea: $("idea").value, audience: $("audience").value, duration_seconds: Number($("duration").value), language: $("language").value, voice: $("voice").value, settings };
  retrySource = null;
  const record = { id: crypto.randomUUID(), createdAt: Date.now(), updatedAt: Date.now(), status: "generating", inputs, script: null, assets: [], thumbnail: null, webm: null, video: null, music: musicFile, settings, error: null };
  activeRecord = record; setPlatformExportsEnabled(false);
  try {
    await persistQuietly(record);
    status("Generating story…"); $("progress").value = 3;
    const response = await post("/api/story", { idea: $("idea").value, audience: $("audience").value, duration_seconds: Number($("duration").value), language: $("language").value });
    const { script } = await response.json();
    if (!script || !Array.isArray(script.scenes) || !script.scenes.length) throw new Error("The generated story has no scenes.");
    record.script = script; record.title = script.title || "Roblox story"; await persistQuietly(record); showStory(script);
    for (let i = 0; i < script.scenes.length; i++) {
      const scene = script.scenes[i];
      status(`Generating scene ${i + 1} of ${script.scenes.length}: artwork…`);
      const imageUrl = await imageFor(scene.visual || scene.voiceover || script.title); urls.push(imageUrl);
      status(`Generating scene ${i + 1} of ${script.scenes.length}: narration…`);
      const audioUrl = await speechFor(scene.voiceover || scene.on_screen_text || script.title); urls.push(audioUrl);
      const [imageResponse, audioResponse] = await Promise.all([fetch(imageUrl), fetch(audioUrl)]);
      const [image, audio] = await Promise.all([imageResponse.blob(), audioResponse.blob()]);
      const spokenDuration = await audioDuration(audioUrl);
      const requested = settings.sceneDuration || Number(scene.duration_seconds) || 0;
      const duration = Math.max(spokenDuration, requested || 0.1);
      record.assets.push({ image, audio, caption: scene.on_screen_text || scene.voiceover || "", duration });
      record.updatedAt = Date.now(); await persistQuietly(record);
      $("progress").value = 5 + 48 * (i + 1) / script.scenes.length;
    }
    const firstImageUrl = URL.createObjectURL(record.assets[0].image); const firstImage = await loadImage(firstImageUrl); URL.revokeObjectURL(firstImageUrl);
    record.thumbnail = await createThumbnail(firstImage, record.title, settings);
    renderAssetDownloads(record);
    const webm = await renderWebm(record.assets, settings, musicFile); record.webm = webm; record.status = "converting"; record.updatedAt = Date.now(); await persistQuietly(record);
    status("Preparing MP4 export…"); const mp4 = await convertToMp4(webm); record.video = mp4; record.status = "completed";
    record.updatedAt = Date.now(); await persistQuietly(record);
    if (latestVideoUrl) URL.revokeObjectURL(latestVideoUrl);
    latestVideoUrl = URL.createObjectURL(mp4); $("video").src = latestVideoUrl; setPlatformExportsEnabled(true);
    saveDownload($("download"), mp4, `${record.title}.mp4`); $("download").textContent = "Download MP4"; saveDownload($("webmDownload"), webm, `${record.title}.webm`);
    $("thumbnail").src = URL.createObjectURL(record.thumbnail); saveDownload($("thumbnailDownload"), record.thumbnail, `${record.title}-thumbnail.jpg`);
    $("videoOut").classList.remove("hidden"); $("progress").value = 100;
    status("MP4 ready. Preview and download your video.", "success");
  } catch (error) {
    record.status = "failed"; record.error = error?.message || (typeof error === "string" ? error : String(error || "Production failed")); record.updatedAt = Date.now();
    await persistQuietly(record);
    if (record.webm) {
      if (latestVideoUrl) URL.revokeObjectURL(latestVideoUrl);
      latestVideoUrl = URL.createObjectURL(record.webm); $("video").src = latestVideoUrl;
      saveDownload($("download"), record.webm, `${record.title || "story"}.webm`);
      $("download").textContent = "Download WebM fallback";
      $("videoOut").classList.remove("hidden");
      status(`${record.error} Your rendered WebM is available as a fallback.`, "error");
    } else status(record.error, "error");
  } finally {
    button.disabled = false; for (const url of urls) URL.revokeObjectURL(url); await renderLibrary();
  }
});
renderLibrary();

function socialStatus(message, kind = "") {
  $("socialStatus").textContent = message; $("socialStatus").className = `status ${kind}`;
}
function analyticsStatus(message, kind = "") {
  $("analyticsStatus").textContent = message; $("analyticsStatus").className = `status ${kind}`;
}
async function checkCloudCapabilities() {
  const banner = $("cloudSetup");
  const setCloudControls = (database, mediaStorage) => {
    cloudCapabilities = { checked: true, database, mediaStorage };
    $("connectYoutube").disabled = !database;
    $("connectMeta").disabled = !database;
    $("refreshSocial").disabled = !database;
    $("uploadCurrent").disabled = !database || !mediaStorage;
    $("publishForm").querySelectorAll("input,select,textarea,button").forEach((control) => { control.disabled = !database || !mediaStorage; });
    $("syncAnalytics").disabled = !database;
    $("getRecommendations").disabled = !database;
  };
  try {
    const response = await fetch("/health", { cache: "no-store" });
    if (!response.ok) throw new Error(`Health check failed (${response.status}).`);
    const health = await response.json();
    const configured = health.configured || {};
    const database = Boolean(configured.database);
    const mediaStorage = Boolean(configured.mediaStorage);
    setCloudControls(database, mediaStorage);
    if (!database) {
      banner.textContent = "Cloud accounts, publishing, and analytics are disabled because D1 is not configured. Story creation, browser rendering, MP4 export, and the local IndexedDB library are available independently.";
      banner.className = "status error";
    } else if (!mediaStorage) {
      banner.textContent = "D1 is available, but R2 media storage is not. Account management and history can load; cloud video upload and scheduled publishing are disabled. Local production and exports remain available.";
      banner.className = "status error";
    } else {
      banner.textContent = "Cloud storage and publishing services are available. You can still create and export videos locally.";
      banner.className = "status success";
    }
    if (database && $("token").value) await loadSocialData();
  } catch (error) {
    setCloudControls(false, false);
    banner.textContent = `Cloud setup status could not be checked (${error.message}). Cloud controls are disabled; local production and the IndexedDB library remain available.`;
    banner.className = "status error";
  }
}
async function socialRequest(path, options = {}) {
  const response = await fetch(path, { ...options, headers: { Authorization: `Bearer ${$("token").value}`, ...(options.body instanceof Blob ? { "Content-Type": options.body.type || "application/octet-stream" } : {}), ...(options.headers || {}) } });
  if (!response.ok) { let message = `Request failed (${response.status})`; try { message = (await response.json()).error || message; } catch { /* download response */ } throw new Error(message); }
  return response;
}
async function connectSocial(provider) {
  if (!$("token").value) { socialStatus("Enter the Worker API token first.", "error"); return; }
  const popup = window.open("about:blank", "studio-oauth", "popup,width=620,height=740");
  if (!popup) { socialStatus("Allow popups for this site, then connect again.", "error"); return; }
  socialStatus(`Starting ${provider} authorization…`);
  try {
    const response = await socialRequest("/api/social/connect", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ provider }) });
    const data = await response.json(); popup.location.href = data.authorization_url;
    socialStatus("Complete consent in the provider window. Refresh accounts after it closes.");
  } catch (error) { popup.close(); socialStatus(error.message, "error"); }
}
function triggerDownload(url, name) { const link = document.createElement("a"); link.href = url; link.download = name; link.click(); }
async function loadSocialData() {
  if (!$("token").value) return;
  if (!cloudCapabilities.database) { socialStatus("Cloud account and publishing storage are unavailable. Local video production is unaffected.", "error"); return; }
  try {
    const [accountsResponse, mediaResponse, jobsResponse] = await Promise.all([
      socialRequest("/api/social/accounts"), socialRequest("/api/social/media"), socialRequest("/api/social/jobs"),
    ]);
    const [accountsData, mediaData, jobsData] = await Promise.all([accountsResponse.json(), mediaResponse.json(), jobsResponse.json()]);
    const accountHost = $("accounts"); accountHost.replaceChildren();
    const select = $("publishAccount"); select.replaceChildren();
    for (const account of accountsData.accounts) {
      const option = document.createElement("option"); option.value = account.id; option.dataset.provider = account.provider; option.textContent = `${account.provider} · ${account.display_name}`; select.append(option);
      const row = document.createElement("div"); row.className = "status-row";
      const label = document.createElement("span"); label.textContent = `${account.provider} · ${account.display_name} `; row.append(label);
      const disconnect = document.createElement("button"); disconnect.className = "danger"; disconnect.textContent = "Disconnect";
      disconnect.addEventListener("click", async () => { try { await socialRequest(`/api/social/accounts/${encodeURIComponent(account.id)}`, { method: "DELETE" }); await loadSocialData(); socialStatus("Account disconnected.", "success"); } catch (error) { socialStatus(error.message, "error"); } }); row.append(disconnect); accountHost.append(row);
    }
    if (!accountsData.accounts.length) accountHost.textContent = "No connected accounts.";
    const mediaSelect = $("publishMedia"); mediaSelect.replaceChildren(); const mediaHost = $("cloudMedia"); mediaHost.replaceChildren();
    for (const media of mediaData.media) {
      const option = document.createElement("option"); option.value = media.id; option.textContent = `${media.title} · ${(media.size_bytes / 1048576).toFixed(1)} MB`; mediaSelect.append(option);
      const row = document.createElement("div"); row.className = "status-row";
      const label = document.createElement("span"); label.textContent = `${media.title} · ${(media.size_bytes / 1048576).toFixed(1)} MB `; row.append(label);
      const download = document.createElement("button"); download.className = "secondary"; download.textContent = "Download"; download.addEventListener("click", async () => { try { const res = await socialRequest(`/api/social/media/${media.id}/download`); triggerDownload(URL.createObjectURL(await res.blob()), `${media.title}.mp4`); } catch (error) { socialStatus(error.message, "error"); } }); row.append(download);
      const remove = document.createElement("button"); remove.className = "danger"; remove.textContent = "Delete"; remove.addEventListener("click", async () => { try { await socialRequest(`/api/social/media/${media.id}`, { method: "DELETE" }); await loadSocialData(); } catch (error) { socialStatus(error.message, "error"); } }); row.append(remove); mediaHost.append(row);
    }
    if (!mediaData.media.length) mediaHost.textContent = "No cloud videos saved yet.";
    const history = $("jobHistory"); history.replaceChildren();
    for (const job of jobsData.jobs) {
      const row = document.createElement("div"); row.className = "status-row";
      const progress = job.upload_progress === null ? "" : ` · ${job.upload_progress}% uploaded`;
      const label = document.createElement("p"); label.textContent = `${job.title} · ${job.provider} · ${job.account_name} · ${job.status}${progress}${job.error ? ` · ${job.error}` : ""}`; row.append(label);
      if (job.status === "failed") { const retry = document.createElement("button"); retry.className = "secondary"; retry.textContent = "Retry"; retry.addEventListener("click", async () => { try { await socialRequest(`/api/social/jobs/${job.id}/retry`, { method: "POST" }); await loadSocialData(); } catch (error) { socialStatus(error.message, "error"); } }); row.append(retry); }
      history.append(row);
    }
    socialStatus("Accounts, cloud media and publishing status loaded.", "success");
  } catch (error) { socialStatus(error.message, "error"); }
}
function uploadBlob(blob, title) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest(); xhr.open("POST", "/api/social/media");
    xhr.setRequestHeader("Authorization", `Bearer ${$("token").value}`); xhr.setRequestHeader("Content-Type", "video/mp4"); xhr.setRequestHeader("X-Media-Title", title.slice(0, 180));
    $("uploadProgress").classList.remove("hidden"); $("uploadProgress").value = 0;
    xhr.upload.onprogress = (event) => { if (event.lengthComputable) $("uploadProgress").value = Math.round(100 * event.loaded / event.total); };
    xhr.onerror = () => reject(new Error("Cloud media upload network error."));
    xhr.onload = () => {
      let data = {}; try { data = JSON.parse(xhr.responseText); } catch { /* safe fallback below */ }
      if (xhr.status < 200 || xhr.status >= 300 || !data.ok) reject(new Error(data.error || `Upload failed (${xhr.status}).`));
      else resolve(data.media);
    };
    xhr.send(blob);
  });
}
$("connectYoutube").addEventListener("click", () => connectSocial("youtube"));
$("connectMeta").addEventListener("click", () => connectSocial("instagram"));
$("refreshSocial").addEventListener("click", loadSocialData);
$("token").addEventListener("change", loadSocialData);
document.querySelectorAll("[data-export-platform]").forEach((button) => {
  button.addEventListener("click", () => exportForPlatform(button.dataset.exportPlatform));
});
$("uploadCurrent").addEventListener("click", async () => {
  if (!cloudCapabilities.database || !cloudCapabilities.mediaStorage) { socialStatus("Cloud upload requires configured D1 and R2 bindings. Download and publish the MP4 manually instead.", "error"); return; }
  if (!activeRecord?.video) { socialStatus("Generate or open a project with an MP4 first.", "error"); return; }
  try {
    const media = await uploadBlob(activeRecord.video, activeRecord.title || "Roblox story");
    activeRecord.remoteMediaId = media.id; activeRecord.updatedAt = Date.now(); await persistQuietly(activeRecord);
    socialStatus("MP4 saved to your Cloudflare media library.", "success"); await loadSocialData(); $("publishMedia").value = media.id;
  } catch (error) { socialStatus(error.message, "error"); }
});
$("publishForm").addEventListener("submit", async (event) => {
  event.preventDefault(); const account = $("publishAccount").selectedOptions[0];
  if (!account) { socialStatus("Connect an account first.", "error"); return; }
  const localTime = $("publishAt").value; const body = { provider: account.dataset.provider, account_id: account.value, media_id: $("publishMedia").value, title: $("publishTitle").value, description: $("publishDescription").value };
  if (localTime) body.scheduled_at = new Date(localTime).toISOString();
  try {
    const response = await socialRequest("/api/social/jobs", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const data = await response.json(); socialStatus(`Publishing job ${data.job.id} queued. The Worker scheduler checks every five minutes.`, "success"); await loadSocialData();
  } catch (error) { socialStatus(error.message, "error"); }
});
$("syncAnalytics").addEventListener("click", async () => {
  analyticsStatus("Requesting latest metrics from connected platforms…");
  try {
    await socialRequest("/api/social/analytics/sync", { method: "POST" });
    const response = await socialRequest("/api/social/analytics"); const data = await response.json(); const host = $("analytics"); host.replaceChildren();
    const rows = data.analytics || [];
    const comparable = rows.filter((row) => Number.isFinite(Number(row.views)) && Number(row.views) > 0);
    if (comparable.length) {
      const strongest = [...comparable].sort((a, b) => Number(b.views) - Number(a.views))[0];
      const rates = comparable.map((row) => ({ ...row, rate: ((Number(row.likes || 0) + Number(row.comments || 0) + Number(row.shares || 0) + Number(row.saves || 0)) / Number(row.views)) }));
      const bestRate = rates.sort((a, b) => b.rate - a.rate)[0];
      const comparison = document.createElement("p"); comparison.className = "hint";
      comparison.textContent = `Highest views: ${strongest.title} (${strongest.views}). Highest available engagement per view: ${bestRate.title} (${(bestRate.rate * 100).toFixed(1)}%).`;
      host.append(comparison);
    }
    for (const row of rows) {
      const item = document.createElement("p"); item.className = "status-row";
      item.textContent = `${row.provider} · ${row.title} · Views ${row.views ?? "unavailable"} · Likes ${row.likes ?? "unavailable"} · Comments ${row.comments ?? "unavailable"} · Shares ${row.shares ?? "unavailable"}`; host.append(item);
    }
    if (!rows.length) host.textContent = "No published platform metrics are available yet.";
    analyticsStatus("Analytics refreshed from provider APIs.", "success");
  } catch (error) { analyticsStatus(error.message, "error"); }
});
$("getRecommendations").addEventListener("click", async () => {
  analyticsStatus("Preparing recommendations from saved provider metrics…");
  try { const response = await socialRequest("/api/social/analytics/recommendations", { method: "POST" }); const data = await response.json(); $("recommendations").textContent = data.recommendations; analyticsStatus("Recommendation generated from saved metrics.", "success"); }
  catch (error) { analyticsStatus(error.message, "error"); }
});
void checkCloudCapabilities();
