import { embedWatermark, detectWatermark } from "./watermark.js";
import { embedImageWatermark, detectImageWatermark } from "./imageWatermark.js";
import { encodePcm24Wav } from "./wav.js";
import { embedVideoFrame, detectVideoFrame } from "./videoWatermark.js";

const $ = (id) => document.getElementById(id);

const mediaFile = $("media-file");
const mediaFileName = $("media-file-name");
const mediaPreview = $("media-preview");
const messageInput = $("watermark-message");
const keyInput = $("watermark-key");
const strengthInput = $("strength");
const strengthValue = $("strength-value");
const strengthControl = $("audio-strength-control");
const encodeButton = $("encode-button");
const encodeStatus = $("encode-status");
const encodeProgress = $("encode-progress");
const encodeDownload = $("encode-download");
const outputAudio = $("output-audio");
const outputImage = $("output-image");
const imageExportControls = $("image-export-controls");
const outputVideo = $("output-video");
const imageFormat = $("image-format");
const jpegQualityControl = $("jpeg-quality-control");
const jpegQuality = $("jpeg-quality");
const jpegQualityValue = $("jpeg-quality-value");

const detectKey = $("detect-key");
const detectButton = $("detect-button");
const detectStatus = $("detect-status");
const detectProgress = $("detect-progress");

const MAX_FILE_BYTES = 250 * 1024 * 1024;
const MAX_IMAGE_PIXELS = 32 * 1024 * 1024;
let currentOutputUrl = null;
let currentPreviewUrl = null;

function setStatus(element, message, state = "") {
  element.textContent = message;
  element.dataset.state = state;
}

function setProgress(element, value) {
  element.value = Math.max(0, Math.min(100, value * 100));
}

function mediaKind(file) {
  if (!file) throw new Error("Choose a media file first.");

  const name = file.name.toLowerCase();
  if (file.type.startsWith("image/") ||
      /\.(png|jpe?g|webp|gif|bmp|avif|tif|tiff)$/.test(name)) {
    return "image";
  }
  if (file.type.startsWith("audio/") ||
      /\.(wav|mp3|ogg|oga|opus|flac|m4a|aiff|aif)$/.test(name)) {
    return "audio";
  }
  if (file.type.startsWith("video/") ||
      /\.(mp4|webm|mov|mkv|ogv|m4v|3gp)$/.test(name)) {
    return "video";
  }
  throw new Error("Choose a supported audio, image or video file.");
}

async function decodeAudioFile(file) {
  if (!file) throw new Error("Choose an audio file first.");
  if (file.size > MAX_FILE_BYTES) {
    throw new Error("This prototype limits input files to 250 MB to avoid exhausting browser memory.");
  }

  const AudioContextClass = window.AudioContext || window.webkitAudioContext;
  if (!AudioContextClass) {
    throw new Error("This browser does not provide the Web Audio API.");
  }

  const context = new AudioContextClass();

  try {
    const encoded = await file.arrayBuffer();
    const buffer = await context.decodeAudioData(encoded);
    const channels = [];

    for (let channel = 0; channel < buffer.numberOfChannels; channel++) {
      channels.push(new Float32Array(buffer.getChannelData(channel)));
    }

    return {
      channels,
      sampleRate: buffer.sampleRate,
      duration: buffer.duration
    };
  } catch (error) {
    throw new Error(
      "The browser could not decode this file. Try WAV, MP3, or OGG/Opus supported by your browser."
    );
  } finally {
    await context.close();
  }
}

async function decodeImageFile(file) {
  if (!file) throw new Error("Choose an image file first.");
  if (file.size > MAX_FILE_BYTES) {
    throw new Error("This prototype limits input files to 250 MB to avoid exhausting browser memory.");
  }
  if (typeof createImageBitmap !== "function") {
    throw new Error("This browser does not support local image decoding.");
  }

  let bitmap;
  try {
    bitmap = await createImageBitmap(file);
    const { width, height } = bitmap;

    if (width * height > MAX_IMAGE_PIXELS) {
      throw new Error("This prototype limits images to 32 megapixels to avoid exhausting browser memory.");
    }

    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) throw new Error("The browser could not create an image canvas.");

    context.drawImage(bitmap, 0, 0);
    const imageData = context.getImageData(0, 0, width, height);
    return { pixels: imageData.data, width, height };
  } catch (error) {
    if (error.message.includes("32 megapixels")) throw error;
    throw new Error("The browser could not decode this image. Try PNG, JPEG, or WebP.");
  } finally {
    bitmap?.close();
  }
}

