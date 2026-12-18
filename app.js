import { embedWatermark, detectWatermark } from "./watermark.js";
import { embedImageWatermark, detectImageWatermark } from "./imageWatermark.js";
import { encodePcm24Wav } from "./wav.js";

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
  throw new Error("Choose a supported audio or image file.");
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
  const limit = isImage ? 12 : 32;
  const suffix = isImage ? " · multi-scale image limit" : "";
  $( "message-count" ).textContent = length + " / " + limit + " characters" + suffix;
  if (isImage && length > limit) {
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

encodeButton.addEventListener("click", async () => {
  encodeButton.disabled = true;
  encodeDownload.hidden = true;
  outputAudio.hidden = true;
  outputImage.hidden = true;
  setProgress(encodeProgress, 0);

  try {
    const file = mediaFile.files[0];
    const kind = mediaKind(file);
    const key = keyInput.value;
    const message = messageInput.value;

    if (kind === "audio") {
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
      encodeDownload.download = baseName(file.name) + ".audiomark.wav";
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
      encodeDownload.download = baseName(file.name) + ".audiomark." + extension;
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
    if (kind === "audio") {
      setStatus(detectStatus, "Decoding audio with the browser's native audio decoder…");
      const audio = await decodeAudioFile(file);

      setStatus(detectStatus, "Searching for a keyed AudioMark signature…");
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
