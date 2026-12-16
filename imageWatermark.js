import {
  embedImageSyncMarkers,
  registerImageFromSyncMarkers
} from "./imageRegistration.js";

const MAX_MESSAGE_BYTES = 12;
const MAGIC = [0x41, 0x4d, 0x49, 0x4d];
const VERSION = 5;
const LEGACY_VERSION = 4;
const MAX_PACKET_BITS = (8 + MAX_MESSAGE_BYTES) * 8;
const CANONICAL_MAX_DIMENSION = 512;
const MIN_IMAGE_DIMENSION = 224;

const LAYERS = [
  { id: "pixel", size: 1, strength: 1.40, maxRepeats: 192, weight: 2 },
  { id: "block2", size: 2, strength: 1.00, maxRepeats: 48, weight: 1 },
  { id: "block4", size: 4, strength: 0.65, maxRepeats: 24, weight: 1 }
];

const EMBED_ORDER = ["block4", "block2", "pixel"];

function crc16(bytes) {
  let crc = 0xffff;
  for (const byte of bytes) {
    crc ^= byte << 8;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc & 0x8000)
        ? ((crc << 1) ^ 0x1021) & 0xffff
        : (crc << 1) & 0xffff;
    }
  }
  return crc;
}

function createPacket(message) {
  if (typeof message !== "string" || message.length < 1) {
    throw new Error("Enter a watermark message.");
  }
  if (message.length > MAX_MESSAGE_BYTES) {
    throw new Error("Image messages are limited to " + MAX_MESSAGE_BYTES + " printable ASCII characters.");
  }

  const payload = new Uint8Array(message.length);
  for (let i = 0; i < message.length; i++) {
    const code = message.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) {
      throw new Error("Use printable ASCII only (characters 32 through 126).");
    }
    payload[i] = code;
  }

  const packet = new Uint8Array(8 + payload.length);
  packet.set(MAGIC, 0);
  packet[4] = VERSION;
  packet[5] = payload.length;
  packet.set(payload, 6);
  const checksum = crc16(packet.slice(4, 6 + payload.length));
  packet[6 + payload.length] = checksum >>> 8;
  packet[7 + payload.length] = checksum & 0xff;
  return packet;
}

function toBits(packet) {
  const bits = new Uint8Array(packet.length * 8);
  for (let i = 0; i < packet.length; i++) {
    for (let bit = 0; bit < 8; bit++) {
      bits[i * 8 + bit] = (packet[i] >>> (7 - bit)) & 1;
    }
  }
  return bits;
}

function validateImage(pixels, width, height) {
  if (!(pixels instanceof Uint8Array || pixels instanceof Uint8ClampedArray) ||
      pixels.length !== width * height * 4) {
    throw new Error("The selected image does not contain usable pixel data.");
  }
  if (!Number.isInteger(width) || !Number.isInteger(height) ||
      width < MIN_IMAGE_DIMENSION || height < MIN_IMAGE_DIMENSION) {
    throw new Error("The image is too small for the multi-scale pixel carrier; minimum dimensions are 224 × 224 pixels.");
  }
}

function getCanonicalSize(width, height) {
  const scale = Math.min(1, CANONICAL_MAX_DIMENSION / Math.max(width, height));
  return {
    width: Math.max(1, Math.floor(width * scale)),
    height: Math.max(1, Math.floor(height * scale))
  };
}

function makeRandom(seedBytes) {
  const view = new DataView(seedBytes.buffer, seedBytes.byteOffset, seedBytes.byteLength);
  let state = view.getUint32(0, true) || 0x6d2b79f5;

  const next = () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state >>> 0;
  };

  return { next };
}