function encodeImage(pixels, width, height, format, quality) {
  return new Promise((resolve, reject) => {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) {
      reject(new Error("The browser could not create an image canvas."));
      return;
    }

    const imageData = context.createImageData(width, height);
    imageData.data.set(pixels);

    if (format === "image/jpeg") {
      for (let i = 0; i < imageData.data.length; i += 4) {
        const alpha = imageData.data[i + 3] / 255;
        imageData.data[i] = imageData.data[i] * alpha + 255 * (1 - alpha);
        imageData.data[i + 1] = imageData.data[i + 1] * alpha + 255 * (1 - alpha);
        imageData.data[i + 2] = imageData.data[i + 2] * alpha + 255 * (1 - alpha);
        imageData.data[i + 3] = 255;
      }
    }

    context.putImageData(imageData, 0, 0);
    canvas.toBlob((blob) => {
      if (blob) resolve(blob);
      else reject(new Error("The browser could not export the watermarked image."));
    }, format, quality);
  });
}

function formatDuration(seconds) {
  const minutes = Math.floor(seconds / 60);
  const remaining = Math.floor(seconds % 60);
  return minutes + ":" + String(remaining).padStart(2, "0");
}

function baseName(filename) {
  return filename.replace(/\.[^.]+$/, "") || "media";
}

function setTab(tabName) {
  const encodeTab = $("encode-tab");
  const decodeTab = $("decode-tab");
  const isEncode = tabName === "encode";

  encodeTab.setAttribute("aria-selected", String(isEncode));
  decodeTab.setAttribute("aria-selected", String(!isEncode));
  encodeTab.tabIndex = isEncode ? 0 : -1;
  decodeTab.tabIndex = isEncode ? -1 : 0;
  $("encode-panel").hidden = !isEncode;
  $("decode-panel").hidden = isEncode;
}

for (const tab of document.querySelectorAll("[data-tab]")) {
  tab.addEventListener("click", () => setTab(tab.dataset.tab));
  tab.addEventListener("keydown", (event) => {
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      const nextTab = tab.dataset.tab === "encode" ? "decode" : "encode";
      setTab(nextTab);
      $(nextTab + "-tab").focus();
    }
  });
}

strengthInput.addEventListener("input", () => {
  strengthValue.textContent = Number(strengthInput.value).toFixed(3);
});

function updateMessageEstimate() {
  const length = messageInput.value.length;
  const selected = mediaFile.files[0];
  let isImage = false;
  try {
    isImage = Boolean(selected) && mediaKind(selected) === "image";
  } catch {
    isImage = false;
  }
  let isVideo = false;
  try {
    isVideo = Boolean(selected) && mediaKind(selected) === "video";
  } catch {
    isVideo = false;
  }
  const limit = isImage ? 12 : (isVideo ? 50 : 32);
  const suffix = isImage ? " · multi-scale image limit" : (isVideo ? " · video limit (+ per-frame timestamp)" : "");
  $( "message-count" ).textContent = length + " / " + limit + " characters" + suffix;
  if ((isImage || isVideo) && length > limit) {
    $("message-count").textContent += " · too long";
  }
}

messageInput.addEventListener("input", updateMessageEstimate);
updateMessageEstimate();

imageFormat.addEventListener("change", () => {
  jpegQualityControl.hidden = imageFormat.value !== "image/jpeg";
});

jpegQuality.addEventListener("input", () => {
  jpegQualityValue.textContent = Math.round(Number(jpegQuality.value) * 100) + "%";
});

