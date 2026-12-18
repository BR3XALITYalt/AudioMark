import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { webcrypto } from 'node:crypto';
import { embedImageWatermark, detectImageWatermark, debugImageWatermarkDecode } from '../imageWatermark.js';
import { embedLegacyImageWatermarkV3 } from '../legacyImageWatermarkV3.js';

if (!globalThis.crypto?.subtle) globalThis.crypto = webcrypto;

const SOURCE_WIDTH = 674;
const SOURCE_HEIGHT = 1536;
const TARGET_WIDTH = 224;
const TARGET_HEIGHT = 512;
const MESSAGE = 'LVONDABEAT';
const KEY = '2323';

function makeTestImage(width = SOURCE_WIDTH, height = SOURCE_HEIGHT) {
  const pixels = new Uint8ClampedArray(width * height * 4);
  let state = 0x12345678;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      const noise = ((state >>> 24) - 128) * 0.20;
      const value = Math.max(28, Math.min(226,
        116 + 34 * Math.sin(x * 0.011) + 29 * Math.cos(y * 0.006) +
        18 * Math.sin((x + y) * 0.004) + noise));
      const offset = (y * width + x) * 4;
      pixels[offset] = value;
      pixels[offset + 1] = Math.max(0, Math.min(255, value + 5 * Math.sin(y * 0.003)));
      pixels[offset + 2] = Math.max(0, Math.min(255, value - 6 * Math.cos(x * 0.003)));
      pixels[offset + 3] = 255;
    }
  }
  return pixels;
}


function makeSolidImage(width, height, value) {
  const pixels = new Uint8ClampedArray(width * height * 4);
  for (let offset = 0; offset < pixels.length; offset += 4) {
    pixels[offset] = value;
    pixels[offset + 1] = value;
    pixels[offset + 2] = value;
    pixels[offset + 3] = 255;
  }
  return pixels;
}

function runPython(script, pixels, width, height) {
  const result = spawnSync('python3', ['-c', script, String(width), String(height)], {
    input: Buffer.from(pixels.buffer, pixels.byteOffset, pixels.byteLength),
    maxBuffer: 32 * 1024 * 1024
  });
  if (result.status !== 0) {
    throw new Error('Pillow pipeline failed: ' + result.stderr.toString());
  }
  return new Uint8ClampedArray(result.stdout.buffer.slice(
    result.stdout.byteOffset,
    result.stdout.byteOffset + result.stdout.byteLength
  ));
}

const androidJpegPipeline = `
import sys, io
from PIL import Image
w, h = map(int, sys.argv[1:3])
raw = sys.stdin.buffer.read()
im = Image.frombytes('RGBA', (w, h), raw).convert('RGB')
im = im.resize((224, 512), Image.Resampling.BILINEAR)
buf = io.BytesIO()
im.save(buf, format='JPEG', quality=85, subsampling=2, optimize=False)
result = Image.open(io.BytesIO(buf.getvalue())).convert('RGBA')
sys.stdout.buffer.write(result.tobytes())
`;

const screenshotPipeline = `
import sys
from PIL import Image, ImageDraw
w, h = map(int, sys.argv[1:3])
raw = sys.stdin.buffer.read()
media = Image.frombytes('RGBA', (w, h), raw).convert('RGB')
media = media.resize((475, 1085), Image.Resampling.BILINEAR)
screen = Image.new('RGB', (674, 1536), (22, 24, 28))
d = ImageDraw.Draw(screen)
d.rectangle((0, 0, 673, 120), fill=(34, 36, 42))
d.rectangle((0, 1420, 673, 1535), fill=(28, 30, 36))
screen.paste(media, (99, 220))
sys.stdout.buffer.write(screen.convert('RGBA').tobytes())
`;

async function makeEncoded() {
  return embedImageWatermark({
    pixels: makeTestImage(),
    width: SOURCE_WIDTH,
    height: SOURCE_HEIGHT,
    message: MESSAGE,
    key: KEY
  });
}