async function createLayerPlans(key, gridWidth, gridHeight) {
  if (!globalThis.crypto?.subtle) {
    throw new Error("Web Crypto is unavailable. Open AudioMark over HTTPS or localhost.");
  }

  const plans = {};
  for (const layer of LAYERS) {
    const columns = Math.floor(gridWidth / layer.size);
    const rows = Math.floor(gridHeight / layer.size);
    const cellCount = columns * rows;
    const repeats = Math.min(layer.maxRepeats, Math.floor(cellCount / MAX_PACKET_BITS));

    if (repeats < 3) {
      throw new Error("The image is too small for all three watermark scales. Use a larger image or a less extreme aspect ratio.");
    }

    const label = "AudioMark-Multiscale-Pixels-v4:" +
      layer.id + ":" + gridWidth + "x" + gridHeight;
    const material = new TextEncoder().encode(key + "\u0000" + label);
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", material));
    const random = makeRandom(digest);
    const order = Array.from({ length: cellCount }, (_, index) => index);

    for (let i = order.length - 1; i > 0; i--) {
      const j = random.next() % (i + 1);
      [order[i], order[j]] = [order[j], order[i]];
    }

    const carrierCount = MAX_PACKET_BITS * repeats;
    const positions = new Uint32Array(carrierCount);
    const polarities = new Int8Array(carrierCount);
    for (let i = 0; i < carrierCount; i++) {
      positions[i] = order[i];
      polarities[i] = (random.next() & 1) === 0 ? -1 : 1;
    }

    plans[layer.id] = {
      ...layer,
      columns,
      rows,
      repeats,
      positions,
      polarities
    };
  }
  return plans;
}

function sourceBounds(x, y, size, width, height, gridWidth, gridHeight, originX, originY, regionWidth, regionHeight) {
  const left = originX + Math.floor(x * regionWidth / gridWidth);
  const right = originX + Math.max(left - originX + 1, Math.floor((x + size) * regionWidth / gridWidth));
  const top = originY + Math.floor(y * regionHeight / gridHeight);
  const bottom = originY + Math.max(top - originY + 1, Math.floor((y + size) * regionHeight / gridHeight));

  return {
    x0: Math.max(0, left),
    x1: Math.min(width, right),
    y0: Math.max(0, top),
    y1: Math.min(height, bottom)
  };
}

function ditheredAdjustment(delta, x, y, size) {
  const magnitude = Math.abs(delta);
  const whole = Math.floor(magnitude);
  const fraction = magnitude - whole;
  let hash = Math.imul(x + 1, 0x9e3779b1) ^
    Math.imul(y + 1, 0x85ebca6b) ^
    Math.imul(size, 0xc2b2ae35);
  hash = Math.imul(hash ^ (hash >>> 16), 0x7feb352d);
  hash = Math.imul(hash ^ (hash >>> 15), 0x846ca68b);
  hash ^= hash >>> 16;
  const fractionalStep = (hash >>> 0) / 0x100000000 < fraction ? 1 : 0;
  return Math.sign(delta) * (whole + fractionalStep);
}

function applyBlock(pixels, width, height, gridWidth, gridHeight, originX, originY, regionWidth, regionHeight, x, y, size, delta) {
  const bounds = sourceBounds(
    x, y, size, width, height, gridWidth, gridHeight,
    originX, originY, regionWidth, regionHeight
  );

  for (let py = bounds.y0; py < bounds.y1; py++) {
    let offset = (py * width + bounds.x0) * 4;
    for (let px = bounds.x0; px < bounds.x1; px++, offset += 4) {
      if (pixels[offset + 3] === 0) continue;
      const adjustment = ditheredAdjustment(delta, px, py, size);
      if (adjustment === 0) continue;
      pixels[offset] = Math.max(0, Math.min(255, pixels[offset] + adjustment));
      pixels[offset + 1] = Math.max(0, Math.min(255, pixels[offset + 1] + adjustment));
      pixels[offset + 2] = Math.max(0, Math.min(255, pixels[offset + 2] + adjustment));
    }
  }
}

function luminanceAt(pixels, offset) {
  return 0.299 * pixels[offset] + 0.587 * pixels[offset + 1] + 0.114 * pixels[offset + 2];
}

function buildCanonicalLuma(pixels, width, height, gridWidth, gridHeight, originX = 0, originY = 0, regionWidth = width, regionHeight = height) {
  const luma = new Float32Array(gridWidth * gridHeight);

  for (let y = 0; y < gridHeight; y++) {
    const y0 = originY + Math.floor(y * regionHeight / gridHeight);
    const y1 = originY + Math.max(y0 - originY + 1, Math.floor((y + 1) * regionHeight / gridHeight));

    for (let x = 0; x < gridWidth; x++) {
      const x0 = originX + Math.floor(x * regionWidth / gridWidth);
      const x1 = originX + Math.max(x0 - originX + 1, Math.floor((x + 1) * regionWidth / gridWidth));
      let sum = 0;
      let count = 0;

      for (let py = y0; py < Math.min(height, y1); py++) {
        let offset = (py * width + x0) * 4;
        for (let px = x0; px < Math.min(width, x1); px++, offset += 4) {
          sum += luminanceAt(pixels, offset);
          count++;
        }
      }

      luma[y * gridWidth + x] = count ? sum / count : 0;
    }
  }
  return luma;
}

