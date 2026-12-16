import { embedWatermark, detectWatermark } from "./watermark.js";
import { encodePcm24Wav } from "./wav.js";

const $ = (id) => document.getElementById(id);

const encodeFile = $("encode-file");
const messageInput = $("watermark-message");
const keyInput = $("watermark-key");
const strengthInput = $("strength");
const strengthValue = $("strength-value");
const encodeButton = $("encode-button");
const encodeStatus = $("encode-status");
const encodeProgress = $("encode-progress");
const encodeDownload = $("encode-download");
const outputAudio = $("output-audio");

const detectFile = $("detect-file");
const detectKey = $("detect-key");
const detectButton = $("detect-button");
const detectStatus = $("detect-status");
const detectProgress = $("detect-progress");

const MAX_FILE_BYTES = 250 * 1024 * 1024;
let currentOutputUrl = null;

function setStatus(element, message, state = "") {
  element.textContent = message;
  element.dataset.state = state;
}

function setProgress(element, value) {
  element.value = Math.max(0, Math.min(100, value * 100));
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

function formatDuration(seconds) {
  const minutes = Math.floor(seconds / 60);
  const remaining = Math.floor(seconds % 60);
  return minutes + ":" + String(remaining).padStart(2, "0");
}

function baseName(filename) {
  return filename.replace(/\.[^.]+$/, "") || "audio";
}

strengthInput.addEventListener("input", () => {
  strengthValue.textContent = Number(strengthInput.value).toFixed(3);
});

function updateMessageEstimate() {
  const length = messageInput.value.length;
  const count = length + " / 32 characters";

  if (length === 0) {
    $("message-count").textContent = count;
    return;
  }

  const packetBits = (8 + length) * 8;
  const minimumSeconds = packetBits * 512 / 11025;
  $("message-count").textContent =
    count + " · about " + minimumSeconds.toFixed(1) + " seconds minimum";
}

messageInput.addEventListener("input", updateMessageEstimate);
updateMessageEstimate();

encodeButton.addEventListener("click", async () => {
  encodeButton.disabled = true;
  encodeDownload.hidden = true;
  outputAudio.hidden = true;
  setProgress(encodeProgress, 0);

  try {
    const file = encodeFile.files[0];
    const key = keyInput.value;
    const message = messageInput.value;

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
    setStatus(detectStatus, "Decoding audio with the browser's native audio decoder…");
    const audio = await decodeAudioFile(detectFile.files[0]);

    setStatus(detectStatus, "Searching for a keyed AudioMark signature…");
    const result = await detectWatermark({
      ...audio,
      key: detectKey.value,
      onProgress: (value) => setProgress(detectProgress, value)
    });

    if (result.detected) {
      setStatus(
        detectStatus,
        "Watermark detected: " + result.message +
        " · " + result.repeats + " packet copies examined.",
        "success"
      );
    } else {
      setStatus(detectStatus, result.reason, "error");
    }
  } catch (error) {
    setStatus(detectStatus, error.message || String(error), "error");
  } finally {
    detectButton.disabled = false;
  }
});

encodeFile.addEventListener("change", () => {
  const file = encodeFile.files[0];
  $("encode-file-name").textContent = file
    ? file.name + " · " + (file.size / (1024 * 1024)).toFixed(1) + " MB"
    : "No file selected";
});

detectFile.addEventListener("change", () => {
  const file = detectFile.files[0];
  $("detect-file-name").textContent = file
    ? file.name + " · " + (file.size / (1024 * 1024)).toFixed(1) + " MB"
    : "No file selected";
});
