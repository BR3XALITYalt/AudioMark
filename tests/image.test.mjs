import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";

import {
  embedImageWatermark,
  detectImageWatermark
} from "../imageWatermark.js";

if (!globalThis.crypto?.subtle) {
  Object.defineProperty(globalThis, "crypto", { value: webcrypto });
}

function makeImage(width, height) {
  const pixels = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < pixels.length; i += 4) {
    pixels[i] = 80;
    pixels[i + 1] = 130;
    pixels[i + 2] = 190;
    pixels[i + 3] = 255;
  }
  return pixels;
}

test("embeds and detects a keyed image watermark", async () => {
  const width = 640;
  const height = 480;
  const message = "LVONDABEAT";
  const key = "2323";
  const pixels = makeImage(width, height);

  const encoded = await embedImageWatermark({
    pixels, width, height, message, key
  });
  const detected = await detectImageWatermark({
    pixels: encoded.pixels, width, height, key
  });

  assert.equal(detected.detected, true);
  assert.equal(detected.message, message);
  assert.equal(detected.copies, 3);
  assert.deepEqual(
    Array.from(encoded.pixels).filter((_, index) => index % 4 === 3),
    Array.from(pixels).filter((_, index) => index % 4 === 3)
  );
});

test("does not detect an image watermark with the wrong passphrase", async () => {
  const width = 640;
  const height = 480;
  const encoded = await embedImageWatermark({
    pixels: makeImage(width, height),
    width,
    height,
    message: "BR3XALITY",
    key: "correct key"
  });

  const detected = await detectImageWatermark({
    pixels: encoded.pixels,
    width,
    height,
    key: "wrong key"
  });

  assert.equal(detected.detected, false);
});

test("rejects images that do not have enough pixel capacity", async () => {
  await assert.rejects(
    embedImageWatermark({
      pixels: makeImage(8, 8),
      width: 8,
      height: 8,
      message: "too much data",
      key: "test key"
    }),
    /too small/
  );
});
