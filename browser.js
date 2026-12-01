const GifBrowser = (() => {
  const pageRoot = new URL(".", document.baseURI);
  const FFMPEG = new URL("vendor/ffmpeg/index.js", pageRoot).href;
  const CORE_JS = new URL("vendor/core/ffmpeg-core.js", pageRoot).href;
  const CORE_WASM = new URL("vendor/core/ffmpeg-core.wasm", pageRoot).href;

  let ffmpeg = null;
  let loading = null;
  let controlAction = null;
  let activeOperation = null;
  let operationVersion = 0;
  let engineVersion = 0;
  let resumeCheckpoint = null;
  let inputName = "";
  let inputInfo = null;
  let sourceBytes = null;
  let inputReady = false;
  const urls = new Map();

  function even(value) {
    const number = Math.max(2, Math.round(Number(value) || 0));
    return number - (number % 2);
  }

  function clamp01(value) {
    const number = Number(value);
    if (!Number.isFinite(number)) return 0.5;
    return Math.min(1, Math.max(0, number));
  }

  function formatBytes(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  function formatDuration(seconds) {
    const total = Math.max(0, Math.round(seconds * 10) / 10);
    const minutes = Math.floor(total / 60);
    const rest = total - minutes * 60;
    return `${minutes}:${rest.toFixed(1).padStart(4, "0")}`;
  }

  function formatFps(fps) {
    const rounded = Math.round(fps * 100) / 100;
    return Number.isInteger(rounded) ? `${rounded} FPS` : `${rounded.toFixed(2)} FPS`;
  }

  function prettyCodec(name) {
    const key = String(name || "").toLowerCase();
    const labels = {
      h264: "H.264",
      hevc: "H.265",
      h265: "H.265",
      vp8: "VP8",
      vp9: "VP9",
      av1: "AV1",
      mpeg4: "MPEG-4",
      mpeg2video: "MPEG-2",
      wmv3: "WMV",
      vc1: "VC-1",
      theora: "Theora",
    };
    return labels[key] || (key ? key.toUpperCase() : "-");
  }

  function stemOf(name) {
    const base = String(name || "video").split(/[/\\]/).pop();
    const dot = base.lastIndexOf(".");
    return dot > 0 ? base.slice(0, dot) : base;
  }

  function extOf(name) {
    const match = String(name || "").toLowerCase().match(/\.([a-z0-9]{1,5})$/);
    return match ? match[1] : "mp4";
  }

  async function engine() {
    if (ffmpeg) return ffmpeg;
    if (!loading) {
      const version = engineVersion;
      loading = (async () => {
        const module = await import(FFMPEG);
        const instance = new module.FFmpeg();
        await instance.load({
          coreURL: CORE_JS,
          wasmURL: CORE_WASM,
        });
        if (version !== engineVersion) {
          instance.terminate();
          throw new Error("conversion interrupted");
        }
        ffmpeg = instance;
        return instance;
      })().catch((error) => {
        if (version === engineVersion) {
          loading = null;
          ffmpeg = null;
        }
        throw error;
      });
    }
    return loading;
  }

  function explainFailure(error, phase) {
    const detail = String(error?.ffmpegLog || error?.message || error || "").trim();
    if (/timeout|timed out/i.test(detail)) return `${phase} 단계가 제한 시간 안에 끝나지 않았습니다. 구간을 줄이거나 출력 크기를 낮춘 뒤 다시 시도해 주세요.`;
    if (/out of memory|memory access out of bounds|cannot enlarge memory|allocation failed/i.test(detail)) return `${phase} 단계에서 메모리가 부족했습니다. 변환 구간이나 출력 크기를 줄인 뒤 다시 시도해 주세요.`;
    if (/invalid data|moov atom|could not find codec|decoder.*not found|unsupported codec|error opening input/i.test(detail)) return `동영상 디코딩에 실패했습니다. 파일 형식이나 코덱을 확인해 주세요.\n${detail.slice(-700)}`;
    if (/no frames|matches no streams|not contain any stream/i.test(detail)) return `선택한 구간에서 변환할 프레임을 찾지 못했습니다. 시작·끝 시간을 확인해 주세요.\n${detail.slice(-500)}`;
    return `${phase} 단계에서 변환이 실패했습니다. 다시 시도하거나 구간·출력 크기를 조정해 주세요.${detail ? `\n${detail.slice(-700)}` : ""}`;
  }

  async function run(ff, args, onRatio, span, operation, expectedFrames) {
    if (operation !== operationVersion) throw new Error("Conversion was superseded.");
    const lines = [];
    let ratio = 0;
    let progressRecord = {};
    const report = (value) => {
      if (!onRatio || operation !== operationVersion) return;
      ratio = Math.max(ratio, Math.min(0.995, Math.max(0, Number(value) || 0)));
      onRatio(ratio);
    };
    const onLog = ({ message }) => {
      for (const rawLine of String(message || "").split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        lines.push(line);
        if (lines.join("\n").length > 20000) lines.splice(0, Math.max(1, lines.length - 80));
        const frame = line.match(/frame=\s*(\d+)/);
        if (frame && expectedFrames) report(Number(frame[1]) / expectedFrames);
        const keyValue = line.match(/^(frame|out_time_ms|out_time|progress)=\s*(.+)$/);
        if (keyValue) {
          progressRecord[keyValue[1]] = keyValue[2];
          if (keyValue[1] === "progress") {
            const frameCount = Number(progressRecord.frame);
            if (expectedFrames && frameCount > 0) report(frameCount / expectedFrames);
            const timeText = String(progressRecord.out_time || "");
            const timeMatch = timeText.match(/(\d+):(\d+):(\d+(?:\.\d+)?)/);
            const seconds = timeMatch
              ? Number(timeMatch[1]) * 3600 + Number(timeMatch[2]) * 60 + Number(timeMatch[3])
              : Number(progressRecord.out_time_ms) / 1e6;
            if (span > 0 && Number.isFinite(seconds) && seconds > 0) report(seconds / span);
            progressRecord = {};
          }
        }
      }
    };
    const onProgress = ({ progress, time }) => {
      if (!onRatio) return;
      if (progress > 0 && progress <= 1) report(progress);
      else if (span > 0 && time > 0) {
        const seconds = time > 100000 ? time / 1e6 : time / 1000;
        report(Math.min(1, seconds / span));
      }
    };
    ff.on("log", onLog);
    ff.on("progress", onProgress);
    try {
      const code = await ff.exec(args, 10 * 60 * 1000);
      if (operation !== operationVersion) throw new Error("Conversion was superseded.");
      if (code !== 0) {
        const error = new Error(lines.slice(-16).join("\n") || "FFmpeg exited without diagnostic output.");
        error.ffmpeg = true;
        error.ffmpegLog = lines.slice(-24).join("\n");
        if (code === 1 && !error.ffmpegLog) error.message = "FFmpeg 작업이 제한 시간 안에 끝나지 않았습니다.";
        throw error;
      }
      if (onRatio) onRatio(1);
    } catch (error) {
      if (error && !error.ffmpegLog && lines.length) error.ffmpegLog = lines.slice(-24).join("\n");
      throw error;
    } finally {
      ff.off("log", onLog);
      ff.off("progress", onProgress);
    }
  }

  async function probeLogs(ff, name) {
    const lines = [];
    const onLog = ({ message }) => lines.push(message);
    ff.on("log", onLog);
    try {
      await ff.exec(["-hide_banner", "-i", name], 60_000);
    } catch (error) {
    } finally {
      ff.off("log", onLog);
    }
    return lines.join("\n");
  }

  function describe(name, byteSize, log) {
    const durationMatch = log.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
    const duration = durationMatch
      ? Number(durationMatch[1]) * 3600 + Number(durationMatch[2]) * 60 + Number(durationMatch[3])
      : 0;
    const video = log.match(/Video:\s*([A-Za-z0-9_]+)/);
    const size = log.match(/Video:[\s\S]*?(\d{2,5})x(\d{2,5})/);
    const fpsMatch = log.match(/,\s*(\d+(?:\.\d+)?)\s*fps/);
    const bitrate = log.match(/bitrate:\s*(\d+(?:\.\d+)?)\s*kb\/s/i);
    if (!video || !size) return null;
    const width = Number(size[1]);
    const height = Number(size[2]);
    let sourceFps = fpsMatch ? Number(fpsMatch[1]) : 30;
    if (!sourceFps || sourceFps < 1 || sourceFps > 240) sourceFps = 30;
    const targetFps = Math.min(30, sourceFps);
    const frames = duration > 0 ? Math.max(1, Math.round(duration * targetFps)) : 1;
    const ext = extOf(name);
    const baseName = stemOf(name);
    return {
      name,
      baseName,
      downloadName: `${baseName}.gif`,
      ext,
      size: byteSize,
      sizeLabel: formatBytes(byteSize),
      formatLabel: ext.toUpperCase(),
      formatTitle: ext.toUpperCase(),
      codecLabel: prettyCodec(video[1]),
      codecTitle: video[1],
      width,
      height,
      duration,
      durationLabel: duration ? formatDuration(duration) : "-",
      sourceFps,
      targetFps,
      fpsLabel: sourceFps > 30.05 ? `${formatFps(sourceFps)} → 30 FPS` : formatFps(sourceFps),
      frames,
      bitrateLabel: bitrate ? `${Math.round(Number(bitrate[1]))} kbps` : "-",
    };
  }

  function computeCrop(info, aspect, nx, ny) {
    if (aspect === "original") return null;
    const ratio = aspect === "square" ? 1 : aspect === "portrait" ? 9 / 16 : 16 / 9;
    let cropH;
    let cropW;
    if (info.width / info.height > ratio) {
      cropH = info.height;
      cropW = info.height * ratio;
    } else {
      cropW = info.width;
      cropH = info.width / ratio;
    }
    cropW = Math.min(info.width, even(cropW));
    cropH = Math.min(info.height, even(cropH));
    const maxX = Math.max(0, info.width - cropW);
    const maxY = Math.max(0, info.height - cropH);
    return {
      w: Math.max(2, cropW),
      h: Math.max(2, cropH),
      x: Math.max(0, even(maxX * clamp01(nx))),
      y: Math.max(0, even(maxY * clamp01(ny))),
    };
  }

  function freeCropBox(info, raw) {
    const source = raw && typeof raw === "object" ? raw : {};
    let w = even(Math.min(info.width, Math.max(16, Number(source.w) || info.width)));
    let h = even(Math.min(info.height, Math.max(16, Number(source.h) || info.height)));
    if (w > info.width) w = info.width - (info.width % 2);
    if (h > info.height) h = info.height - (info.height % 2);
    let x = even(Math.max(0, Number(source.x) || 0));
    let y = even(Math.max(0, Number(source.y) || 0));
    if (x + w > info.width) x = Math.max(0, info.width - w);
    if (y + h > info.height) y = Math.max(0, info.height - h);
    x -= x % 2;
    y -= y % 2;
    return { w: Math.max(2, w), h: Math.max(2, h), x: Math.max(0, x), y: Math.max(0, y) };
  }

  function videoFilter(info, options) {
    const crop = options.aspect === "free"
      ? freeCropBox(info, options.crop)
      : computeCrop(info, options.aspect, options.nx, options.ny);
    const baseWidth = crop ? crop.w : info.width;
    const scale = options.width === "original" || Number(options.width) >= baseWidth
      ? "scale=trunc(iw/2)*2:trunc(ih/2)*2:flags=lanczos"
      : `scale=${Number(options.width)}:-2:flags=lanczos`;
    const parts = [];
    if (info.sourceFps > 30.05) parts.push("fps=30");
    if (crop) parts.push(`crop=${crop.w}:${crop.h}:${crop.x}:${crop.y}`);
    parts.push(scale);
    return { vf: parts.join(","), rate: info.sourceFps > 30.05 ? 30 : info.targetFps, crop };
  }

  function outputSize(info, filter, options) {
    const baseW = filter.crop ? filter.crop.w : info.width;
    const baseH = filter.crop ? filter.crop.h : info.height;
    const width = options.width === "original" || Number(options.width) >= baseW ? even(baseW) : even(options.width);
    return { width, height: even(baseH * (width / baseW)) };
  }

  function optionsFrom(info, body) {
    const width = body.width === "original" ? "original" : Number(body.width);
    const aspects = new Set(["original", "landscape", "square", "portrait", "free"]);
    const colors = [64, 128, 192];
    const aspect = aspects.has(body.aspect) ? body.aspect : "original";
    const duration = Number(info.duration) || 0;
    let start = Number(body.start);
    if (!Number.isFinite(start) || start < 0) start = 0;
    let end = body.end === undefined || body.end === null || body.end === "" ? duration : Number(body.end);
    if (!Number.isFinite(end) || end < 0) end = 0;
    if (duration && start > duration) start = duration;
    if (duration && end > duration) end = duration;
    if (end < start) end = start;
    const span = Math.max(0, end - start);
    return {
      width,
      aspect,
      nx: clamp01(body.nx),
      ny: clamp01(body.ny),
      crop: body.crop && typeof body.crop === "object" ? body.crop : null,
      colors: colors.includes(Number(body.colors)) ? Number(body.colors) : 192,
      loop: body.loop !== false,
      start,
      end,
      span,
      full: duration > 0 && start <= 0.01 && Math.abs(end - duration) < 0.08,
      overlay: body.overlay,
    };
  }

  function mediaArgs(options, extra) {
    // Interrupted conversions can leave palette.png/out.gif in MEMFS. Always
    // overwrite them so the next run can start with the same width/options.
    const args = ["-y", "-hide_banner", "-nostdin"];
    if (!options.full) args.push("-ss", options.start.toFixed(3), "-t", options.span.toFixed(3));
    args.push("-i", inputName);
    if (extra) args.push(...extra);
    return args;
  }

  function previewFrames(onEvent, onProgress = () => {}) {
    if (!sourceBytes) return Promise.resolve(false);
    const previewTypes = {
      mp4: "video/mp4", m4v: "video/mp4", mov: "video/quicktime", webm: "video/webm",
      ogv: "video/ogg", ogg: "video/ogg", avi: "video/x-msvideo", wmv: "video/x-ms-wmv",
      mkv: "video/x-matroska", mpeg: "video/mpeg", mpg: "video/mpeg", "3gp": "video/3gpp",
    };
    const url = URL.createObjectURL(new Blob([sourceBytes], { type: previewTypes[inputInfo?.ext] || "application/octet-stream" }));
    const video = document.createElement("video");
    video.muted = true;
    video.playsInline = true;
    video.preload = "auto";
    video.src = url;
    return new Promise((resolve) => {
      let settled = false;
      const timeout = setTimeout(() => finish(false), 5000);
      const finish = (complete) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        video.pause();
        video.removeAttribute("src");
        video.load();
        URL.revokeObjectURL(url);
        resolve(complete);
      };
      video.onerror = () => finish(false);
      video.onloadeddata = () => {
        void (async () => {
          let generated = 0;
          try {
          const canvas = document.createElement("canvas");
          const width = 320;
          const height = Math.max(2, Math.round(width * (video.videoHeight || 9) / (video.videoWidth || 16)));
          canvas.width = width;
          canvas.height = height;
          const context = canvas.getContext("2d");
          const duration = video.duration || inputInfo.duration || 1;
          const count = Math.min(8, Math.max(1, Math.round(duration * 2)));
          for (let index = 0; index < count; index += 1) {
            const at = Math.max(0, Math.min(duration, duration * ((index + 0.5) / count)));
            await new Promise((seeked) => {
              const done = () => {
                video.removeEventListener("seeked", done);
                clearTimeout(seekTimer);
                seeked();
              };
              video.addEventListener("seeked", done);
              const seekTimer = setTimeout(done, 750);
              video.currentTime = at;
            });
            context.drawImage(video, 0, 0, width, height);
            const blob = await new Promise((encoded) => canvas.toBlob(encoded, "image/jpeg", 0.8));
            if (blob) {
              generated += 1;
              onEvent({ type: "thumb", url: URL.createObjectURL(blob), index: index + 1 });
              onProgress(generated / count, count);
            }
          }
          } catch (_) {
            // The poster frame still provides a preview when browser decoding fails.
          }
          finish(generated > 0);
        })();
      };
    });
  }

  function rememberUrl(id, blob) {
    const previous = urls.get(id);
    if (previous) URL.revokeObjectURL(previous);
    const url = URL.createObjectURL(blob);
    urls.set(id, url);
    return url;
  }

  function openDb() {
    return new Promise((resolve, reject) => {
      const request = indexedDB.open("gif-studio", 1);
      request.onupgradeneeded = () => request.result.createObjectStore("items", { keyPath: "id" });
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  async function saveLibrary(item, blob) {
    const db = await openDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction("items", "readwrite");
      tx.objectStore("items").put({ ...item, blob });
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    db.close();
  }

  async function library() {
    const db = await openDb();
    const records = await new Promise((resolve, reject) => {
      const tx = db.transaction("items", "readonly");
      const request = tx.objectStore("items").getAll();
      request.onsuccess = () => resolve(request.result || []);
      request.onerror = () => reject(request.error);
    });
    db.close();
    return records
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .map((item) => ({
        ...item,
        fileUrl: rememberUrl(item.id, item.blob),
        blob: undefined,
      }));
  }

  async function remove(id) {
    const db = await openDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction("items", "readwrite");
      tx.objectStore("items").delete(id);
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
    });
    db.close();
    const previous = urls.get(id);
    if (previous) URL.revokeObjectURL(previous);
    urls.delete(id);
  }

  async function writeOverlay(ff, dataUrl) {
    if (!dataUrl) return false;
    const match = String(dataUrl).match(/^data:image\/png;base64,([A-Za-z0-9+/=\s]+)$/);
    if (!match) return false;
    const binary = atob(match[1].replace(/\s/g, ""));
    const bytes = new Uint8Array(binary.length);
    for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
    await ff.writeFile("overlay.png", bytes);
    return true;
  }

  async function readBlob(ff, name, type) {
    const data = await ff.readFile(name);
    return new Blob([data], { type });
  }

  async function inspect(file) {
    try {
      const ff = await engine();
      const ext = extOf(file.name).replace(/[^a-z0-9]/g, "") || "mp4";
      const nextName = `source.${ext}`;
      if (inputName && inputName !== nextName) {
        await ff.deleteFile(inputName).catch(() => {});
      }
      inputName = nextName;
      sourceBytes = new Uint8Array(await file.arrayBuffer());
      // ffmpeg.wasm transfers the backing buffer to its worker. Always give it
      // a disposable copy so stop/resume can rewrite the original input.
      await ff.writeFile(inputName, new Uint8Array(sourceBytes));
      inputReady = true;
      const log = await probeLogs(ff, inputName);
      const info = describe(file.name, file.size, log);
      if (!info) {
        const diagnostic = log.split(/\r?\n/).filter(Boolean).slice(-6).join("\n").slice(-700);
        return { ok: false, message: `동영상 스트림을 읽지 못했습니다. 컨테이너나 비디오 코덱을 확인해 주세요.${diagnostic ? `\n${diagnostic}` : " FFmpeg가 스트림 정보를 반환하지 않았습니다."}` };
      }
      info.id = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
      let posterUrl = "";
      try {
        await ff.exec(["-y", "-hide_banner", "-ss", "0", "-i", inputName, "-frames:v", "1", "-vf", "scale=720:-2", "poster.jpg"], 60_000);
        posterUrl = rememberUrl(`poster-${info.id}`, await readBlob(ff, "poster.jpg", "image/jpeg"));
        await ff.deleteFile("poster.jpg").catch(() => {});
      } catch (error) {
        posterUrl = "";
      }
      info.hasPoster = Boolean(posterUrl);
      info.posterUrl = posterUrl;
      inputInfo = info;
      return { ok: true, file: info };
    } catch (error) {
      const message = /engine|failed to fetch|network/i.test(String(error && error.message))
        ? "변환 엔진을 불러오지 못했습니다. 인터넷 연결을 확인한 뒤 다시 시도해 주세요."
        : "파일을 확인하지 못했습니다. 다른 동영상 파일로 다시 시도해 주세요.";
      return { ok: false, message };
    }
  }

  async function convert(body, onEvent) {
    const info = inputInfo;
    if (!info || body.id !== info.id) {
      onEvent({ type: "error", message: "변환할 동영상을 다시 선택해 주세요." });
      return;
    }
    const options = optionsFrom(info, body);
    if (options.span <= 0) {
      onEvent({ type: "error", message: "구간 길이가 0초입니다. 끝 시간을 시작보다 뒤로 입력해 주세요." });
      return;
    }
    const signature = JSON.stringify(body);
    const canResume = resumeCheckpoint && resumeCheckpoint.id === info.id && resumeCheckpoint.signature === signature;
    const checkpoint = canResume ? resumeCheckpoint.stage : "preview";
    if (!canResume) resumeCheckpoint = { id: info.id, signature, stage: "preview", paletteBytes: null };
    const progressBounds = { preview: [0, 25], palette: [25, 55], encode: [55, 99] };
    const [checkpointStart, checkpointEnd] = progressBounds[checkpoint];
    let checkpointPercent = canResume && Number.isFinite(resumeCheckpoint.percent)
      ? Math.max(checkpointStart, Math.min(checkpointEnd, resumeCheckpoint.percent))
      : checkpointStart;
    let lastPercent = checkpointPercent;
    controlAction = null;
    const operation = ++operationVersion;
    const task = { operation, action: null, phase: checkpoint };
    activeOperation = task;
    const filter = videoFilter(info, options);
    const size = outputSize(info, filter, options);
    const expected = Math.max(1, Math.round(options.span * filter.rate));
    let stage = "변환 준비";
    const send = (event) => {
      const controlEvent = event.type === "paused" || event.type === "cancelled";
      if (activeOperation === task && (!task.action || controlEvent)) onEvent(event);
    };
    const emit = (phase, ratio, frameTotal = expected) => {
      const clamped = Math.max(0, Math.min(1, ratio || 0));
      const [start, end] = progressBounds[phase];
      const base = phase === checkpoint ? checkpointPercent : start;
      const percent = base + clamped * (end - base);
      lastPercent = Math.max(lastPercent, Math.min(end, percent));
      resumeCheckpoint.progressPhase = phase;
      resumeCheckpoint.percent = lastPercent;
      send({ type: "progress", phase, percent: Math.min(99, lastPercent), frame: Math.round(clamped * frameTotal), total: frameTotal });
    };
    try {
      const ff = await engine();
      if (operation !== operationVersion) throw new Error("Conversion was interrupted.");
      if (!inputReady) {
        if (!sourceBytes) throw new Error("missing");
        await ff.writeFile(inputName, new Uint8Array(sourceBytes));
        inputReady = true;
      }
      const overlay = await writeOverlay(ff, options.overlay);
      if (checkpoint === "preview") {
        stage = "프레임 미리보기";
        for (const stale of ["palette.png", "out.gif", "overlay.png"]) {
          if (stale !== "overlay.png" || !overlay) await ff.deleteFile(stale).catch(() => {});
        }
      }
      const chain = overlay
        ? `[0:v]${filter.vf}[base];[1:v]scale=${size.width}:${size.height}:flags=lanczos[ov];[base][ov]overlay=0:0:format=auto:shortest=1`
        : "";
      const withVideo = (graph) => (overlay ? `${chain},${graph}` : null);
      if (checkpoint === "preview") {
        task.phase = "preview";
        resumeCheckpoint.stage = "preview";
        resumeCheckpoint.progressPhase = "preview";
        if (info.posterUrl) send({ type: "thumb", url: info.posterUrl, index: 1 });
        emit("extract", 0);
        try {
          const previewReady = await Promise.race([
            previewFrames(send, (ratio, count) => emit("extract", ratio, count)),
            new Promise((resolve) => setTimeout(() => resolve(false), 4000)),
          ]);
          if (previewReady) emit("extract", 1);
        } catch (error) {
          if (!task.action) throw error;
        }
        if (operation !== operationVersion) throw new Error("Conversion was interrupted.");
      }
      if (checkpoint === "preview" || checkpoint === "palette") {
        stage = "색상 팔레트 생성";
        task.phase = "palette";
        resumeCheckpoint.stage = "palette";
        resumeCheckpoint.progressPhase = "palette";
        resumeCheckpoint.paletteBytes = null;
        emit("palette", 0);
        await ff.deleteFile("palette.png").catch(() => {});
        const paletteArgs = mediaArgs(options, overlay ? ["-loop", "1", "-i", "overlay.png"] : []);
        paletteArgs.push("-an", "-progress", "pipe:1", "-stats_period", "0.25");
        const paletteGraph = `palettegen=stats_mode=diff:reserve_transparent=0:max_colors=${options.colors}`;
        if (overlay) paletteArgs.push("-filter_complex", withVideo(paletteGraph), "palette.png");
        else paletteArgs.push("-vf", `${filter.vf},${paletteGraph}`, "palette.png");
        await run(ff, paletteArgs, (ratio) => emit("palette", ratio), options.span, operation, 0);
        resumeCheckpoint.paletteBytes = await ff.readFile("palette.png");
      } else if (checkpoint === "encode" && resumeCheckpoint.paletteBytes) {
        await ff.writeFile("palette.png", new Uint8Array(resumeCheckpoint.paletteBytes));
      }
      if (checkpoint !== "read") {
        stage = "GIF 인코딩";
        task.phase = "encode";
        resumeCheckpoint.stage = "encode";
        resumeCheckpoint.progressPhase = "encode";
        emit("encode", 0);
        await ff.deleteFile("out.gif").catch(() => {});
        const gifArgs = mediaArgs(options, overlay ? ["-loop", "1", "-i", "overlay.png", "-i", "palette.png"] : ["-i", "palette.png"]);
        const paletteIndex = overlay ? "2" : "1";
        const gifGraph = overlay
          ? `${chain}[x];[x][${paletteIndex}:v]paletteuse=dither=bayer:bayer_scale=3:diff_mode=rectangle`
          : `[0:v]${filter.vf}[x];[x][${paletteIndex}:v]paletteuse=dither=bayer:bayer_scale=3:diff_mode=rectangle`;
        gifArgs.push("-an", "-filter_complex", gifGraph, "-loop", options.loop ? "0" : "-1", "out.gif");
        gifArgs.splice(gifArgs.length - 1, 0, "-progress", "pipe:1", "-stats_period", "0.25");
        await run(ff, gifArgs, (ratio) => emit("encode", ratio), options.span, operation, expected);
        if (operation !== operationVersion) throw new Error("Conversion was interrupted.");
      }
      const gif = await readBlob(ff, "out.gif", "image/gif");
      stage = "GIF 결과 확인";
      const signature = new Uint8Array(await gif.slice(0, 6).arrayBuffer());
      if (gif.size < 14 || String.fromCharCode(...signature) !== "GIF87a" && String.fromCharCode(...signature) !== "GIF89a") {
        throw new Error("FFmpeg returned an empty or invalid GIF file.");
      }
      await ff.deleteFile("palette.png").catch(() => {});
      await ff.deleteFile("out.gif").catch(() => {});
      const libraryId = crypto.randomUUID().replace(/-/g, "").slice(0, 16);
      const item = {
        id: libraryId,
        name: info.downloadName,
        createdAt: new Date().toISOString(),
        createdLabel: new Date().toLocaleString("ko-KR"),
        width: size.width,
        height: size.height,
        frames: expected,
        bytes: gif.size,
        sizeLabel: formatBytes(gif.size),
      };
      const previewUrl = rememberUrl(libraryId, gif);
      rememberUrl(`download-${info.id}`, gif);
      let storageWarning = "";
      try {
        await saveLibrary(item, gif);
      } catch (storageError) {
        storageWarning = "GIF는 완성됐지만 브라우저 보관함에 저장하지 못했습니다. 다운로드는 사용할 수 있습니다.";
      }
      if (task.action || operation !== operationVersion) throw new Error("Conversion was interrupted.");
      resumeCheckpoint = null;
      send({
        type: "done",
        filename: info.downloadName,
        bytes: gif.size,
        sizeLabel: formatBytes(gif.size),
        width: size.width,
        height: size.height,
        outputLabel: `${size.width} × ${size.height}`,
        frames: expected,
        libraryId: storageWarning ? null : libraryId,
        previewUrl,
        downloadUrl: urls.get(`download-${info.id}`),
        storageWarning,
      });
    } catch (error) {
      const action = task.action || controlAction;
      if (action === "stop") {
        resumeCheckpoint.percent = lastPercent;
        resumeCheckpoint.progressPhase = task.phase;
        send({ type: "paused", phase: task.phase });
        return;
      }
      if (action === "cancel") {
        resumeCheckpoint = null;
        send({ type: "cancelled" });
        return;
      }
      resumeCheckpoint = null;
      inputReady = false;
      engineVersion += 1;
      const failedEngine = ffmpeg;
      ffmpeg = null;
      loading = null;
      try { failedEngine?.terminate(); } catch (_) {}
      send({ type: "error", message: explainFailure(error, stage) });
    } finally {
      if (activeOperation === task) activeOperation = null;
      if (controlAction === "stop" || controlAction === "cancel") controlAction = null;
    }
  }

  function control(action) {
    if (action === "cancel") resumeCheckpoint = null;
    const task = activeOperation;
    if (!task) return false;
    task.action = action;
    controlAction = action;
    operationVersion += 1;
    engineVersion += 1;
    inputReady = false;
    const current = ffmpeg;
    ffmpeg = null;
    loading = null;
    try { current?.terminate(); } catch (_) {}
    return true;
  }

  return { inspect, convert, control, library, remove };
})();
