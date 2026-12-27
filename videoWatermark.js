import { embedWatermark, detectWatermark } from "./watermark.js";
import { embedImageWatermark, detectImageWatermark } from "./imageWatermark.js";

// Video frames use the image carrier with a longer forensic message:
// "<original message>|<HH:MM:SS.mmm>". Every frame gets its own timestamp.
export const VIDEO_MESSAGE_BYTES = 64;
const VIDEO_MAX_MESSAGE_BYTES = 64;
const MAX_AUDIO_MESSAGE_BYTES = 32;
// Lossy WebM encodes erase the subtle image carrier. Boost the frame
// carrier so each timestamped bit survives VP8/VP9 compression.
const VIDEO_STRENGTH_SCALE = 4;
const VIDEO_MAX_DELTA = 16;

export function formatVideoTimestamp(seconds) {
  const safe = Math.max(0, Number(seconds) || 0);
  const totalMs = Math.round(safe * 1000);
  const ms = totalMs % 1000;
  const totalSeconds = Math.floor(totalMs / 1000);
  const s = totalSeconds % 60;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const m = totalMinutes % 60;
  const h = Math.floor(totalMinutes / 60);
  return String(h).padStart(2, "0") + ":" +
    String(m).padStart(2, "0") + ":" +
    String(s).padStart(2, "0") + "." +
    String(ms).padStart(3, "0");
}

export function parseVideoTimestamp(text) {
  const match = /^(\d{2,}):(\d{2}):(\d{2})\.(\d{3})$/.exec(text);
  if (!match) return null;
  const h = Number(match[1]);
  const m = Number(match[2]);
  const s = Number(match[3]);
  const ms = Number(match[4]);
  if (m > 59 || s > 59) return null;
  return h * 3600 + m * 60 + s + ms / 1000;
}

export function buildFrameMessage(message, timestamp) {
  if (typeof message !== "string" || message.length < 1) {
    throw new Error("Enter a watermark message.");
  }
  if (/\|/.test(message)) {
    throw new Error("The video watermark message cannot contain the | character.");
  }
  for (let i = 0; i < message.length; i++) {
    const code = message.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) {
      throw new Error("Use printable ASCII only (characters 32 through 126).");
    }
  }
  const payload = message + "|" + formatVideoTimestamp(timestamp);
  if (payload.length > VIDEO_MESSAGE_BYTES) {
    throw new Error(
      "Video frame messages are limited to " + VIDEO_MESSAGE_BYTES +
      " printable ASCII characters including the timestamp."
    );
  }
  return payload;
}

export function parseFrameMessage(payload) {
  if (typeof payload !== "string") return null;
  const separator = payload.lastIndexOf("|");
  if (separator <= 0) return null;
  const message = payload.slice(0, separator);
  const stamp = payload.slice(separator + 1);
  const timestamp = parseVideoTimestamp(stamp);
  if (timestamp === null) return null;
  return { message, timestamp, timestampText: stamp, payload };
}

function frameList(frames) {
  if (!Array.isArray(frames) || frames.length === 0) {
    throw new Error("The selected video contains no frames.");
  }
  return frames;
}

function frameTimestamp(frame, index, fps) {
  if (typeof frame.timestamp === "number") return frame.timestamp;
  return fps > 0 ? index / fps : index;
}

export async function embedVideoFrame({
  pixels, width, height, message, timestamp, key
}) {
  const payload = buildFrameMessage(message, timestamp);
  const result = await embedImageWatermark({
    pixels,
    width,
    height,
    message: payload,
    key,
    maxMessageBytes: VIDEO_MAX_MESSAGE_BYTES,
    strengthScale: VIDEO_STRENGTH_SCALE,
    maxDelta: VIDEO_MAX_DELTA,
    signed: true
  });
  return {
    ...result,
    payload,
    timestamp,
    timestampText: formatVideoTimestamp(timestamp),
    videoMessage: message
  };
}

export async function detectVideoFrame({
  pixels, width, height, key, searchScreenshot = false
}) {
  const result = await detectImageWatermark({
    pixels, width, height, key, searchScreenshot
  });
  if (!result.detected) return result;
  const parsed = parseFrameMessage(result.message);
  if (!parsed) return result;
  return {
    ...result,
    payload: parsed.payload,
    message: parsed.message,
    timestamp: parsed.timestamp,
    timestampText: parsed.timestampText
  };
}

// Pure frame/audio pipeline used by automated tests and by the browser app.
// Each frame must contain { pixels, width, height, timestamp? }. Optional
// audio is { channels, sampleRate } and is watermarked with the audio carrier.
export async function embedVideoTrack({
  frames, audio = null, message, key, fps = 30, onProgress = () => {}
}) {
  const list = frameList(frames);
  if (!key || key.length < 4) {
    throw new Error("Use a passphrase of at least four characters.");
  }
  const audioMessage = message.slice(0, MAX_AUDIO_MESSAGE_BYTES);
  const frameResults = [];

  for (let i = 0; i < list.length; i++) {
    const frame = list[i];
    const timestamp = frameTimestamp(frame, i, fps);
    const result = await embedVideoFrame({
      pixels: frame.pixels,
      width: frame.width,
      height: frame.height,
      message,
      timestamp,
      key
    });
    frameResults.push({
      pixels: result.pixels,
      width: result.width,
      height: result.height,
      timestamp,
      payload: result.payload,
      carriersEmbedded: result.carriersEmbedded
    });
    onProgress((i + 1) / (list.length + (audio ? 1 : 0)));
    await new Promise(resolve => setTimeout(resolve, 0));
  }

  let audioResult = null;
  if (audio) {
    audioResult = await embedWatermark({
      channels: audio.channels,
      sampleRate: audio.sampleRate,
      message: audioMessage,
      key,
      strength: audio.strength,
      onProgress: (value) => onProgress((list.length + value) / (list.length + 1))
    });
  }

  return {
    frames: frameResults,
    audio: audioResult,
    message,
    frameCount: frameResults.length
  };
}

export async function detectVideoTrack({
  frames, audio = null, key, onProgress = () => {}
}) {
  const list = frameList(frames);
  if (!key || key.length < 4) {
    throw new Error("Enter the same passphrase used during encoding.");
  }
  const matches = [];
  const frameResults = [];

  for (let i = 0; i < list.length; i++) {
    const frame = list[i];
    const result = await detectVideoFrame({
      pixels: frame.pixels,
      width: frame.width,
      height: frame.height,
      key
    });
    frameResults.push({
      frameIndex: i,
      requestedTimestamp: frame.timestamp ?? null,
      ...result
    });
    if (result.detected) {
      matches.push({
        frameIndex: i,
        message: result.message,
        timestamp: result.timestamp,
        timestampText: result.timestampText,
        payload: result.payload
      });
    }
    onProgress((i + 1) / (list.length + (audio ? 1 : 0)));
    await new Promise(resolve => setTimeout(resolve, 0));
  }

  let audioResult = null;
  if (audio) {
    audioResult = await detectWatermark({
      channels: audio.channels,
      sampleRate: audio.sampleRate,
      key,
      onProgress: (value) => onProgress((list.length + value) / (list.length + 1))
    });
  }

  return {
    detected: matches.length > 0 || Boolean(audioResult && audioResult.detected),
    matches,
    frameCount: list.length,
    framesDecoded: matches.length,
    frames: frameResults,
    audio: audioResult
  };
}