mediaFile.addEventListener("change", () => {
  const file = mediaFile.files[0];

  if (currentPreviewUrl) {
    URL.revokeObjectURL(currentPreviewUrl);
    currentPreviewUrl = null;
  }

  outputAudio.hidden = true;
  outputVideo.hidden = true;
  outputVideo.removeAttribute("src");
  outputImage.hidden = true;
  encodeDownload.hidden = true;

  if (!file) {
    mediaFileName.textContent = "No file selected";
    mediaPreview.hidden = true;
    strengthControl.hidden = false;
    imageExportControls.hidden = true;
    return;
  }

  const size = (file.size / (1024 * 1024)).toFixed(1) + " MB";
  let kind = "media";
  try {
    kind = mediaKind(file);
  } catch {
    // Keep the filename visible so the user can see what was selected.
  }

  mediaFileName.textContent = file.name + " · " + size + " · " + kind;
  strengthControl.hidden = kind !== "audio";
  imageExportControls.hidden = kind !== "image";

  if (kind === "image") {
    jpegQualityControl.hidden = imageFormat.value !== "image/jpeg";
    currentPreviewUrl = URL.createObjectURL(file);
    mediaPreview.src = currentPreviewUrl;
    mediaPreview.hidden = false;
  } else {
    mediaPreview.hidden = true;
    mediaPreview.removeAttribute("src");
  }

  setStatus(encodeStatus, "Media file selected. Open Encode to add a watermark.");
  setStatus(detectStatus, "Media file selected. Open Decode to inspect it.");
  updateMessageEstimate();
});


function waitForEvent(target, eventName) {
  return new Promise((resolve, reject) => {
    const onEvent = () => { cleanup(); resolve(); };
    const onError = () => { cleanup(); reject(new Error("The browser could not load this video.")); };
    const cleanup = () => {
      target.removeEventListener(eventName, onEvent);
      target.removeEventListener("error", onError);
    };
    target.addEventListener(eventName, onEvent, { once: true });
    target.addEventListener("error", onError, { once: true });
  });
}

async function openVideoFile(file) {
  if (typeof MediaRecorder !== "function" || !HTMLCanvasElement.prototype.captureStream) {
    throw new Error("This browser does not support local video recording.");
  }
  if (file.size > MAX_FILE_BYTES) {
    throw new Error("This prototype limits input files to 250 MB to avoid exhausting browser memory.");
  }
  const url = URL.createObjectURL(file);
  const video = document.createElement("video");
  video.preload = "auto";
  video.playsInline = true;
  video.src = url;
  await waitForEvent(video, "loadedmetadata");
  if (!video.videoWidth || !video.videoHeight) throw new Error("The browser could not read this video.");
  if (!Number.isFinite(video.duration) || video.duration <= 0) throw new Error("The video has no readable duration.");
  return { video, url };
}

function pickVideoMimeType() {
  const choices = [
    "video/webm;codecs=vp9,opus", "video/webm;codecs=vp8,opus",
    "video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm"
  ];
  return choices.find(type => MediaRecorder.isTypeSupported(type)) || "";
}

async function seekVideo(video, time) {
  if (Math.abs(video.currentTime - time) < 0.0005 && video.readyState >= 2) return;
  video.currentTime = Math.min(time, Math.max(0, video.duration - 0.001));
  await waitForEvent(video, "seeked");
}

const MAX_VIDEO_FRAMES = 600;