function buildIntegralImage(values, width, height) {
  const stride = width + 1;
  const integral = new Float64Array(stride * (height + 1));

  for (let y = 1; y <= height; y++) {
    let rowSum = 0;
    const sourceOffset = (y - 1) * width;
    const targetOffset = y * stride;
    const previousOffset = (y - 1) * stride;

    for (let x = 1; x <= width; x++) {
      rowSum += values[sourceOffset + x - 1];
      integral[targetOffset + x] = integral[previousOffset + x] + rowSum;
    }
  }
  return integral;
}

function rectangleSum(integral, stride, x0, y0, x1, y1) {
  return integral[y1 * stride + x1] - integral[y0 * stride + x1] -
    integral[y1 * stride + x0] + integral[y0 * stride + x0];
}

function localResidual(integral, gridWidth, gridHeight, x, y, size) {
  const stride = gridWidth + 1;
  const x0 = x;
  const y0 = y;
  const x1 = x + size;
  const y1 = y + size;
  const outerX0 = Math.max(0, x - size);
  const outerY0 = Math.max(0, y - size);
  const outerX1 = Math.min(gridWidth, x + size * 2);
  const outerY1 = Math.min(gridHeight, y + size * 2);

  const innerArea = (x1 - x0) * (y1 - y0);
  const outerArea = (outerX1 - outerX0) * (outerY1 - outerY0);
  const innerSum = rectangleSum(integral, stride, x0, y0, x1, y1);
  const ringArea = outerArea - innerArea;

  if (ringArea <= 0) return 0;
  const ringSum = rectangleSum(integral, stride, outerX0, outerY0, outerX1, outerY1) - innerSum;
  return innerSum / innerArea - ringSum / ringArea;
}

function applyLayer(output, width, height, gridWidth, gridHeight, plan, bits, originX = 0, originY = 0, regionWidth = width, regionHeight = height) {
  const carrierCount = bits.length * plan.repeats;

  for (let i = 0; i < carrierCount; i++) {
    const position = plan.positions[i];
    const x = (position % plan.columns) * plan.size;
    const y = Math.floor(position / plan.columns) * plan.size;
    const bit = bits[Math.floor(i / plan.repeats)] ? 1 : -1;
    const delta = bit * plan.polarities[i] * plan.strength;

    applyBlock(
      output, width, height, gridWidth, gridHeight,
      originX, originY, regionWidth, regionHeight,
      x, y, plan.size, delta
    );
  }
}

function readLayerScores(integral, gridWidth, gridHeight, plan, bitCount) {
  const sums = new Float64Array(bitCount);
  for (let i = 0; i < bitCount * plan.repeats; i++) {
    const position = plan.positions[i];
    const x = (position % plan.columns) * plan.size;
    const y = Math.floor(position / plan.columns) * plan.size;
    const residual = localResidual(integral, gridWidth, gridHeight, x, y, plan.size);
    sums[Math.floor(i / plan.repeats)] += residual * plan.polarities[i];
  }

  for (let bit = 0; bit < bitCount; bit++) sums[bit] /= plan.repeats;
  return sums;
}

function readBytes(bitReader, byteCount) {
  const bytes = new Uint8Array(byteCount);
  for (let bit = 0; bit < byteCount * 8; bit++) {
    if (bitReader(bit)) bytes[Math.floor(bit / 8)] |= 1 << (7 - (bit % 8));
  }
  return bytes;
}

function makeBitReaders(scoreSets) {
  const pixel = scoreSets.pixel;
  const block2 = scoreSets.block2;
  const block4 = scoreSets.block4;

  return [
    {
      name: "combined",
      read: (index) => {
        const p = pixel[index] >= 0;
        const middle = block2[index] >= 0;
        const coarse = block4[index] >= 0;
        const vote = (p ? 2 : -2) + (middle ? 1 : -1) + (coarse ? 1 : -1);
        return vote === 0 ? p : vote > 0;
      }
    },
    {
      name: "pixel",
      read: (index) => pixel[index] >= 0
    },
    {
      name: "2x2+4x4",
      read: (index) => block2[index] + block4[index] >= 0
    },
    {
      name: "2x2",
      read: (index) => block2[index] >= 0
    },
    {
      name: "4x4",
      read: (index) => block4[index] >= 0
    }
  ];
}

