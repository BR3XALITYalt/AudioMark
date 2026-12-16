import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";

import { embedWatermark, detectWatermark } from "../watermark.js";
import { encodePcm24Wav } from "../wav.js";

if (!globalThis.crypto?.subtle) {
  Object.defineProperty(globalThis, "crypto", { value: webcrypto });
}

const SAMPLE_RATE = 44100;
const CHIPS_PER_BIT = 256;
const BLOCK_SECONDS = CHIPS_PER_BIT / 11025;

function makeFixture(durationSeconds) {
  const frameCount = Math.floor(SAMPLE_RATE * durationSeconds);
  const samples = new Float32Array(frameCount);
  let state = 0x12345678;

  for (let i = 0; i < frameCount; i++) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    const noise = ((state >>> 0) / 0xffffffff) * 2 - 1;
    const time = i / SAMPLE_RATE;

    samples[i] =
      0.12 * Math.sin(2 * Math.PI * 170 * time) +
      0.045 * Math.sin(2 * Math.PI * 1750 * time) +
      0.025 * Math.sin(2 * Math.PI * 3300 * time) +
      0.012 * noise;
  }

  return { channels: [samples], sampleRate: SAMPLE_RATE };
}

test("embeds and blindly detects a printable ASCII message", async () => {
  const message = "BR3XALITY LVONDABEAT";
  const packetBits = (8 + message.length) * 8;
  const source = makeFixture(BLOCK_SECONDS * packetBits * 8.2);
  const key = "test passphrase 2026";

  const encoded = await embedWatermark({
    ...source,
    message,
    key,
    strength: 0.03
  });

  const detected = await detectWatermark({
    channels: encoded.channels,
    sampleRate: encoded.sampleRate,
    key
  });

  assert.equal(detected.detected, true, detected.reason);
  assert.equal(detected.message, message);
  assert.ok(detected.repeats >= 8);
});

test("does not report a watermark with the wrong passphrase", async () => {
  const message = "AUDIO MARK TEST";
  const packetBits = (8 + message.length) * 8;
  const source = makeFixture(BLOCK_SECONDS * packetBits * 8.2);
  const encoded = await embedWatermark({
    ...source,
    message,
    key: "correct passphrase",
    strength: 0.03
  });

  const detected = await detectWatermark({
    channels: encoded.channels,
    sampleRate: encoded.sampleRate,
    key: "incorrect passphrase"
  });

  assert.equal(detected.detected, false);
});

test("writes a valid 24-bit PCM WAV header", async () => {
  const audio = encodePcm24Wav(
    [new Float32Array([0, 0.25, -0.25, 0.5])],
    44100
  );
  const bytes = new Uint8Array(await audio.arrayBuffer());
  const view = new DataView(bytes.buffer);

  assert.equal(String.fromCharCode(...bytes.slice(0, 4)), "RIFF");
  assert.equal(String.fromCharCode(...bytes.slice(8, 12)), "WAVE");
  assert.equal(view.getUint16(34, true), 24);
  assert.equal(view.getUint32(40, true), 12);
});


test("short ASCII messages fit in shorter clips", async () => {
  const message = "BR3X";
  const packetBits = (8 + message.length) * 8;
  const minimumSeconds = BLOCK_SECONDS * packetBits;
  const source = makeFixture(minimumSeconds + 0.1);

  const encoded = await embedWatermark({
    ...source,
    message,
    key: "short clip test key",
    strength: 0.03
  });

  assert.equal(encoded.repeats, 1);
  assert.ok(source.channels[0].length / SAMPLE_RATE < 14.9);
  assert.equal(encoded.message, message);
});


test("detects the default-strength watermark on a music-like signal", async () => {
  const message = "Property Of blablabla";
  const packetBits = (8 + message.length) * 8;
  const source = makeFixture(BLOCK_SECONDS * packetBits * 12.5);
  const key = "==-[p;";

  const encoded = await embedWatermark({
    ...source,
    message,
    key,
    strength: 0.018
  });

  const detected = await detectWatermark({
    channels: encoded.channels,
    sampleRate: encoded.sampleRate,
    key
  });

  assert.equal(detected.detected, true, detected.reason);
  assert.equal(detected.message, message);
});


test("detects a numeric passphrase when enough packet repeats are present", async () => {
  const message = "Property Of blablabla";
  const packetBits = (8 + message.length) * 8;
  const source = makeFixture(BLOCK_SECONDS * packetBits * 12.5);
  const key = "2323";

  const encoded = await embedWatermark({
    ...source,
    message,
    key,
    strength: 0.018
  });

  const detected = await detectWatermark({
    channels: encoded.channels,
    sampleRate: encoded.sampleRate,
    key
  });

  assert.equal(detected.detected, true, detected.reason);
  assert.equal(detected.message, message);
  assert.ok(detected.repeats >= 12);
});


test("detects LVONDABEAT in a 12-second clip with numeric passphrase 2323", async () => {
  const message = "LVONDABEAT";
  const packetBits = (8 + message.length) * 8;
  const source = makeFixture(12);
  const key = "2323";

  const encoded = await embedWatermark({
    ...source,
    message,
    key,
    strength: 0.018
  });

  assert.equal(encoded.repeats, 3);

  const detected = await detectWatermark({
    channels: encoded.channels,
    sampleRate: encoded.sampleRate,
    key
  });

  assert.equal(detected.detected, true, detected.reason);
  assert.equal(detected.message, message);
  assert.equal(detected.repeats, 3);
});