async function encodeVideoFile(file, { message, key, onProgress, onStatus }) {
  const { video, url } = await openVideoFile(file);
  const width = video.videoWidth;
  const height = video.videoHeight;
  if (width < 224 || height < 224) {
    URL.revokeObjectURL(url);
    throw new Error("Video frames must be at least 224 x 224 pixels for the image watermark.");
  }
  const fps = 30;
  const frameCount = Math.min(MAX_VIDEO_FRAMES, Math.max(1, Math.round(video.duration * fps)));
  if (video.duration * fps > MAX_VIDEO_FRAMES) {
    URL.revokeObjectURL(url);
    throw new Error("Video prototype supports clips up to about 20 seconds at 30 fps.");
  }

  const canvas = document.createElement("canvas");
  canvas.width = width; canvas.height = height;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  const frames = [];

  onStatus("Pass 1 of 2: watermarking every video frame with its timestamp…");
  for (let i = 0; i < frameCount; i++) {
    const timestamp = i / fps;
    await seekVideo(video, timestamp);
    ctx.drawImage(video, 0, 0, width, height);
    const imageData = ctx.getImageData(0, 0, width, height);
    const result = await embedVideoFrame({
      pixels: imageData.data, width, height, message, timestamp, key
    });
    frames.push(new Uint8ClampedArray(result.pixels));
    onProgress((i + 1) / frameCount * 0.65);
    await new Promise(resolve => setTimeout(resolve, 0));
  }

  // Watermark the audio track when the browser can decode it.
  onStatus("Watermarking the video audio track…");
  let watermarkedAudio = null;
  try {
    const audio = await decodeAudioFile(file);
    const { embedWatermark } = await import("./watermark.js");
    watermarkedAudio = await embedWatermark({
      channels: audio.channels,
      sampleRate: audio.sampleRate,
      message: message.slice(0, 32),
      key
    });
  } catch {
    watermarkedAudio = null;
  }
  onProgress(0.7);

  onStatus("Pass 2 of 2: recording webm with every frame and audio…");
  const streamCanvas = document.createElement("canvas");
  streamCanvas.width = width; streamCanvas.height = height;
  const streamCtx = streamCanvas.getContext("2d");
  const videoTrack = streamCanvas.captureStream(0).getVideoTracks()[0];
  const stream = new MediaStream([videoTrack]);
  let audioContext = null;
  let audioSource = null;

  if (watermarkedAudio) {
    const AudioContextClass = window.AudioContext || window.webkitAudioContext;
    if (AudioContextClass) {
      audioContext = new AudioContextClass({ sampleRate: watermarkedAudio.sampleRate });
      const buffer = audioContext.createBuffer(
        watermarkedAudio.channels.length,
        watermarkedAudio.channels[0].length,
        watermarkedAudio.sampleRate
      );
      watermarkedAudio.channels.forEach((channel, index) => buffer.copyToChannel(channel, index));
      const source = audioContext.createBufferSource();
      source.buffer = buffer;
      const destination = audioContext.createMediaStreamDestination();
      source.connect(destination);
      stream.addTrack(destination.stream.getAudioTracks()[0]);
      audioSource = source;
    }
  }

  const mimeType = pickVideoMimeType();
  const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
  const chunks = [];
  recorder.ondataavailable = event => { if (event.data.size) chunks.push(event.data); };
  const stopped = new Promise(resolve => { recorder.onstop = resolve; });
  recorder.start();
  if (audioSource) audioSource.start();

  const frameMs = 1000 / fps;
  const playbackStart = performance.now();
  for (let i = 0; i < frames.length; i++) {
    const target = playbackStart + i * frameMs;
    const delay = target - performance.now();
    if (delay > 0) await new Promise(resolve => setTimeout(resolve, delay));
    const imageData = new ImageData(frames[i], width, height);
    streamCtx.putImageData(imageData, 0, 0);
    videoTrack.requestFrame();
    onProgress(0.7 + 0.29 * ((i + 1) / frames.length));
  }
  await new Promise(resolve => setTimeout(resolve, frameMs));
  recorder.stop();
  await stopped;
  if (audioContext) await audioContext.close();
  video.pause();
  URL.revokeObjectURL(url);

  const blob = new Blob(chunks, { type: mimeType || "video/webm" });
  onProgress(1);
  return { blob, frameCount: frames.length, extension: "webm", audioEmbedded: Boolean(watermarkedAudio) };
}

async function detectVideoFile(file, { key, onProgress, onStatus, recoveryEnabled }) {
  const { video, url } = await openVideoFile(file);
  try {
    const width = video.videoWidth;
    const height = video.videoHeight;
    if (width < 224 || height < 224) {
      throw new Error("Video frames must be at least 224 x 224 pixels to read the image watermark.");
    }
    const canvas = document.createElement("canvas");
    canvas.width = width; canvas.height = height;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    const fps = 30;
    const total = Math.max(1, Math.round(video.duration * fps));
    const step = Math.max(1, Math.ceil(total / 60));
    const matches = [];

    onStatus("Searching video frames for keyed timestamps…");
    for (let frameIndex = 0; frameIndex < total; frameIndex += step) {
      await seekVideo(video, frameIndex / fps);
      ctx.drawImage(video, 0, 0, width, height);
      const imageData = ctx.getImageData(0, 0, width, height);
      const result = await detectVideoFrame({
        pixels: imageData.data, width, height, key, searchScreenshot: recoveryEnabled
      });
      if (result.detected) {
        matches.push({
          frameIndex,
          message: result.message,
          timestampText: result.timestampText,
          payload: result.payload
        });
      }
      onProgress(0.2 + 0.6 * ((frameIndex + step) / total));
      await new Promise(resolve => setTimeout(resolve, 0));
    }

    let audioResult = null;
    try {
      const audio = await decodeAudioFile(file);
      const { detectWatermark } = await import("./watermark.js");
      audioResult = await detectWatermark({
        channels: audio.channels,
        sampleRate: audio.sampleRate,
        key,
        searchOffset: true
      });
    } catch {
      audioResult = null;
    }
    onProgress(1);
    return { matches, audioResult };
  } finally {
    URL.revokeObjectURL(url);
  }
}