function parseHeader(bitReader) {
  const header = readBytes(bitReader, 6);
  if (!MAGIC.every((value, index) => header[index] === value) ||
      (header[4] !== VERSION && header[4] !== LEGACY_VERSION) || header[5] < 1 || header[5] > MAX_MESSAGE_BYTES) {
    return null;
  }
  return header[5];
}

function decodeFromScores(scoreSets) {
  for (const candidate of makeBitReaders(scoreSets)) {
    const messageLength = parseHeader(candidate.read);
    if (messageLength === null) continue;

    const packetLength = 8 + messageLength;
    const packet = readBytes(candidate.read, packetLength);
    const body = packet.slice(4, 6 + messageLength);
    const storedCrc = (packet[6 + messageLength] << 8) | packet[7 + messageLength];
    if (crc16(body) !== storedCrc) continue;

    let message = "";
    let valid = true;
    for (let i = 0; i < messageLength; i++) {
      const code = packet[6 + i];
      if (code < 0x20 || code > 0x7e) {
        valid = false;
        break;
      }
      message += String.fromCharCode(code);
    }
    if (valid) {
      return { message, layersUsed: candidate.name, packetLength };
    }
  }
  return null;
}

function hasValidHeader(scoreSets) {
  return makeBitReaders(scoreSets).some(candidate => parseHeader(candidate.read) !== null);
}

function measureRegion(pixels, width, height, originX, originY, regionWidth, regionHeight, plans, bitCount) {
  const size = getCanonicalSize(regionWidth, regionHeight);
  const luma = buildCanonicalLuma(
    pixels, width, height, size.width, size.height,
    originX, originY, regionWidth, regionHeight
  );
  const integral = buildIntegralImage(luma, size.width, size.height);
  const scores = {};

  for (const layer of LAYERS) {
    scores[layer.id] = readLayerScores(integral, size.width, size.height, plans[layer.id], bitCount);
  }

  return { scores, gridWidth: size.width, gridHeight: size.height };
}

async function getPlansForRegion(key, regionWidth, regionHeight, cache) {
  const size = getCanonicalSize(regionWidth, regionHeight);
  const cacheKey = size.width + "x" + size.height;
  if (!cache.has(cacheKey)) {
    cache.set(cacheKey, createLayerPlans(key, size.width, size.height));
  }
  return { size, plans: await cache.get(cacheKey) };
}

function noWatermark(reason = "No image watermark found. Check the selected image and passphrase.") {
  return { detected: false, reason };
}

async function decodeRegion(pixels, width, height, originX, originY, regionWidth, regionHeight, plans, quickHeader = false) {
  const measured = measureRegion(
    pixels, width, height, originX, originY,
    regionWidth, regionHeight, plans,
    quickHeader ? 6 * 8 : MAX_PACKET_BITS
  );

  if (quickHeader) {
    return hasValidHeader(measured.scores);
  }

  const decoded = decodeFromScores(measured.scores);
  if (!decoded) return null;

  return {
    detected: true,
    message: decoded.message,
    layersUsed: decoded.layersUsed,
    method: "keyed multi-scale pixel spread",
    copies: 3,
    layerCopies: {
      "1x1": plans.pixel.repeats,
      "2x2": plans.block2.repeats,
      "4x4": plans.block4.repeats
    },
    carriersChecked: decoded.packetLength * 8 *
      (plans.pixel.repeats + plans.block2.repeats + plans.block4.repeats)
  };
}

