import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";
import {
  embedImageWatermark,
  detectImageWatermark
} from "../imageWatermark.js";

if (!globalThis.crypto?.subtle) {
  globalThis.crypto = webcrypto;
}

const WIDTH = 475;
const HEIGHT = 1085;
const MESSAGE = "LVONDABEAT";
const KEY = "2323";

function makeTestImage(width = WIDTH, height = HEIGHT) {
  const pixels = new Uint8ClampedArray(width * height * 4);
  let state = 0x12345678;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      const noise = (state >>> 24) - 128;
      const wave =
        116 +
        34 * Math.sin(x * 0.025) +
        29 * Math.cos(y * 0.018) +
        18 * Math.sin((x + y) * 0.012);
      const value = Math.max(24, Math.min(232, wave + noise * 0.13));
      const offset = (y * width + x) * 4;
      pixels[offset] = value;
      pixels[offset + 1] = Math.max(0, Math.min(255, value + 5 * Math.sin(y * 0.01)));
      pixels[offset + 2] = Math.max(0, Math.min(255, value - 6 * Math.cos(x * 0.01)));
      pixels[offset + 3] = 255;
    }
  }

  return pixels;
}

function resizeBilinear(source, sourceWidth, sourceHeight, targetWidth, targetHeight) {
  const target = new Uint8ClampedArray(targetWidth * targetHeight * 4);

  for (let y = 0; y < targetHeight; y++) {
    const sourceY = Math.max(0, Math.min(
      sourceHeight - 1,
      (y + 0.5) * sourceHeight / targetHeight - 0.5
    ));
    const y0 = Math.floor(sourceY);
    const y1 = Math.min(sourceHeight - 1, y0 + 1);
    const fy = sourceY - y0;

    for (let x = 0; x < targetWidth; x++) {
      const sourceX = Math.max(0, Math.min(
        sourceWidth - 1,
        (x + 0.5) * sourceWidth / targetWidth - 0.5
      ));
      const x0 = Math.floor(sourceX);
      const x1 = Math.min(sourceWidth - 1, x0 + 1);
      const fx = sourceX - x0;

      const targetOffset = (y * targetWidth + x) * 4;
      const a = (y0 * sourceWidth + x0) * 4;
      const b = (y0 * sourceWidth + x1) * 4;
      const c = (y1 * sourceWidth + x0) * 4;
      const d = (y1 * sourceWidth + x1) * 4;

      for (let channel = 0; channel < 4; channel++) {
        const top = source[a + channel] * (1 - fx) + source[b + channel] * fx;
        const bottom = source[c + channel] * (1 - fx) + source[d + channel] * fx;
        target[targetOffset + channel] = top * (1 - fy) + bottom * fy;
      }
    }
  }

  return target;
}

async function makeWatermarkedImage() {
  const pixels = makeTestImage();
  return embedImageWatermark({
    pixels,
    width: WIDTH,
    height: HEIGHT,
    message: MESSAGE,
    key: KEY
  });
}

test("detects a watermark in the untouched exported pixels", async () => {
  const encoded = await makeWatermarkedImage();
  const result = await detectImageWatermark({
    pixels: encoded.pixels,
    width: WIDTH,
    height: HEIGHT,
    key: KEY
  });

  assert.equal(result.detected, true);
  assert.equal(result.message, MESSAGE);
});

test("detects a watermark after BitChat-sized image downscaling", async () => {
  const encoded = await makeWatermarkedImage();
  const width = 335;
  const height = 765;
  const resized = resizeBilinear(encoded.pixels, WIDTH, HEIGHT, width, height);
  const result = await detectImageWatermark({
    pixels: resized,
    width,
    height,
    key: KEY
  });

  assert.equal(result.detected, true);
  assert.equal(result.message, MESSAGE);
});

test("detects a watermark after a 50 percent resize", async () => {
  const encoded = await makeWatermarkedImage();
  const width = 238;
  const height = 543;
  const resized = resizeBilinear(encoded.pixels, WIDTH, HEIGHT, width, height);
  const result = await detectImageWatermark({
    pixels: resized,
    width,
    height,
    key: KEY
  });

  assert.equal(result.detected, true);
  assert.equal(result.message, MESSAGE);
});

test("does not accept a watermark with the wrong passphrase", async () => {
  const encoded = await makeWatermarkedImage();
  const result = await detectImageWatermark({
    pixels: encoded.pixels,
    width: WIDTH,
    height: HEIGHT,
    key: "different-key"
  });

  assert.equal(result.detected, false);
});