encodeButton.addEventListener("click", async () => {
  encodeButton.disabled = true;
  encodeDownload.hidden = true;
  outputAudio.hidden = true;
  outputVideo.hidden = true;
  outputImage.hidden = true;
  setProgress(encodeProgress, 0);

  try {
    const file = mediaFile.files[0];
    const kind = mediaKind(file);
    const key = keyInput.value;
    const message = messageInput.value;

    if (kind === "video") {
      if (message.length > 50) throw new Error("Video messages are limited to 50 printable ASCII characters (each frame adds a timestamp).");
      const result = await encodeVideoFile(file, {
        message,
        key,
        onProgress: (value) => setProgress(encodeProgress, value),
        onStatus: (text) => setStatus(encodeStatus, text)
      });
      if (currentOutputUrl) URL.revokeObjectURL(currentOutputUrl);
      currentOutputUrl = URL.createObjectURL(result.blob);
      encodeDownload.href = currentOutputUrl;
      encodeDownload.download = baseName(file.name) + ".automark.webm";
      encodeDownload.textContent = "Download watermarked WebM";
      encodeDownload.hidden = false;
      outputVideo.src = currentOutputUrl;
      outputVideo.hidden = false;
      setStatus(
        encodeStatus,
        "Finished. Watermarked " + result.frameCount + " frames with forensic timestamps" +
        (result.audioEmbedded ? " and watermarked the audio track." : ". Audio track was not decodable by this browser."),
        "success"
      );
    } else if (kind === "audio") {
      setStatus(encodeStatus, "Decoding audio with the browser's native audio decoder…");
      const audio = await decodeAudioFile(file);

      setStatus(
        encodeStatus,
        "Encoding " + formatDuration(audio.duration) +
        " of audio at " + audio.sampleRate.toLocaleString() + " Hz…"
      );

      const result = await embedWatermark({
        ...audio,
        message,
        key,
        strength: Number(strengthInput.value),
        onProgress: (value) => setProgress(encodeProgress, value)
      });

      setStatus(encodeStatus, "Writing 24-bit PCM WAV…");
      const blob = encodePcm24Wav(result.channels, result.sampleRate);
      if (currentOutputUrl) URL.revokeObjectURL(currentOutputUrl);
      currentOutputUrl = URL.createObjectURL(blob);

      encodeDownload.href = currentOutputUrl;
      encodeDownload.download = baseName(file.name) + ".automark.wav";
      encodeDownload.textContent = "Download watermarked WAV";
      encodeDownload.hidden = false;

      outputAudio.src = currentOutputUrl;
      outputAudio.hidden = false;

      setStatus(
        encodeStatus,
        "Finished. " + result.repeats + " complete packet copies embedded; " +
        result.blocksEmbedded + " blocks carried watermark data and " +
        result.quietBlocksSkipped + " quiet blocks were skipped.",
        "success"
      );
    } else {
      setStatus(encodeStatus, "Decoding image pixels…");
      const image = await decodeImageFile(file);

      setStatus(encodeStatus, "Embedding the keyed image watermark…");
      const result = await embedImageWatermark({
        ...image,
        message,
        key
      });

      const format = imageFormat.value;
      const quality = Number(jpegQuality.value);
      const extension = format === "image/jpeg" ? "jpg" : "png";
      setStatus(encodeStatus, "Exporting watermarked " + extension.toUpperCase() + "…");
      const blob = await encodeImage(result.pixels, result.width, result.height, format, quality);
      if (currentOutputUrl) URL.revokeObjectURL(currentOutputUrl);
      currentOutputUrl = URL.createObjectURL(blob);

      encodeDownload.href = currentOutputUrl;
      encodeDownload.download = baseName(file.name) + ".automark." + extension;
      encodeDownload.textContent = "Download watermarked " + extension.toUpperCase();
      encodeDownload.hidden = false;

      outputImage.src = currentOutputUrl;
      outputImage.hidden = false;

      setStatus(
        encodeStatus,
        "Finished. " + result.carriersEmbedded + " carriers embedded across the 1×1, 2×2, and 4×4 layers. Exported as " + extension.toUpperCase() + ".",
        "success"
      );
    }

    setProgress(encodeProgress, 1);
  } catch (error) {
    setStatus(encodeStatus, error.message || String(error), "error");
  } finally {
    encodeButton.disabled = false;
  }
});