async function searchScreenshotRegion(pixels, width, height, key, cache) {
  // Chat screenshots add borders, padding and message-bubble chrome around
  // the preview. Their aspect ratio is therefore not the preview's ratio.
  // Search portrait previews by their own aspect ratio, independently of the
  // full screenshot dimensions.
  const previewAspectRatios = [
    0.5618, 0.438, 0.5625, 0.56, 0.565, 0.555, 0.57, 0.55,
    0.575, 0.545, 0.58, 0.535, 0.59, 0.52, 0.60, 0.50
  ];
  const widthFractions = [
    0.838, 0.705, 0.835, 0.84, 0.832, 0.845, 0.83, 0.85,
    0.825, 0.855, 0.82, 0.86, 0.81, 0.87, 0.80, 0.88, 0.90, 0.75
  ];

  for (const fraction of widthFractions) {
    const cropWidth = Math.round(width * fraction);
    if (cropWidth < MIN_IMAGE_DIMENSION || cropWidth > width) continue;
    const centeredX = Math.floor((width - cropWidth) / 2);
    const xOffsets = [0, 4, -4, 8, -8, 12, -12, 16, -16];

    for (const aspect of previewAspectRatios) {
      const cropHeight = Math.round(cropWidth / aspect);
      if (cropHeight < MIN_IMAGE_DIMENSION || cropHeight > height) continue;

      const { plans } = await getPlansForRegion(key, cropWidth, cropHeight, cache);
      const maxY = height - cropHeight;

      // Bubble borders can shift the preview slightly off the screen center.
      for (const offset of xOffsets) {
        const x = centeredX + offset;
        if (x < 0 || x + cropWidth > width) continue;

        for (let y = 0; y <= maxY; y += 2) {
          const headerFound = await decodeRegion(
            pixels, width, height, x, y, cropWidth, cropHeight,
            plans, true
          );
          if (!headerFound) continue;

          const decoded = await decodeRegion(
            pixels, width, height, x, y, cropWidth, cropHeight,
            plans, false
          );
          if (decoded) {
            decoded.screenshotCrop = {
              x, y, width: cropWidth, height: cropHeight
            };
            return decoded;
          }
        }

        for (let y = 1; y <= maxY; y += 2) {
          const headerFound = await decodeRegion(
            pixels, width, height, x, y, cropWidth, cropHeight,
            plans, true
          );
          if (!headerFound) continue;

          const decoded = await decodeRegion(
            pixels, width, height, x, y, cropWidth, cropHeight,
            plans, false
          );
          if (decoded) {
            decoded.screenshotCrop = {
              x, y, width: cropWidth, height: cropHeight
            };
            return decoded;
          }
        }
      }
    }
  }
  return null;
}

export async function embedImageWatermark({ pixels, width, height, message, key }) {
  validateImage(pixels, width, height);
  if (!key || key.length < 4) throw new Error("Use a passphrase of at least four characters.");

  const packet = createPacket(message);
  const bits = toBits(packet);
  const grid = getCanonicalSize(width, height);
  const plans = await createLayerPlans(key, grid.width, grid.height);
  const output = new Uint8ClampedArray(pixels);

  for (const layerId of EMBED_ORDER) {
    applyLayer(
      output, width, height, grid.width, grid.height,
      plans[layerId], bits
    );
  }

  const syncMarkers = await embedImageSyncMarkers({
    pixels: output,
    originalPixels: pixels,
    width,
    height,
    gridWidth: grid.width,
    gridHeight: grid.height,
    key
  });

  const carriersEmbedded = LAYERS.reduce(
    (total, layer) => total + bits.length * plans[layer.id].repeats,
    0
  );

  return {
    pixels: output,
    width,
    height,
    message,
    bitsEmbedded: bits.length,
    carriersEmbedded,
    layers: LAYERS.map(layer => ({
      scale: layer.size + "x" + layer.size,
      strength: layer.strength,
      copiesPerBit: plans[layer.id].repeats
    })),
    method: "keyed multi-scale pixel spread with invisible registration",
    syncMarkers: syncMarkers.count
  };
}

export async function detectImageWatermark({ pixels, width, height, key, searchScreenshot = true }) {
  validateImage(pixels, width, height);
  if (!key || key.length < 4) throw new Error("Enter the same passphrase used during encoding.");

  const cache = new Map();
  const directPlanSet = await getPlansForRegion(key, width, height, cache);
  const direct = await decodeRegion(
    pixels, width, height, 0, 0, width, height,
    directPlanSet.plans, false
  );
  if (direct) return direct;

  if (searchScreenshot) {
    const registered = await registerImageFromSyncMarkers({
      pixels, width, height, key
    });

    if (registered) {
      const registeredPlanSet = await getPlansForRegion(
        key, registered.width, registered.height, cache
      );
      const decoded = await decodeRegion(
        registered.pixels,
        registered.width,
        registered.height,
        0, 0, registered.width, registered.height,
        registeredPlanSet.plans,
        false
      );

      if (decoded) {
        decoded.registration = {
          rotationDegrees: registered.rotationDegrees,
          scale: registered.scale,
          mirrored: registered.mirrored,
          markersUsed: registered.markersUsed,
          residual: registered.residual,
          position: registered.position
        };
        return decoded;
      }
    }
  }

  if (searchScreenshot && height > width) {
    const found = await searchScreenshotRegion(pixels, width, height, key, cache);
    if (found) return found;
  }

  return noWatermark("No multi-scale image watermark found. The image may have been recompressed, resized, cropped, or displayed inside a screenshot whose image region could not be located.");
}
