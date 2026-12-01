(() => {
  const FFMPEG_URL = new URL("vendor/ffmpeg/index.js", import.meta.url).href;
  const CORE_JS = new URL("vendor/core/ffmpeg-core.js", import.meta.url).href;
  const CORE_WASM = new URL("vendor/core/ffmpeg-core.wasm", import.meta.url).href;
  function $(selector, parent) { return (parent || document).querySelector(selector); }
  const drop = $("#gifDrop");
  const input = $("#gifFile");
  const fileQueue = $("#gifFileQueue");
  const alertBox = $("#gifAlert");
  const workspace = $("#editorWorkspace");
  const editedLibrary = $("#editedLibrary");
  const editedLibraryGrid = $("#editedLibraryGrid");
  const editedLibraryEmpty = $("#editedLibraryEmpty");
  const overlayLayer = $("#editorOverlayLayer");
  const originalGif = $("#originalGif");
  let resultGif = $("#resultGif");
  const config = $("#toolConfig");
  const picker = $("#toolPicker");
  const progress = $("#editorProgress");
  const fill = $("#editorFill");
  const status = $("#editorStatus");
  const percent = $("#editorPercent");
  const errorBox = $("#editorError");
  const resultPanel = $("#resultPanel");
  const originalFrames = $("#originalFrames");
  const resultFrames = $("#resultFrames");
  const resultFrameList = $("#resultFrameList");
  const allFramesButton = $("#allFramesButton");
  const previewLightbox = $("#editPreviewLightbox");
  const previewLargeImage = $("#editPreviewLargeImage");
  const previewLargeOverlays = $("#editPreviewLargeOverlays");
  const saveConfig = $("#saveConfig");
  const addMoreEditButton = $("#additionalEdit");
  const editOriginalButton = $("#editOriginalAgain");
  const toolsHeading = $(".tools-heading");
  const addGifButton = document.createElement("button");
  addGifButton.type = "button";
  addGifButton.className = "btn cancel gif-add-button";
  addGifButton.textContent = "GIF 추가";
  addGifButton.hidden = true;
  toolsHeading.append(addGifButton);
  const toolNames = {
    resize: "Resize", crop: "Crop", downsize: "Downsizing", format: "Format Convert",
    rotate: "Rotate", optimize: "Optimize", reverse: "Reverse", speed: "Speed", cut: "Cut",
    sticker: "Stickers", text: "Text",
  };
  let ffmpeg = null;
  let loadPromise = null;
  let sourceFile = null;
  let sourceBytes = null;
  let sourceMeta = null;
  let originalFile = null;
  let originalBytes = null;
  let originalMeta = null;
  let frameSelectionBase = null;
  let activeFramePng = false;
  let activeFramePreviewUrl = "";
  let previewFrameTimer = 0;
  let resultBlob = null;
  let resultName = "";
  let resultType = "image/gif";
  let selectedTool = "";
  let job = 0;
  let editorFiles = [];
  let addingMoreFiles = false;
  let editorBusy = false;
  let overlays = [];
  let selectedOverlayId = "";
  let overlayDrag = null;
  let editorLibraryDb = null;
  const frameUrls = new Map();
  const libraryUrls = [];

  function setEditorBusy(value) {
    editorBusy = value;
    input.disabled = value;
    addGifButton.disabled = value;
    fileQueue.querySelectorAll("button").forEach((button) => { button.disabled = value; });
    picker.querySelectorAll("button[data-tool]").forEach((button) => { button.disabled = value; });
    originalFrames.querySelectorAll("button").forEach((button) => { button.disabled = value; });
    allFramesButton.disabled = value;
    config.querySelectorAll("button, input, select").forEach((control) => { control.disabled = value; });
  }

  async function renderFrameGrid(source, grid, countLabel, onSelect = null) {
    for (const url of frameUrls.get(grid) || []) URL.revokeObjectURL(url);
    frameUrls.set(grid, []);
    grid.replaceChildren();
    countLabel.textContent = "프레임을 만드는 중…";
    try {
      const engine = await getEngine();
      const token = crypto.randomUUID().replace(/-/g, "");
      const inputName = `grid-${token}.gif`;
      const pattern = `grid-${token}-%05d.jpg`;
      await engine.writeFile(inputName, new Uint8Array(await source.arrayBuffer()));
      const code = await engine.exec(["-y", "-hide_banner", "-loglevel", "error", "-i", inputName, "-vf", "scale=120:-1:flags=lanczos", "-vsync", "0", pattern]);
      await engine.deleteFile(inputName).catch(() => {});
      if (code !== 0) throw new Error("프레임을 추출하지 못했습니다.");
      const entries = (await engine.listDir("/")).map((entry) => entry.name).filter((name) => name.startsWith(`grid-${token}-`) && name.endsWith(".jpg")).sort();
      if (!entries.length) throw new Error("GIF 프레임이 없습니다.");
      for (let index = 0; index < entries.length; index += 1) {
        const name = entries[index];
        const bytes = await engine.readFile(name);
        const url = URL.createObjectURL(new Blob([bytes], { type: "image/jpeg" }));
        frameUrls.get(grid).push(url);
        const button = document.createElement("button");
        button.type = "button";
        button.setAttribute("aria-label", `${index + 1}번째 프레임 미리보기`);
        button.innerHTML = `<img alt="" /><small>${index + 1}</small>`;
        button.querySelector("img").src = url;
        button.addEventListener("click", async () => {
          grid.querySelectorAll("button").forEach((item) => item.classList.toggle("selected", item === button));
          if (onSelect) await onSelect(index);
        });
        grid.append(button);
        await engine.deleteFile(name).catch(() => {});
      }
      countLabel.textContent = `${entries.length.toLocaleString("ko-KR")}개 프레임 · 최대 5행 표시`;
      return entries.length;
    } catch (error) {
      grid.replaceChildren();
      countLabel.textContent = error.message || "프레임 미리보기를 불러오지 못했습니다.";
      return 0;
    }
  }

  function message(text, isError = true) {
    alertBox.hidden = !text;
    alertBox.textContent = text;
    alertBox.classList.toggle("is-error", isError);
  }

  function setOriginalCollapsed(collapsed) {
    const toggle = document.querySelector('[data-target="originalBody"]');
    $("#originalBody").hidden = collapsed;
    $("#originalMeta").hidden = collapsed;
    toggle.textContent = collapsed ? "+" : "−";
    toggle.setAttribute("aria-expanded", String(!collapsed));
    toggle.setAttribute("aria-label", collapsed ? "원본 GIF 제목만 표시" : "원본 GIF 미리보기 접기");
  }

  function openLibraryDb() {
    if (editorLibraryDb) return Promise.resolve(editorLibraryDb);
    return new Promise((resolve, reject) => {
      const request = indexedDB.open("gif-studio-edited-library", 1);
      request.onupgradeneeded = () => request.result.createObjectStore("gifs", { keyPath: "id" });
      request.onsuccess = () => { editorLibraryDb = request.result; resolve(editorLibraryDb); };
      request.onerror = () => reject(request.error);
    });
  }

  async function putEditedGif(blob, name) {
    const db = await openLibraryDb();
    const item = { id: crypto.randomUUID(), name, savedAt: new Date().toISOString(), blob };
    await new Promise((resolve, reject) => {
      const tx = db.transaction("gifs", "readwrite");
      tx.objectStore("gifs").put(item);
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
  }

  async function renderEditedLibrary() {
    for (const url of libraryUrls.splice(0)) URL.revokeObjectURL(url);
    editedLibraryGrid.replaceChildren();
    try {
      const db = await openLibraryDb();
      const records = await new Promise((resolve, reject) => {
        const tx = db.transaction("gifs", "readonly");
        const request = tx.objectStore("gifs").getAll();
        request.onsuccess = () => resolve(request.result || []);
        request.onerror = () => reject(request.error);
      });
      records.sort((a, b) => b.savedAt.localeCompare(a.savedAt));
      editedLibraryEmpty.hidden = records.length > 0;
      for (const item of records) {
        const card = document.createElement("article");
        card.className = "edited-gif-card";
        const image = document.createElement("img");
        image.src = URL.createObjectURL(item.blob);
        libraryUrls.push(image.src);
        image.alt = item.name;
        const details = document.createElement("div");
        details.className = "edited-gif-details";
        const title = document.createElement("strong");
        title.textContent = item.name;
        const date = document.createElement("small");
        date.textContent = new Date(item.savedAt).toLocaleString("ko-KR");
        const actions = document.createElement("div");
        actions.className = "edited-gif-actions";
        const edit = document.createElement("button");
        edit.type = "button"; edit.textContent = "편집";
        edit.addEventListener("click", async () => { editedLibrary.hidden = true; await loadGif(new File([item.blob], item.name, { type: "image/gif" })); });
        const download = document.createElement("button");
        download.type = "button"; download.textContent = "다운로드";
        download.addEventListener("click", () => saveBlob(item.name, item.blob).catch((error) => {
          if (error?.name !== "AbortError") message("저장 위치를 열지 못했습니다. 다시 시도해 주세요.");
        }));
        const remove = document.createElement("button");
        remove.type = "button"; remove.textContent = "삭제";
        remove.addEventListener("click", async () => {
          await new Promise((resolve, reject) => {
            const tx = db.transaction("gifs", "readwrite"); tx.objectStore("gifs").delete(item.id);
            tx.oncomplete = resolve; tx.onerror = () => reject(tx.error);
          });
          await renderEditedLibrary();
        });
        actions.append(edit, download, remove);
        details.append(title, date, actions);
        card.append(image, details);
        editedLibraryGrid.append(card);
      }
    } catch (error) {
      editedLibraryEmpty.hidden = false;
      editedLibraryEmpty.textContent = "편집 GIF 보관함을 열지 못했습니다. 브라우저 저장 공간을 확인해 주세요.";
    }
  }

  async function saveBlob(name, blob) {
    if (window.showSaveFilePicker) {
      const options = { suggestedName: name, startIn: "downloads", types: [{ description: "GIF 이미지", accept: { "image/gif": [".gif"] } }] };
      let handle;
      try { handle = await window.showSaveFilePicker(options); }
      catch (error) {
        if (error?.name === "AbortError") throw error;
        handle = await window.showSaveFilePicker({ suggestedName: name, types: options.types });
      }
      const writable = await handle.createWritable();
      await writable.write(blob);
      await writable.close();
      return;
    }
    const anchor = document.createElement("a");
    const url = URL.createObjectURL(blob);
    anchor.href = url; anchor.download = name; anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function renderOverlays() {
    if (!overlayLayer) return;
    overlayLayer.replaceChildren();
    for (const item of overlays) {
      const node = document.createElement("div");
      node.className = `editor-${item.kind}${item.id === selectedOverlayId ? " selected" : ""}`;
      node.dataset.overlayId = item.id;
      node.style.left = `${item.x * 100}%`;
      node.style.top = `${item.y * 100}%`;
      if (item.kind === "sticker") {
        node.textContent = item.value;
        node.style.fontSize = `${Math.max(20, item.size * sourceMeta.width)}px`;
      } else {
        node.textContent = item.value;
        node.style.fontSize = `${Math.max(14, item.size * sourceMeta.width)}px`;
        node.style.fontWeight = String(item.weight);
        node.style.color = item.color;
        node.style.opacity = String(item.opacity);
      }
      overlayLayer.append(node);
    }
    updateEditPreview();
  }

  function addOverlay(kind, value, style = {}) {
    const item = { id: crypto.randomUUID(), kind, value, x: 0.5, y: 0.5, size: 0.12, ...style };
    overlays.push(item);
    selectedOverlayId = item.id;
    renderOverlays();
    updateOverlayControls();
    return item;
  }

  function renderPreviewOverlayLayer(layer, image) {
    if (!layer || !image) return;
    layer.replaceChildren();
    const imageWidth = Math.max(1, image.clientWidth || image.parentElement?.clientWidth || 1);
    for (const item of overlays) {
      const node = document.createElement("span");
      node.className = `preview-overlay preview-overlay-${item.kind}`;
      node.textContent = item.value;
      node.style.left = `${item.x * 100}%`;
      node.style.top = `${item.y * 100}%`;
      node.style.fontSize = `${Math.max(9, item.size * imageWidth)}px`;
      if (item.kind === "text") {
        node.style.fontWeight = String(item.weight);
        node.style.color = item.color;
        node.style.opacity = String(item.opacity);
      }
      layer.append(node);
    }
  }

  function openExpandedPreview() {
    const sourceImage = $(".edit-live-stage img", config);
    if (!sourceImage || !previewLightbox.hidden) return;
    previewLargeImage.src = sourceImage.src;
    previewLargeImage.style.cssText = sourceImage.style.cssText;
    previewLargeImage.style.maxWidth = "100%";
    previewLargeImage.style.maxHeight = "100%";
    previewLargeImage.style.objectFit = sourceImage.style.objectFit || "contain";
    previewLargeImage.style.objectPosition = sourceImage.style.objectPosition || "center";
    previewLargeImage.style.transform = sourceImage.style.transform || "none";
    renderPreviewOverlayLayer(previewLargeOverlays, previewLargeImage);
    previewLightbox.hidden = false;
    $("#editPreviewClose").focus();
  }

  function closeExpandedPreview() {
    previewLightbox.hidden = true;
  }

  function stopPreviewAnimation() {
    if (previewFrameTimer) clearInterval(previewFrameTimer);
    previewFrameTimer = 0;
  }

  function updateOverlayControls() {
    const selected = overlays.find((item) => item.id === selectedOverlayId);
    const stickerDelete = $("#stickerDelete", config);
    const textDelete = $("#textDelete", config);
    const textUpdate = $("#textUpdate", config);
    if (stickerDelete) stickerDelete.disabled = !selected || selected.kind !== "sticker";
    if (textDelete) textDelete.disabled = !selected || selected.kind !== "text";
    if (textUpdate) textUpdate.disabled = !selected || selected.kind !== "text";
    if (selected?.kind === "text") {
      const field = $("#editorTextValue", config);
      const color = $("#editorTextColor", config);
      const size = $("#editorTextSize", config);
      const weight = $("#editorTextWeight", config);
      const opacity = $("#editorTextOpacity", config);
      if (field) field.value = selected.value;
      if (color) color.value = selected.color;
      if (size) size.value = String(Math.round(selected.size * 100));
      if (weight) weight.value = String(selected.weight);
      if (opacity) opacity.value = String(Math.round(selected.opacity * 100));
    }
  }

  async function makeOverlayPng() {
    if (!overlays.length) return null;
    const canvas = document.createElement("canvas");
    canvas.width = sourceMeta.width;
    canvas.height = sourceMeta.height;
    const context = canvas.getContext("2d");
    context.textAlign = "center";
    context.textBaseline = "middle";
    for (const item of overlays) {
      const x = item.x * canvas.width;
      const y = item.y * canvas.height;
      const size = Math.max(item.kind === "sticker" ? 20 : 14, item.size * canvas.width);
      context.font = item.kind === "sticker"
        ? `${size}px "Segoe UI Emoji", "Apple Color Emoji", sans-serif`
        : `${item.weight} ${size}px "Malgun Gothic", "Segoe UI", sans-serif`;
      if (item.kind === "text") {
        context.save();
        context.globalAlpha = item.opacity;
        context.lineWidth = Math.max(2, size / 10);
        context.lineJoin = "round";
        context.strokeStyle = "rgba(20,16,12,.9)";
        context.fillStyle = item.color;
        context.strokeText(item.value, x, y, canvas.width * .9);
        context.fillText(item.value, x, y, canvas.width * .9);
        context.restore();
      } else context.fillText(item.value, x, y);
    }
    const blob = await new Promise((resolve, reject) => canvas.toBlob((value) => value ? resolve(value) : reject(new Error("스티커·텍스트 이미지를 만들지 못했습니다.")), "image/png"));
    return new Uint8Array(await blob.arrayBuffer());
  }

  function renderFileQueue() {
    fileQueue.replaceChildren();
    fileQueue.hidden = editorFiles.length < 2;
    editorFiles.forEach((file, index) => {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = `${index + 1}. ${file.name}`;
      button.addEventListener("click", () => loadGif(file));
      fileQueue.append(button);
    });
  }

  function humanBytes(value) {
    if (value < 1024) return `${value} B`;
    if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
    return `${(value / (1024 * 1024)).toFixed(2)} MB`;
  }

  function readGifMeta(bytes) {
    if (bytes.length < 13 || String.fromCharCode(...bytes.slice(0, 3)) !== "GIF") return null;
    const width = bytes[6] | (bytes[7] << 8);
    const height = bytes[8] | (bytes[9] << 8);
    if (!width || !height) return null;
    let offset = 13;
    const packed = bytes[10];
    if (packed & 0x80) offset += 3 * (1 << ((packed & 7) + 1));
    let frames = 0;
    let delay = 0;
    let loop = true;
    while (offset < bytes.length) {
      const marker = bytes[offset++];
      if (marker === 0x3b) break;
      if (marker === 0x21) {
        const label = bytes[offset++];
        if (label === 0xf9 && bytes[offset] === 4) {
          delay += (bytes[offset + 2] | (bytes[offset + 3] << 8)) / 100;
          offset += 6;
          continue;
        }
        if (label === 0xff && bytes[offset] === 11) {
          const app = String.fromCharCode(...bytes.slice(offset + 1, offset + 12));
          if (app.includes("NETSCAPE")) loop = true;
        }
        offset = skipBlocks(bytes, offset);
        continue;
      }
      if (marker === 0x2c) {
        if (offset + 9 > bytes.length) break;
        const imagePacked = bytes[offset + 8];
        offset += 9;
        if (imagePacked & 0x80) offset += 3 * (1 << ((imagePacked & 7) + 1));
        offset += 1;
        offset = skipBlocks(bytes, offset);
        frames += 1;
        continue;
      }
      break;
    }
    if (!frames) return null;
    return { width, height, frames, duration: delay || frames * 0.1, loop };
  }

  function skipBlocks(bytes, offset) {
    while (offset < bytes.length) {
      const size = bytes[offset++];
      if (size === 0) break;
      offset += size;
    }
    return offset;
  }

  function metaMarkup(meta, size) {
    const values = [
      ["해상도", `${meta.width} × ${meta.height}`],
      ["프레임", `${meta.frames.toLocaleString("ko-KR")}장`],
      ["재생 시간", meta.duration ? `${meta.duration.toFixed(2)}초` : "-"],
      ["파일 크기", humanBytes(size)],
      ["형식", meta.formatLabel || "GIF 애니메이션"],
    ];
    return values.map(([name, value]) => `<div><dt>${name}</dt><dd>${value}</dd></div>`).join("");
  }

  async function engine() {
    if (ffmpeg) return ffmpeg;
    if (!loadPromise) {
      loadPromise = (async () => {
        const { FFmpeg } = await import(FFMPEG_URL);
        const instance = new FFmpeg();
        await instance.load({ coreURL: CORE_JS, wasmURL: CORE_WASM });
        ffmpeg = instance;
        return instance;
      })().catch((error) => {
        loadPromise = null;
        ffmpeg = null;
        throw error;
      });
    }
    return loadPromise;
  }

  async function loadGif(file) {
    message("");
    const bytes = new Uint8Array(await file.arrayBuffer());
    const meta = readGifMeta(bytes);
    if (!meta) {
      message("선택한 파일은 편집할 수 없습니다. GIF 형식 파일을 선택해 주세요.");
      return;
    }
    sourceFile = file;
    sourceBytes = bytes;
    sourceMeta = meta;
    originalFile = file;
    originalBytes = new Uint8Array(bytes);
    originalMeta = meta;
    frameSelectionBase = { file, bytes: new Uint8Array(bytes), meta: { ...meta } };
    activeFramePng = false;
    if (activeFramePreviewUrl) URL.revokeObjectURL(activeFramePreviewUrl);
    activeFramePreviewUrl = "";
    allFramesButton.hidden = true;
    overlays = [];
    selectedOverlayId = "";
    renderOverlays();
    setOriginalCollapsed(false);
    resultBlob = null;
    addMoreEditButton.hidden = true;
    editOriginalButton.hidden = true;
    resultPanel.hidden = true;
    resultFrameList.hidden = true;
    errorBox.hidden = true;
    progress.hidden = true;
    status.textContent = "GIF 파일을 준비했습니다";
    saveConfig.hidden = true;
    workspace.hidden = false;
    drop.hidden = true;
    addGifButton.hidden = false;
    $("#gifDropStatus").textContent = file.name;
    originalGif.src = URL.createObjectURL(file);
    $("#originalMeta").textContent = `${file.name} · ${humanBytes(file.size)}`;
    $("#originalInfo").innerHTML = metaMarkup(meta, file.size);
    $("#saveFilename").value = `${file.name.replace(/\.gif$/i, "")}_ed.gif`;
    $("#saveFolderHint").textContent = "저장 위치는 저장 버튼을 누른 뒤 파일 저장 창에서 선택합니다.";
    picker.hidden = false;
    picker.querySelectorAll("button").forEach((button) => button.classList.remove("selected"));
    config.hidden = true;
    message("");
    setEditorBusy(true);
    try {
      await renderFrameGrid(file, originalFrames, $("#originalFramesCount"), selectOriginalFrame);
    } finally {
      setEditorBusy(false);
    }
  }

  async function selectOriginalFrame(index) {
    if (!frameSelectionBase || editorBusy) return;
    const { file, bytes, meta } = frameSelectionBase;
    const token = crypto.randomUUID().replace(/-/g, "");
    const inputName = `frame-source-${token}.gif`;
    const outputName = `selected-frame-${token}.png`;
    setEditorBusy(true);
    status.textContent = `원본 ${index + 1}번째 프레임을 불러오는 중`;
    try {
      const engine = await getEngine();
      await engine.writeFile(inputName, new Uint8Array(bytes));
      const code = await engine.exec(["-y", "-hide_banner", "-loglevel", "error", "-i", inputName, "-vf", `select=eq(n\\,${index})`, "-vsync", "0", "-frames:v", "1", outputName]);
      await engine.deleteFile(inputName).catch(() => {});
      if (code !== 0) throw new Error("선택한 프레임을 불러오지 못했습니다.");
      const frameBytes = await engine.readFile(outputName);
      await engine.deleteFile(outputName).catch(() => {});
      sourceFile = file;
      sourceBytes = new Uint8Array(frameBytes);
      sourceMeta = { ...meta, frames: 1, duration: Math.max(0.01, meta.duration / Math.max(1, meta.frames)) };
      activeFramePng = true;
      if (activeFramePreviewUrl) URL.revokeObjectURL(activeFramePreviewUrl);
      activeFramePreviewUrl = URL.createObjectURL(new Blob([frameBytes], { type: "image/png" }));
      originalGif.src = activeFramePreviewUrl;
      $("#originalMeta").textContent = `${file.name} · ${index + 1}번째 프레임 선택`;
      $("#originalInfo").innerHTML = metaMarkup(sourceMeta, frameBytes.length);
      allFramesButton.hidden = false;
      status.textContent = `원본 ${index + 1}번째 프레임을 선택했습니다. Editor Tools가 이 프레임에 적용됩니다.`;
      if (selectedTool) selectTool(selectedTool);
      else { updateEditPreview(); updateOverlayControls(); }
    } catch (error) {
      message(error.message || "선택한 프레임을 불러오지 못했습니다.");
    } finally {
      setEditorBusy(false);
    }
  }

  function selectAllFrames() {
    if (!frameSelectionBase) return;
    sourceFile = frameSelectionBase.file;
    sourceBytes = new Uint8Array(frameSelectionBase.bytes);
    sourceMeta = { ...frameSelectionBase.meta };
    activeFramePng = false;
    if (activeFramePreviewUrl) URL.revokeObjectURL(activeFramePreviewUrl);
    activeFramePreviewUrl = "";
    originalGif.src = URL.createObjectURL(frameSelectionBase.file);
    $("#originalMeta").textContent = `${frameSelectionBase.file.name} · ${humanBytes(frameSelectionBase.file.size)}`;
    $("#originalInfo").innerHTML = metaMarkup(sourceMeta, frameSelectionBase.file.size);
    originalFrames.querySelectorAll("button").forEach((button) => button.classList.remove("selected"));
    allFramesButton.hidden = true;
    status.textContent = "전체 GIF를 선택했습니다. Editor Tools가 모든 프레임에 적용됩니다.";
    if (selectedTool) selectTool(selectedTool);
    else { updateEditPreview(); updateOverlayControls(); }
  }

  function selectTool(name) {
    stopPreviewAnimation();
    selectedTool = name;
    picker.querySelectorAll("button").forEach((button) => button.classList.toggle("selected", button.dataset.tool === name));
    config.hidden = false;
    config.innerHTML = toolPanel(name);
    bindToolPanel(name);
    const livePreview = document.createElement("div");
    livePreview.className = "edit-live-preview";
    livePreview.innerHTML = `<strong>편집 미리보기 · 클릭해 확대</strong><div class="edit-live-stage" role="button" tabindex="0" aria-label="편집 미리보기 확대"><img alt="현재 설정 미리보기" /><div class="edit-live-overlays" aria-hidden="true"></div></div><small>선택한 원본 프레임과 현재 도구 설정, 텍스트·스티커를 미리 봅니다. Go! 뒤 결과를 확인할 수 있습니다.</small>`;
    livePreview.querySelector("img").src = activeFramePreviewUrl || originalGif.src;
    const previewStage = livePreview.querySelector(".edit-live-stage");
    previewStage.addEventListener("click", openExpandedPreview);
    previewStage.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") { event.preventDefault(); openExpandedPreview(); }
    });
    config.prepend(livePreview);
    updateEditPreview(name);
    updateOverlayControls();
  }

  function updateEditPreview(name = selectedTool) {
    const stage = $(".edit-live-stage", config);
    const image = $(".edit-live-stage img", config);
    if (!stage || !image || !sourceMeta) return;
    stopPreviewAnimation();
    image.src = activeFramePreviewUrl || originalGif.src;
    stage.style.aspectRatio = `${sourceMeta.width} / ${sourceMeta.height}`;
    image.style.width = "100%";
    image.style.height = "100%";
    image.style.objectFit = "contain";
    image.style.objectPosition = "center";
    image.style.transform = "none";
    if (name === "resize") {
      stage.style.aspectRatio = `${$("#resizeX", config).value} / ${$("#resizeY", config).value}`;
      image.style.objectFit = "fill";
    } else if (name === "crop") {
      const width = Number($("#cropWidth", config)?.value) || sourceMeta.width;
      const height = Number($("#cropHeight", config)?.value) || sourceMeta.height;
      const x = Number($("#cropX", config)?.value) || 0;
      const y = Number($("#cropY", config)?.value) || 0;
      stage.style.aspectRatio = `${width} / ${height}`;
      image.style.objectFit = "cover";
      image.style.objectPosition = `${sourceMeta.width > width ? x / (sourceMeta.width - width) * 100 : 50}% ${sourceMeta.height > height ? y / (sourceMeta.height - height) * 100 : 50}%`;
    } else if (name === "rotate") {
      const rotation = Number(config.querySelector("[data-rotation].selected")?.dataset.rotation || 0);
      const flip = config.querySelector("[data-flip].selected")?.dataset.flip;
      image.style.transform = `rotate(${rotation}deg) scale(${flip === "h" ? -1 : 1}, ${flip === "v" ? -1 : 1})`;
      if (rotation === 90 || rotation === 270) stage.style.aspectRatio = `${sourceMeta.height} / ${sourceMeta.width}`;
    } else if (name === "downsize" && $("#downScale", config)?.checked) {
      image.style.width = "75%";
      image.style.height = "75%";
      image.style.margin = "auto";
    }
    if (!activeFramePng && (name === "reverse" || name === "speed")) {
      const frames = frameUrls.get(originalFrames) || [];
      if (frames.length > 1) {
        const reverse = name === "reverse";
        const speed = name === "speed" ? Number($("#speedRange", config)?.value || 1) : 1;
        let index = reverse ? frames.length - 1 : 0;
        image.src = frames[index];
        previewFrameTimer = setInterval(() => {
          index = (index + (reverse ? -1 : 1) + frames.length) % frames.length;
          image.src = frames[index];
          renderPreviewOverlayLayer($(".edit-live-overlays", config), image);
          if (!previewLightbox.hidden) {
            previewLargeImage.src = image.src;
            renderPreviewOverlayLayer(previewLargeOverlays, previewLargeImage);
          }
        }, Math.max(45, sourceMeta.duration / frames.length * 1000 / speed));
      }
    }
    renderPreviewOverlayLayer($(".edit-live-overlays", config), image);
    if (!previewLightbox.hidden) {
      previewLargeImage.src = image.src;
      previewLargeImage.style.cssText = image.style.cssText;
      previewLargeImage.style.maxWidth = "100%";
      previewLargeImage.style.maxHeight = "100%";
      previewLargeImage.style.objectFit = image.style.objectFit || "contain";
      previewLargeImage.style.objectPosition = image.style.objectPosition || "center";
      previewLargeImage.style.transform = image.style.transform || "none";
      renderPreviewOverlayLayer(previewLargeOverlays, previewLargeImage);
    }
  }

  function toolPanel(name) {
    const { width, height, frames, duration } = sourceMeta;
    const rangeX = Math.max(1, Math.floor(width * 0.05));
    const rangeY = Math.max(1, Math.floor(height * 0.05));
    const widthMax = Math.max(width, Math.round(width * 3));
    const heightMax = Math.max(height, Math.round(height * 3));
    const common = `<div class="tool-panel-title"><span>${toolNames[name]}</span><small>Original GIF · ${width} × ${height}</small></div>`;
    const footer = `<div class="tool-footer"><button class="btn cancel" data-back>〈 Back</button><button class="btn primary" data-go>Go! 〉</button></div>`;
    let controls = "";
    if (name === "resize") controls = `
      <div class="linked-controls"><label>X축 너비 <output id="resizeXValue">${width}px</output><input id="resizeX" type="range" min="${rangeX}" max="${widthMax}" value="${width}" /></label>
      <button id="ratioLock" type="button" aria-pressed="true" aria-label="가로세로 비율 잠금">🔒</button>
      <label>Y축 높이 <output id="resizeYValue">${height}px</output><input id="resizeY" type="range" min="${rangeY}" max="${heightMax}" value="${height}" /></label></div>`;
    if (name === "crop") controls = `
      <label>자르기 비율<select id="cropRatio"><option value="free">자유 비율</option><option value="1:1">정사각형 1:1</option><option value="4:3">가로 4:3</option><option value="16:9">와이드 16:9</option><option value="9:16">세로 9:16</option></select></label>
      <div class="field-grid"><label>가로<input id="cropWidth" type="number" min="1" max="${width}" value="${width}" /></label><label>세로<input id="cropHeight" type="number" min="1" max="${height}" value="${height}" /></label><label>X 위치<input id="cropX" type="number" min="0" max="${width}" value="0" /></label><label>Y 위치<input id="cropY" type="number" min="0" max="${height}" value="0" /></label></div>
      <label>빈 공간 처리<select id="cropFill"><option value="pad">단색 배경으로 채우기</option><option value="cover">이미지를 확대해 채우기</option></select></label>
      <label>배경색 <input id="cropColor" type="color" value="#241f1b" /></label>`;
    if (name === "downsize") controls = `
      <p class="field-intro">적용할 용량 절감 방법을 선택하세요.</p>
      <label class="check-row"><input type="checkbox" id="downScale" checked /> 이미지 크기 축소 <span>${Math.max(16, Math.round(width * 0.75))} × ${Math.max(16, Math.round(height * 0.75))}</span></label>
      <label class="check-row"><input type="checkbox" id="downFrames" /> 프레임 줄이기 <span>${Math.max(1, Math.floor(frames * 0.7))}장</span></label>
      <label class="check-row"><input type="checkbox" id="downColors" /> 색상 수 줄이기 <span>128색</span></label>`;
    if (name === "format") controls = `<label>저장 형식<select id="convertFormat"><option value="mp4">MP4 동영상</option><option value="jpg">JPG 이미지 (첫 프레임)</option></select></label><p class="tool-help">MP4는 애니메이션 전체를 영상으로 저장하고, JPG는 첫 프레임을 이미지로 저장합니다.</p>`;
    if (name === "rotate") controls = `<div class="choice-row edit-choice"><button data-rotation="90">↻ 90°</button><button data-rotation="180">⟳ 180°</button><button data-rotation="270">↺ 270°</button></div><div class="choice-row edit-choice"><button data-flip="h">↔ 좌우 뒤집기</button><button data-flip="v">↕ 상하 뒤집기</button></div>`;
    if (name === "optimize") controls = `<p class="tool-help">프레임 차이와 투명 영역을 정리해 GIF의 불필요한 데이터를 줄입니다. 프레임 크기와 재생 속도는 유지됩니다.</p>`;
    if (name === "reverse") controls = `<p class="tool-help">모든 프레임의 순서를 뒤집어 애니메이션을 역재생합니다. 현재 ${frames}프레임입니다.</p>`;
    if (name === "speed") controls = `<label>재생 속도 <output id="speedValue">1.0×</output><input id="speedRange" type="range" min="0.25" max="4" step="0.25" value="1" /></label><p class="tool-help">현재 ${duration.toFixed(2)}초 → <span id="speedDuration">${duration.toFixed(2)}초</span></p>`;
    if (name === "cut") controls = `<div class="field-grid"><label>시작 (초)<input id="cutStart" type="number" min="0" max="${duration}" step="0.01" value="0" /></label><label>끝 (초)<input id="cutEnd" type="number" min="0" max="${duration || 9999}" step="0.01" value="${duration.toFixed(2)}" /></label></div><p class="tool-help">선택한 시간 구간만 GIF로 저장합니다.</p>`;
    if (name === "sticker") controls = `<p class="tool-help">스티커를 선택한 뒤 왼쪽 GIF 화면에서 드래그해 원하는 위치에 놓으세요.</p><div class="editor-sticker-palette">${["✨", "❤️", "😂", "😍", "👍", "🎉", "🌟", "🐱", "🐶", "🔥", "💖", "🥰"].map((emoji) => `<button type="button" data-sticker="${emoji}" aria-label="${emoji} 스티커 추가">${emoji}</button>`).join("")}</div><button type="button" class="btn cancel" id="stickerDelete" disabled>선택 스티커 삭제</button>`;
    if (name === "text") controls = `<label>코멘트<input id="editorTextValue" type="text" maxlength="80" placeholder="GIF에 넣을 문구" /></label><div class="field-grid"><label>색상<input id="editorTextColor" type="color" value="#fffdf8" /></label><label>크기 (%)<input id="editorTextSize" type="range" min="5" max="35" value="12" /></label><label>굵기<select id="editorTextWeight"><option value="400">보통</option><option value="600">중간</option><option value="800" selected>굵게</option><option value="900">아주 굵게</option></select></label><label>투명도<input id="editorTextOpacity" type="range" min="10" max="100" value="100" /></label></div><div class="edit-choice"><button type="button" class="btn primary" id="textAdd">텍스트 추가</button><button type="button" class="btn cancel" id="textUpdate" disabled>선택 텍스트 수정</button><button type="button" class="btn cancel" id="textDelete" disabled>선택 텍스트 삭제</button></div><p class="tool-help">텍스트를 추가한 뒤 왼쪽 GIF 화면에서 드래그해 위치를 조정하세요.</p>`;
    return common + `<div class="tool-controls">${controls}</div>` + footer;
  }

  function bindToolPanel(name) {
    config.querySelector("[data-back]").addEventListener("click", () => {
      config.hidden = true;
      picker.querySelectorAll("button").forEach((button) => button.classList.remove("selected"));
    });
    config.querySelector("[data-go]").addEventListener("click", () => runEdit(name));
    if (name === "resize") {
      let locked = true;
      const x = $("#resizeX", config);
      const y = $("#resizeY", config);
      config.querySelector("#ratioLock").addEventListener("click", (event) => {
        locked = !locked;
        event.currentTarget.textContent = locked ? "🔒" : "🔓";
        event.currentTarget.setAttribute("aria-pressed", String(locked));
      });
      x.addEventListener("input", () => {
        if (locked) y.value = String(Math.max(1, Math.round(Number(x.value) * sourceMeta.height / sourceMeta.width)));
        $("#resizeXValue", config).value = `${x.value}px`;
        $("#resizeYValue", config).value = `${y.value}px`;
      });
      y.addEventListener("input", () => {
        if (locked) x.value = String(Math.max(1, Math.round(Number(y.value) * sourceMeta.width / sourceMeta.height)));
        $("#resizeXValue", config).value = `${x.value}px`;
        $("#resizeYValue", config).value = `${y.value}px`;
      });
    }
    if (name === "speed") $("#speedRange", config).addEventListener("input", (event) => {
      const speed = Number(event.currentTarget.value);
      $("#speedValue", config).value = `${speed.toFixed(2).replace(/0+$/, "").replace(/\.$/, "")}×`;
      $("#speedDuration", config).textContent = `${(sourceMeta.duration / speed).toFixed(2)}초`;
    });
    if (name === "crop") $("#cropRatio", config).addEventListener("change", (event) => {
      const [rw, rh] = event.currentTarget.value.split(":").map(Number);
      if (!rw || !rh) return;
      let w = sourceMeta.width;
      let h = Math.round(w * rh / rw);
      if (h > sourceMeta.height) { h = sourceMeta.height; w = Math.round(h * rw / rh); }
      $("#cropWidth", config).value = String(w);
      $("#cropHeight", config).value = String(h);
      $("#cropX", config).value = String(Math.floor((sourceMeta.width - w) / 2));
      $("#cropY", config).value = String(Math.floor((sourceMeta.height - h) / 2));
    });
    if (name === "sticker") {
      config.querySelectorAll("[data-sticker]").forEach((button) => button.addEventListener("click", () => {
        addOverlay("sticker", button.dataset.sticker);
        updateOverlayControls();
      }));
      $("#stickerDelete", config).addEventListener("click", () => {
        overlays = overlays.filter((item) => item.id !== selectedOverlayId);
        selectedOverlayId = "";
        renderOverlays(); updateOverlayControls();
      });
    }
    if (name === "text") {
      $("#textAdd", config).addEventListener("click", () => {
        const value = $("#editorTextValue", config).value.trim();
        if (!value) { message("먼저 GIF에 넣을 코멘트를 입력해 주세요."); return; }
        addOverlay("text", value, {
          color: $("#editorTextColor", config).value,
          size: Number($("#editorTextSize", config).value) / 100,
          weight: Number($("#editorTextWeight", config).value),
          opacity: Number($("#editorTextOpacity", config).value) / 100,
        });
        updateOverlayControls(); message("텍스트를 추가했습니다. 왼쪽 GIF 화면에서 위치를 옮길 수 있습니다.", false);
      });
      $("#textUpdate", config).addEventListener("click", () => {
        const selected = overlays.find((item) => item.id === selectedOverlayId && item.kind === "text");
        if (!selected) return;
        const value = $("#editorTextValue", config).value.trim();
        if (!value) { message("텍스트를 입력해 주세요."); return; }
        Object.assign(selected, { value, color: $("#editorTextColor", config).value, size: Number($("#editorTextSize", config).value) / 100, weight: Number($("#editorTextWeight", config).value), opacity: Number($("#editorTextOpacity", config).value) / 100 });
        renderOverlays(); updateOverlayControls(); message("선택한 텍스트를 수정했습니다.", false);
      });
      $("#textDelete", config).addEventListener("click", () => {
        overlays = overlays.filter((item) => item.id !== selectedOverlayId);
        selectedOverlayId = "";
        renderOverlays(); updateOverlayControls();
      });
    }
  }

  function collectOptions(name) {
    const options = { name, width: sourceMeta.width, height: sourceMeta.height };
    if (name === "resize") {
      options.width = Number($("#resizeX", config).value);
      options.height = Number($("#resizeY", config).value);
    } else if (name === "crop") {
      options.cropWidth = Math.min(sourceMeta.width, Number($("#cropWidth", config).value));
      options.cropHeight = Math.min(sourceMeta.height, Number($("#cropHeight", config).value));
      options.x = Math.max(0, Math.min(sourceMeta.width - options.cropWidth, Number($("#cropX", config).value)));
      options.y = Math.max(0, Math.min(sourceMeta.height - options.cropHeight, Number($("#cropY", config).value)));
      options.fill = $("#cropFill", config).value;
      options.color = $("#cropColor", config).value;
    } else if (name === "downsize") {
      options.scale = $("#downScale", config).checked;
      options.frames = $("#downFrames", config).checked;
      options.colors = $("#downColors", config).checked;
    } else if (name === "format") options.format = $("#convertFormat", config).value;
    else if (name === "rotate") {
      const rotation = config.querySelector("[data-rotation].selected");
      const flip = config.querySelector("[data-flip].selected");
      options.rotation = rotation ? Number(rotation.dataset.rotation) : 0;
      options.flip = flip ? flip.dataset.flip : "";
    } else if (name === "speed") options.speed = Number($("#speedRange", config).value);
    else if (name === "cut") {
      options.start = Math.max(0, Number($("#cutStart", config).value));
      options.end = Math.min(sourceMeta.duration || Infinity, Number($("#cutEnd", config).value));
    }
    return options;
  }

  async function runEdit(name) {
    const options = collectOptions(name);
    if (name === "cut" && (!Number.isFinite(options.end) || options.end <= options.start)) {
      message("끝 시간을 시작 시간보다 뒤로 입력해 주세요.");
      return;
    }
    const thisJob = ++job;
    const button = config.querySelector("[data-go]");
    button.disabled = true;
    setEditorBusy(true);
    errorBox.hidden = true;
    progress.hidden = false;
    $("#editorPercent").textContent = "0%";
    fill.style.width = "0%";
    status.textContent = `${toolNames[name]} 준비 중`;
    let storedToLibrary = false;
    try {
      const engine = await getEngine();
      const ext = name === "format" ? options.format : "gif";
      const out = `edited.${ext}`;
      const overlayBytes = await makeOverlayPng();
      const sourceInput = activeFramePng ? "source.png" : "source.gif";
      await engine.deleteFile("source.gif").catch(() => {});
      await engine.deleteFile("source.png").catch(() => {});
      await engine.deleteFile(out).catch(() => {});
      await engine.deleteFile("overlay.png").catch(() => {});
      await engine.writeFile(sourceInput, new Uint8Array(sourceBytes));
      if (overlayBytes) await engine.writeFile("overlay.png", new Uint8Array(overlayBytes));
      const args = makeArgs(options, out, Boolean(overlayBytes), sourceInput);
      const logs = [];
      const onLog = ({ message: line }) => {
        if (!line) return;
        logs.push(line);
        if (logs.length > 30) logs.shift();
      };
      const onProgress = ({ progress: amount }) => {
        if (thisJob !== job) return;
        const value = Math.max(0, Math.min(99, Math.round(amount * 100)));
        fill.style.width = `${value}%`;
        $("#editorPercent").textContent = `${value}%`;
        status.textContent = `${toolNames[name]} 작업 중`;
      };
      engine.on("log", onLog);
      engine.on("progress", onProgress);
      let code;
      try {
        code = await engine.exec(args, 10 * 60 * 1000);
      } finally {
        engine.off("log", onLog);
        engine.off("progress", onProgress);
      }
      if (thisJob !== job) return;
      if (code !== 0) throw new Error(`편집에 실패했습니다. ${logs.slice(-8).join(" ") || "옵션을 확인하고 다시 시도해 주세요."}`);
      const data = await engine.readFile(out);
      resultType = ext === "mp4" ? "video/mp4" : ext === "jpg" ? "image/jpeg" : "image/gif";
      resultBlob = new Blob([data], { type: resultType });
      resultName = defaultResultName(name, ext);
      const url = URL.createObjectURL(resultBlob);
      if (ext === "mp4") {
        const video = makeVideo(url);
        resultGif.replaceWith(video);
        resultGif = video;
      } else if (resultGif.tagName !== "IMG") {
        restoreResultImage(url);
      } else {
        resultGif.src = url;
      }
      const meta = ext === "jpg" ? { ...sourceMeta, frames: 1, duration: 0 } : readGifMeta(new Uint8Array(data));
      const resultMetadata = ext === "mp4"
        ? { ...sourceMeta, formatLabel: "MP4 동영상" }
        : ext === "jpg" ? { ...sourceMeta, frames: 1, duration: 0, formatLabel: "JPG 이미지" } : meta || sourceMeta;
      $("#resultInfo").innerHTML = metaMarkup(resultMetadata, resultBlob.size);
      $("#resultTitle").textContent = name === "resize" ? "Resized GIF" : `${toolNames[name]} 결과`;
      $("#resultMeta").textContent = `${humanBytes(resultBlob.size)} · ${meta?.width || "-"} × ${meta?.height || "-"}`;
      resultFrameList.hidden = ext !== "gif";
      if (ext === "gif") {
        status.textContent = "편집 결과 프레임을 준비하는 중";
        await renderFrameGrid(resultBlob, resultFrames, $("#resultFramesCount"));
      }
      resultPanel.hidden = false;
      if (name === "resize") setOriginalCollapsed(true);
      saveConfig.hidden = false;
      addMoreEditButton.hidden = resultType !== "image/gif";
      editOriginalButton.hidden = resultType !== "image/gif";
      if (resultType === "image/gif") {
        try {
          await putEditedGif(resultBlob, resultName);
          storedToLibrary = true;
          status.textContent = "편집 완료 · 편집한 영상에 보관했습니다.";
        } catch (storageError) {
          status.textContent = "편집은 완료했지만 보관함 저장 공간이 부족합니다. 저장 버튼으로 파일을 저장해 주세요.";
        }
      }
      picker.hidden = true;
      config.hidden = true;
    $("#saveFilename").value = `${sourceFile.name.replace(/\.gif$/i, "")}_ed.${ext}`;
      $("#editorPercent").textContent = "100%";
      fill.style.width = "100%";
      status.textContent = resultType === "image/gif" && storedToLibrary ? "편집 완료 · 편집한 영상에 보관했습니다." : "편집 완료";
      resultPanel.scrollIntoView({ behavior: "smooth", block: "start" });
    } catch (error) {
      if (thisJob !== job) return;
      errorBox.textContent = error.message || "편집을 완료하지 못했습니다. 다시 시도해 주세요.";
      errorBox.hidden = false;
      status.textContent = "작업 실패";
    } finally {
      if (thisJob === job) {
        button.disabled = false;
        setEditorBusy(false);
      }
    }
  }

  function makeArgs(options, out, hasOverlay = false, sourceInput = "source.gif") {
    const args = ["-y", "-hide_banner", "-nostdin", "-i", sourceInput];
    const filters = [];
    const paletteGraph = options.name === "downsize" && options.colors;
    if (hasOverlay) args.push("-loop", "1", "-i", "overlay.png");
    if (options.name === "resize") filters.push(`scale=${options.width}:${options.height}:flags=lanczos`);
    if (options.name === "crop") {
      filters.push(`crop=${options.cropWidth}:${options.cropHeight}:${options.x}:${options.y}`);
      if (options.fill === "pad") filters.push(`pad=${sourceMeta.width}:${sourceMeta.height}:(ow-iw)/2:(oh-ih)/2:color=${options.color}`);
      else filters.push(`scale=${sourceMeta.width}:${sourceMeta.height}:force_original_aspect_ratio=increase,crop=${sourceMeta.width}:${sourceMeta.height}`);
    }
    if (options.name === "downsize") {
      if (options.scale) filters.push(`scale=${Math.max(16, Math.round(sourceMeta.width * 0.75))}:${Math.max(16, Math.round(sourceMeta.height * 0.75))}:flags=lanczos`);
      if (options.frames) {
        const sourceFps = sourceMeta.duration > 0 ? sourceMeta.frames / sourceMeta.duration : 15;
        filters.push(`fps=${Math.max(1, Math.floor(sourceFps * 0.7))}`);
      }
    }
    if (options.name === "rotate") {
      if (options.rotation === 90) filters.push("transpose=1");
      if (options.rotation === 180) filters.push("hflip", "vflip");
      if (options.rotation === 270) filters.push("transpose=2");
      if (options.flip === "h") filters.push("hflip");
      if (options.flip === "v") filters.push("vflip");
    }
    if (options.name === "optimize") args.push("-gifflags", "+offsetting+transdiff", "-compression_level", "9");
    if (options.name === "reverse") filters.push("reverse");
    if (options.name === "speed") filters.push(`setpts=PTS/${options.speed}`);
    if (options.name === "cut") args.push("-ss", options.start.toFixed(3), "-t", (options.end - options.start).toFixed(3));
    if (paletteGraph || hasOverlay) {
      const complex = [];
      if (hasOverlay) complex.push("[0:v][1:v]overlay=shortest=1:format=auto[base]");
      else complex.push("[0:v]null[base]");
      complex.push(filters.length ? `[base]${filters.join(",")}[filtered]` : "[base]null[filtered]");
      if (paletteGraph) {
        complex.push("[filtered]split[paletteSource][gifSource]");
        complex.push("[paletteSource]palettegen=max_colors=128[palette]");
        complex.push("[gifSource][palette]paletteuse[out]");
        args.push("-filter_complex", complex.join(";"), "-map", "[out]");
      } else args.push("-filter_complex", `${complex.join(";")};[filtered]null[out]`, "-map", "[out]");
    } else if (filters.length) args.push("-vf", filters.join(","));
    if (options.name === "format" && options.format === "mp4") args.push("-an", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart");
    if (options.name === "format" && options.format === "jpg") args.push("-frames:v", "1", "-q:v", "2");
    if (out.endsWith(".gif")) args.push("-loop", "0");
    args.push(out);
    return args;
  }

  function defaultResultName(name, ext) {
    const suffix = name === "resize" ? "Resized_" : `${name}_`;
    return `${suffix}${sourceFile.name.replace(/\.gif$/i, "")}.${ext}`;
  }

  function makeVideo(url) {
    const video = document.createElement("video");
    video.id = "resultGif";
    video.controls = true;
    video.autoplay = true;
    video.loop = true;
    video.src = url;
    video.className = "gif-video-result";
    return video;
  }

  function restoreResultImage(url) {
    const video = $("#resultGif");
    const image = document.createElement("img");
    image.id = "resultGif";
    image.alt = "편집 결과 미리보기";
    image.src = url;
    video.replaceWith(image);
    resultGif = image;
  }

  async function getEngine() { return engine(); }

  async function saveResult(nameOverride = "") {
    if (!resultBlob) return;
    const name = nameOverride || $("#saveFilename").value.trim() || resultName;
    try {
      if (window.showSaveFilePicker) {
        let handle;
        try {
          handle = await window.showSaveFilePicker({
            suggestedName: name,
            startIn: "downloads",
            types: [{ description: resultType.startsWith("image") ? "이미지" : "동영상", accept: { [resultType]: [`.${name.split(".").pop()}`] } }],
          });
        } catch (error) {
          if (error.name === "AbortError") return;
        }
        if (handle) {
          const writable = await handle.createWritable();
          await writable.write(resultBlob);
          await writable.close();
          status.textContent = "선택한 파일로 저장했습니다.";
          return;
        }
      }
      const anchor = document.createElement("a");
      anchor.href = URL.createObjectURL(resultBlob);
      anchor.download = name;
      anchor.click();
      URL.revokeObjectURL(anchor.href);
      status.textContent = "편집 파일 다운로드를 시작했습니다.";
    } catch (error) {
      errorBox.textContent = "파일 저장을 완료하지 못했습니다.";
      errorBox.hidden = false;
    }
  }

  async function beginEditing(file, bytes, meta, label) {
    sourceFile = file;
    sourceBytes = new Uint8Array(bytes);
    sourceMeta = meta;
    frameSelectionBase = { file, bytes: new Uint8Array(bytes), meta: { ...meta } };
    activeFramePng = false;
    if (activeFramePreviewUrl) URL.revokeObjectURL(activeFramePreviewUrl);
    activeFramePreviewUrl = "";
    allFramesButton.hidden = true;
    originalGif.src = URL.createObjectURL(file);
    $("#originalMeta").textContent = `${file.name} · ${humanBytes(file.size)}`;
    $("#originalInfo").innerHTML = metaMarkup(meta, file.size);
    setOriginalCollapsed(false);
    $("#saveFilename").value = `${file.name.replace(/\.gif$/i, "")}_ed.gif`;
    overlays = [];
    selectedOverlayId = "";
    renderOverlays();
    resultPanel.hidden = true;
    saveConfig.hidden = true;
    addMoreEditButton.hidden = true;
    editOriginalButton.hidden = true;
    picker.hidden = false;
    config.hidden = true;
    picker.querySelectorAll("button").forEach((button) => button.classList.remove("selected"));
    status.textContent = label;
    setEditorBusy(true);
    try { await renderFrameGrid(file, originalFrames, $("#originalFramesCount"), selectOriginalFrame); }
    finally { setEditorBusy(false); }
    selectTool(selectedTool || "resize");
  }

  addMoreEditButton.addEventListener("click", async () => {
    if (!resultBlob || resultType !== "image/gif") return;
    const edited = new File([resultBlob], resultName, { type: "image/gif" });
    const bytes = new Uint8Array(await edited.arrayBuffer());
    const meta = readGifMeta(bytes);
    if (meta) await beginEditing(edited, bytes, meta, "편집한 GIF에서 추가 편집을 이어갑니다.");
  });

  editOriginalButton.addEventListener("click", async () => {
    if (!originalFile || !originalBytes || !originalMeta) return;
    await beginEditing(originalFile, originalBytes, originalMeta, "원본 GIF를 다시 불러와 편집합니다.");
  });

  allFramesButton.addEventListener("click", selectAllFrames);
  $("#editPreviewClose").addEventListener("click", closeExpandedPreview);
  previewLightbox.addEventListener("click", (event) => {
    if (event.target === previewLightbox) closeExpandedPreview();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !previewLightbox.hidden) closeExpandedPreview();
  });

  $("#gifPick").addEventListener("click", () => { addingMoreFiles = false; input.click(); });
  addGifButton.addEventListener("click", () => { addingMoreFiles = true; input.click(); });
  input.addEventListener("change", () => {
    const pickedFiles = [...(input.files || [])];
    const acceptedFiles = pickedFiles.filter((file) => /\.gif$/i.test(file.name));
    editorFiles = addingMoreFiles ? [...editorFiles, ...acceptedFiles] : acceptedFiles;
    addingMoreFiles = false;
    renderFileQueue();
    const rejected = pickedFiles.find((file) => !/\.gif$/i.test(file.name));
    if (rejected) message(`${rejected.name}: 편집 가능한 형식은 GIF입니다.`, true);
    if (acceptedFiles[0]) loadGif(acceptedFiles[0]);
    input.value = "";
  });
  for (const type of ["dragenter", "dragover"]) drop.addEventListener(type, (event) => { event.preventDefault(); drop.classList.add("drag-over"); });
  for (const type of ["dragleave", "drop"]) drop.addEventListener(type, (event) => { event.preventDefault(); drop.classList.remove("drag-over"); });
  drop.addEventListener("drop", (event) => {
    const files = [...(event.dataTransfer?.files || [])];
    editorFiles = files.filter((file) => /\.gif$/i.test(file.name));
    renderFileQueue();
    const rejected = files.find((file) => !/\.gif$/i.test(file.name));
    if (rejected) message(`${rejected.name}: 편집 가능한 형식은 GIF입니다.`, true);
    if (editorFiles[0]) loadGif(editorFiles[0]);
  });
  picker.addEventListener("click", (event) => {
    const button = event.target.closest("button[data-tool]");
    if (button && sourceFile) selectTool(button.dataset.tool);
  });
  config.addEventListener("click", (event) => {
    const rotation = event.target.closest("[data-rotation]");
    const flip = event.target.closest("[data-flip]");
    if (rotation) {
      config.querySelectorAll("[data-rotation]").forEach((button) => button.classList.remove("selected"));
      rotation.classList.add("selected");
    }
    if (flip) {
      config.querySelectorAll("[data-flip]").forEach((button) => button.classList.remove("selected"));
      flip.classList.add("selected");
    }
    if (rotation || flip) updateEditPreview();
  });
  function syncSelectedText(event) {
    if (selectedTool !== "text") { updateEditPreview(); return; }
    const selected = overlays.find((item) => item.id === selectedOverlayId && item.kind === "text");
    if (selected) {
      if (event.target.id === "editorTextValue") selected.value = event.target.value;
      if (event.target.id === "editorTextColor") selected.color = event.target.value;
      if (event.target.id === "editorTextSize") selected.size = Number(event.target.value) / 100;
      if (event.target.id === "editorTextWeight") selected.weight = Number(event.target.value);
      if (event.target.id === "editorTextOpacity") selected.opacity = Number(event.target.value) / 100;
      renderOverlays();
    }
    updateEditPreview();
  }
  config.addEventListener("input", syncSelectedText);
  config.addEventListener("change", syncSelectedText);
  overlayLayer.addEventListener("pointerdown", (event) => {
    const node = event.target.closest("[data-overlay-id]");
    if (!node) return;
    event.preventDefault();
    selectedOverlayId = node.dataset.overlayId;
    const item = overlays.find((entry) => entry.id === selectedOverlayId);
    if (!item) return;
    overlayDrag = { id: item.id };
    renderOverlays();
    updateOverlayControls();
    const selectedNode = overlayLayer.querySelector(`[data-overlay-id="${item.id}"]`);
    overlayLayer.setPointerCapture?.(event.pointerId);
  });
  overlayLayer.addEventListener("pointermove", (event) => {
    if (!overlayDrag) return;
    const item = overlays.find((entry) => entry.id === overlayDrag.id);
    if (!item) return;
    const rect = overlayLayer.getBoundingClientRect();
    item.x = Math.min(0.98, Math.max(0.02, (event.clientX - rect.left) / rect.width));
    item.y = Math.min(0.98, Math.max(0.02, (event.clientY - rect.top) / rect.height));
    renderOverlays();
  });
  overlayLayer.addEventListener("pointerup", () => { overlayDrag = null; });
  overlayLayer.addEventListener("pointercancel", () => { overlayDrag = null; });
  document.querySelectorAll(".panel-toggle").forEach((button) => button.addEventListener("click", () => {
    if (button.dataset.target === "originalBody") { setOriginalCollapsed(!$("#originalBody").hidden); return; }
    const body = $(button.dataset.target);
    body.hidden = !body.hidden;
    button.textContent = body.hidden ? "+" : "−";
    button.setAttribute("aria-expanded", String(!body.hidden));
  }));
  $("#saveResult").addEventListener("click", saveResult);
  $("#resultDownload").addEventListener("click", () => saveResult(resultName));
  const libraryToggle = $("#editedLibraryToggle");
  libraryToggle.addEventListener("click", async () => {
    const opening = editedLibrary.hidden;
    editedLibrary.hidden = !opening;
    workspace.hidden = opening;
    drop.hidden = opening;
    fileQueue.hidden = opening || editorFiles.length < 2;
    libraryToggle.textContent = opening ? "편집기로 돌아가기" : "편집한 영상";
    if (opening) await renderEditedLibrary();
  });
  $("#speedRange")?.addEventListener("input", () => {});
})();