detectButton.addEventListener("click", async () => {
  detectButton.disabled = true;
  setProgress(detectProgress, 0);

  try {
    const file = mediaFile.files[0];
    const kind = mediaKind(file);
    const key = detectKey.value;

    let result;
    if (kind === "video") {
      const recoveryEnabled = $("image-recovery").checked;
      const videoResult = await detectVideoFile(file, {
        key,
        recoveryEnabled,
        onProgress: (value) => setProgress(detectProgress, value),
        onStatus: (text) => setStatus(detectStatus, text)
      });
      const audioFound = videoResult.audioResult && videoResult.audioResult.detected;
      if (videoResult.matches.length || audioFound) {
        const first = videoResult.matches[0];
        setStatus(
          detectStatus,
          "Video watermark detected" +
          (first ? ": " + first.message + " · " + videoResult.matches.length +
            " frame matches · forensic timestamps: " + videoResult.matches.slice(0, 5).map(m => m.timestampText).join(", ") : "") +
          (audioFound ? " · audio watermark detected: " + videoResult.audioResult.message : "") + ".",
          "success"
        );
      } else {
        setStatus(detectStatus, "No video or audio watermark found in the scanned frames. Check the passphrase and the exported file.", "error");
      }
      setProgress(detectProgress, 1);
      detectButton.disabled = false;
      return;
    } else if (kind === "audio") {
      setStatus(detectStatus, "Decoding audio with the browser's native audio decoder…");
      const audio = await decodeAudioFile(file);

      setStatus(detectStatus, "Searching for a keyed AutoMark signature…");
      result = await detectWatermark({
        ...audio,
        key,
        onProgress: (value) => setProgress(detectProgress, value)
      });

      if (result.detected) {
        setStatus(
          detectStatus,
          "Audio watermark detected: " + result.message +
          " · " + result.repeats + " packet copies examined.",
          "success"
        );
      } else {
        setStatus(detectStatus, result.reason, "error");
      }
    } else {
      setStatus(detectStatus, "Reading image pixels…");
      const image = await decodeImageFile(file);

      const recoveryEnabled = $("image-recovery").checked;
      setStatus(
        detectStatus,
        recoveryEnabled
          ? "Checking direct formats, then searching for image alignment…"
          : "Checking direct and legacy image formats…"
      );
      result = await detectImageWatermark({
        ...image,
        key,
        searchScreenshot: recoveryEnabled
      });

      if (result.detected) {
        const registration = result.registration;
        const alignment = registration
          ? " · aligned: " + Math.round(registration.rotationDegrees) + "°, " +
            registration.scale.toFixed(2) + "×" +
            (registration.mirrored ? ", mirrored" : "") +
            " · " + registration.markersUsed + "/9 reference markers"
          : "";

        setStatus(
          detectStatus,
          "Image watermark detected: " + result.message +
          (result.formatVersion === 3 ? " · legacy v3" : "") +
          " · decoder: " + (result.layersUsed || result.method || "legacy decoder") + alignment + ".",
          "success"
        );
      } else {
        setStatus(detectStatus, result.reason, "error");
      }
      setProgress(detectProgress, 1);
    }
  } catch (error) {
    setStatus(detectStatus, error.message || String(error), "error");
  } finally {
    detectButton.disabled = false;
  }
});