test('keeps the multi-scale watermark visually subtle', async () => {
  const original = makeTestImage();
  const encoded = await embedImageWatermark({
    pixels: original,
    width: SOURCE_WIDTH,
    height: SOURCE_HEIGHT,
    message: MESSAGE,
    key: KEY
  });

  let maxChannelDelta = 0;
  let squaredError = 0;
  let samples = 0;
  for (let i = 0; i < original.length; i++) {
    if ((i & 3) === 3) continue;
    const delta = encoded.pixels[i] - original[i];
    maxChannelDelta = Math.max(maxChannelDelta, Math.abs(delta));
    squaredError += delta * delta;
    samples++;
  }

  const mse = squaredError / samples;
  const psnr = 10 * Math.log10((255 * 255) / Math.max(mse, 1e-12));
  assert.ok(maxChannelDelta <= 4, 'maximum channel change was ' + maxChannelDelta);
  assert.ok(psnr >= 47, 'PSNR was ' + psnr.toFixed(2) + ' dB');
  assert.deepEqual(encoded.layers.map(layer => layer.scale), ['1x1', '2x2', '4x4']);
  assert.ok(encoded.layers[0].strength > encoded.layers[1].strength);
  assert.ok(encoded.layers[1].strength > encoded.layers[2].strength);
});

test('multi-scale carrier decodes the untouched source image', async () => {
  const encoded = await makeEncoded();
  const result = await detectImageWatermark({
    pixels: encoded.pixels,
    width: SOURCE_WIDTH,
    height: SOURCE_HEIGHT,
    key: KEY,
    searchScreenshot: false
  });
  if (!result.detected) {
    console.log("V7_DIRECT_DIAG", JSON.stringify(await debugImageWatermarkDecode({
      pixels: encoded.pixels,
      width: SOURCE_WIDTH,
      height: SOURCE_HEIGHT,
      key: KEY
    })));
  }
  assert.equal(result.detected, true);
  assert.equal(result.message, MESSAGE);
});


test('decodes saturated black and white artwork without clipping away carrier polarity', async () => {
  for (const background of [0, 255]) {
    const original = makeSolidImage(SOURCE_WIDTH, SOURCE_HEIGHT, background);
    const message = background === 0 ? 'BLACKTEST' : 'WHITETEST';
    const encoded = await embedImageWatermark({
      pixels: original,
      width: SOURCE_WIDTH,
      height: SOURCE_HEIGHT,
      message,
      key: KEY
    });

    let maximumDelta = 0;
    for (let i = 0; i < original.length; i += 4) {
      for (let channel = 0; channel < 3; channel++) {
        maximumDelta = Math.max(
          maximumDelta,
          Math.abs(encoded.pixels[i + channel] - original[i + channel])
        );
      }
    }
    assert.ok(maximumDelta <= 4, 'saturated image changed by ' + maximumDelta);

    const result = await detectImageWatermark({
      pixels: encoded.pixels,
      width: SOURCE_WIDTH,
      height: SOURCE_HEIGHT,
      key: KEY,
      searchScreenshot: false
    });
    assert.equal(result.detected, true, result.reason);
    assert.equal(result.message, message);
    assert.equal(result.formatVersion, 7);
  }
});

test('survives BitChat Android downscale to 224x512 and JPEG quality 85', async () => {
  const encoded = await makeEncoded();
  const transmitted = runPython(androidJpegPipeline, encoded.pixels, SOURCE_WIDTH, SOURCE_HEIGHT);
  assert.equal(transmitted.length, TARGET_WIDTH * TARGET_HEIGHT * 4);
  const result = await detectImageWatermark({
    pixels: transmitted,
    width: TARGET_WIDTH,
    height: TARGET_HEIGHT,
    key: KEY,
    searchScreenshot: false
  });
  assert.equal(result.detected, true, result.reason);
  assert.equal(result.message, MESSAGE);
});

test('survives BitChat display upscaling and a full chat screenshot', async () => {
  const encoded = await makeEncoded();
  const transmitted = runPython(androidJpegPipeline, encoded.pixels, SOURCE_WIDTH, SOURCE_HEIGHT);
  const screenshot = runPython(screenshotPipeline, transmitted, TARGET_WIDTH, TARGET_HEIGHT);
  const result = await detectImageWatermark({
    pixels: screenshot,
    width: 674,
    height: 1536,
    key: KEY,
    searchScreenshot: true
  });
  assert.equal(result.detected, true, result.reason);
  assert.equal(result.message, MESSAGE);
  assert.ok(result.screenshotCrop);
});

test('recovers after a 90-degree rotation', async () => {
  const encoded = await makeEncoded();
  const rotated = runPython(`
import sys
from PIL import Image
w, h = map(int, sys.argv[1:3])
raw = sys.stdin.buffer.read()
im = Image.frombytes('RGBA', (w, h), raw)
im = im.transpose(Image.Transpose.ROTATE_90)
sys.stdout.buffer.write(im.tobytes())
`, encoded.pixels, SOURCE_WIDTH, SOURCE_HEIGHT);

  const result = await detectImageWatermark({
    pixels: rotated,
    width: SOURCE_HEIGHT,
    height: SOURCE_WIDTH,
    key: KEY,
    searchScreenshot: true
  });
  assert.equal(result.detected, true, result.reason);
  assert.equal(result.message, MESSAGE);
  assert.ok(result.registration);
  assert.ok(Math.abs(Math.abs(result.registration.rotationDegrees) - 90) < 8);
});

test('recovers after horizontal mirroring', async () => {
  const encoded = await makeEncoded();
  const mirrored = runPython(`
import sys
from PIL import Image
w, h = map(int, sys.argv[1:3])
raw = sys.stdin.buffer.read()
im = Image.frombytes('RGBA', (w, h), raw)
im = im.transpose(Image.Transpose.FLIP_LEFT_RIGHT)
sys.stdout.buffer.write(im.tobytes())
`, encoded.pixels, SOURCE_WIDTH, SOURCE_HEIGHT);

  const result = await detectImageWatermark({
    pixels: mirrored,
    width: SOURCE_WIDTH,
    height: SOURCE_HEIGHT,
    key: KEY,
    searchScreenshot: true
  });
  assert.equal(result.detected, true, result.reason);
  assert.equal(result.message, MESSAGE);
  assert.equal(result.registration?.mirrored, true);
});

test('recovers after uniform scaling and horizontal offset', async () => {
  const encoded = await makeEncoded();
  const scaled = runPython(`
import sys
from PIL import Image
w, h = map(int, sys.argv[1:3])
raw = sys.stdin.buffer.read()
im = Image.frombytes('RGBA', (w, h), raw).convert('RGB')
target = im.resize((600, 1368), Image.Resampling.BILINEAR)
canvas = Image.new('RGB', (674, 1536), (24, 24, 24))
canvas.paste(target, (38, 84))
sys.stdout.buffer.write(canvas.convert('RGBA').tobytes())
`, encoded.pixels, SOURCE_WIDTH, SOURCE_HEIGHT);

  const result = await detectImageWatermark({
    pixels: scaled,
    width: 674,
    height: 1536,
    key: KEY,
    searchScreenshot: true
  });
  assert.equal(result.detected, true, result.reason);
  assert.equal(result.message, MESSAGE);
  assert.ok(result.registration);
});

test('decodes legacy v3 images directly without screenshot scanning', async () => {
  // The old Sierpiński carrier needs larger blocks than the newer pixel format.
  const legacy = await embedLegacyImageWatermarkV3({
    pixels: makeTestImage(SOURCE_WIDTH, SOURCE_HEIGHT),
    width: SOURCE_WIDTH,
    height: SOURCE_HEIGHT,
    message: 'OLDTEST',
    key: KEY
  });
  const result = await detectImageWatermark({
    pixels: legacy.pixels,
    width: legacy.width,
    height: legacy.height,
    key: KEY,
    searchScreenshot: false
  });
  assert.equal(result.detected, true, result.reason);
  assert.equal(result.message, 'OLDTEST');
  assert.equal(result.formatVersion, 3);
});

test('rejects an incorrect passphrase', async () => {
  const encoded = await makeEncoded();
  const result = await detectImageWatermark({
    pixels: encoded.pixels,
    width: SOURCE_WIDTH,
    height: SOURCE_HEIGHT,
    key: 'incorrect-passphrase',
    searchScreenshot: false
  });
  assert.equal(result.detected, false);
});

test('rejects image watermark messages longer than carrier capacity', async () => {
  await assert.rejects(() => embedImageWatermark({
    pixels: makeTestImage(224, 512),
    width: 224,
    height: 512,
    message: 'THIS MESSAGE IS TOO LONG',
    key: KEY
  }), /limited to 12/);
});
