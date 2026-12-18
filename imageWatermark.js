import {
  embedImageSyncMarkers,
  createImageSyncMask,
  registerImageFromSyncMarkers
} from "./imageRegistration.js";
import { detectLegacyImageWatermarkV3 } from "./legacyImageWatermarkV3.js";

const MAX_MESSAGE_BYTES = 12;
const MAGIC = [0x41, 0x4d, 0x49, 0x4d];
const VERSION = 7;
const LEGACY_VERSIONS = new Set([4, 5, 6]);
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

async function createLayerPlans(key, gridWidth, gridHeight, reserveSyncMarkers = true) {
  if (!globalThis.crypto?.subtle) {
    throw new Error("Web Crypto is unavailable. Open AudioMark over HTTPS or localhost.");
  }

  const plans = {};
  const reservedMask = reserveSyncMarkers
    ? createImageSyncMask(gridWidth, gridHeight)
    : null;

  for (const layer of LAYERS) {
    const columns = Math.floor(gridWidth / layer.size);
    const rows = Math.floor(gridHeight / layer.size);
    const availablePositions = [];

    for (let y = 0; y < rows; y++) {
      for (let x = 0; x < columns; x++) {
        let reserved = false;
        if (reservedMask) {
          for (let py = y * layer.size; py < Math.min(gridHeight, (y + 1) * layer.size) && !reserved; py++) {
            for (let px = x * layer.size; px < Math.min(gridWidth, (x + 1) * layer.size); px++) {
              if (reservedMask[py * gridWidth + px]) {
                reserved = true;
                break;
              }
            }
          }
        }
        if (!reserved) availablePositions.push(y * columns + x);
      }
    }

    const repeats = Math.min(
      layer.maxRepeats,
      Math.floor(availablePositions.length / MAX_PACKET_BITS)
    );

    if (repeats < 3) {
      throw new Error("The image is too small for all three watermark scales. Use a larger image or a less extreme aspect ratio.");
    }

    // Preserve the original full-grid keyed shuffle. Remove reserved
    // registration cells only after shuffling so the payload distribution
    // changes as little as possible.
    const label = "AudioMark-Multiscale-Pixels-v4:" +
      layer.id + ":" + gridWidth + "x" + gridHeight;
    const material = new TextEncoder().encode(key + "\u0000" + label);
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", material));
    const random = makeRandom(digest);
    const order = Array.from({ length: columns * rows }, (_, index) => index);

    for (let i = order.length - 1; i > 0; i--) {
      const j = random.next() % (i + 1);
      [order[i], order[j]] = [order[j], order[i]];
    }

    const allowedSet = reserveSyncMarkers
      ? new Set(availablePositions)
      : null;
    const allowed = allowedSet
      ? order.filter(position => allowedSet.has(position))
      : order;
    const carrierCount = MAX_PACKET_BITS * repeats;
    const positions = new Uint32Array(carrierCount);
    const polarities = new Int8Array(carrierCount);
    for (let i = 0; i < carrierCount; i++) {
      positions[i] = allowed[i];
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

function applyBlock(pixels, width, height, gridWidth, gridHeight, originX, originY, regionWidth, regionHeight, x, y, size, delta, reservedMask = null, originalPixels = null) {
  const bounds = sourceBounds(
    x, y, size, width, height, gridWidth, gridHeight,
    originX, originY, regionWidth, regionHeight
  );

  // V7 uses one-sided modulation. The logical carrier polarity decides
  // whether this cell is shifted; block-average host brightness decides
  // which physical direction has room in the 0-255 range.
  if (delta <= 0) return;

  let hostLuma = 0;
  let hostCount = 0;
  const hostSource = originalPixels || pixels;
  for (let sampleY = bounds.y0; sampleY < bounds.y1; sampleY++) {
    let sampleOffset = (sampleY * width + bounds.x0) * 4;
    for (let sampleX = bounds.x0; sampleX < bounds.x1; sampleX++, sampleOffset += 4) {
      hostLuma += luminanceAt(hostSource, sampleOffset);
      hostCount++;
    }
  }
  const direction = hostCount && hostLuma / hostCount < 127.5 ? 1 : -1;

  for (let py = bounds.y0; py < bounds.y1; py++) {
    let offset = (py * width + bounds.x0) * 4;
    for (let px = bounds.x0; px < bounds.x1; px++, offset += 4) {
      if (pixels[offset + 3] === 0) continue;

      if (reservedMask) {
        const gx = Math.min(gridWidth - 1,
          Math.floor(((px - originX) + 0.5) * gridWidth / regionWidth));
        const gy = Math.min(gridHeight - 1,
          Math.floor(((py - originY) + 0.5) * gridHeight / regionHeight));
        if (reservedMask[gy * gridWidth + gx]) continue;
      }

      const adjustment = direction * ditheredAdjustment(Math.abs(delta), px, py, size);
      if (adjustment === 0) continue;

      // Bound the total payload plus registration change against the original.
      if (originalPixels && (
        Math.abs(pixels[offset] + adjustment - originalPixels[offset]) > 4 ||
        Math.abs(pixels[offset + 1] + adjustment - originalPixels[offset + 1]) > 4 ||
        Math.abs(pixels[offset + 2] + adjustment - originalPixels[offset + 2]) > 4
      )) continue;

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

  if (ringArea <= 0) return { residual: 0, hostDirection: 1 };
  const ringSum = rectangleSum(integral, stride, outerX0, outerY0, outerX1, outerY1) - innerSum;
  const ringMean = ringSum / ringArea;
  const residual = innerSum / innerArea - ringMean;

  // The carrier cell may have moved across mid-gray after encoding. Estimate
  // its original brightness from the surrounding ring, which excludes it.
  const hostDirection = ringMean < 127.5 ? 1 : -1;
  return { residual, hostDirection };
}

function applyLayer(output, width, height, gridWidth, gridHeight, plan, bits, reservedMask = null, originalPixels = null, originX = 0, originY = 0, regionWidth = width, regionHeight = height) {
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
      x, y, plan.size, delta, reservedMask, originalPixels
    );
  }
}

function readLayerScores(integral, gridWidth, gridHeight, plan, bitCount, adaptiveHost = false) {
  const sums = new Float64Array(bitCount);
  for (let i = 0; i < bitCount * plan.repeats; i++) {
    const position = plan.positions[i];
    const x = (position % plan.columns) * plan.size;
    const y = Math.floor(position / plan.columns) * plan.size;
    const measured = localResidual(integral, gridWidth, gridHeight, x, y, plan.size);
    const residual = adaptiveHost
      ? measured.residual * measured.hostDirection
      : measured.residual;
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
      (header[4] !== VERSION && !LEGACY_VERSIONS.has(header[4])) ||
      header[5] < 1 || header[5] > MAX_MESSAGE_BYTES) {
    return null;
  }
  return { version: header[4], messageLength: header[5] };
}

function decodeFromScores(scoreSets, acceptedVersions) {
  for (const candidate of makeBitReaders(scoreSets)) {
    const header = parseHeader(candidate.read);
    if (!header || !acceptedVersions.has(header.version)) continue;

    const messageLength = header.messageLength;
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
      return {
        message,
        layersUsed: candidate.name,
        packetLength,
        formatVersion: header.version
      };
    }
  }
  return null;
}


function measureRegion(pixels, width, height, originX, originY, regionWidth, regionHeight, plans, bitCount) {
  const size = getCanonicalSize(regionWidth, regionHeight);
  const luma = buildCanonicalLuma(
    pixels, width, height, size.width, size.height,
    originX, originY, regionWidth, regionHeight
  );
  const integral = buildIntegralImage(luma, size.width, size.height);
  const scores = {};
  const adaptiveScores = {};

  for (const layer of LAYERS) {
    scores[layer.id] = readLayerScores(
      integral, size.width, size.height, plans[layer.id], bitCount, false
    );
    adaptiveScores[layer.id] = readLayerScores(
      integral, size.width, size.height, plans[layer.id], bitCount, true
    );
  }

  return { scores, adaptiveScores, gridWidth: size.width, gridHeight: size.height };
}

async function getPlansForRegion(key, regionWidth, regionHeight, cache, reserveSyncMarkers = true) {
  const size = getCanonicalSize(regionWidth, regionHeight);
  const cacheKey = size.width + "x" + size.height +
    (reserveSyncMarkers ? ":sync" : ":legacy");
  if (!cache.has(cacheKey)) {
    cache.set(cacheKey, createLayerPlans(
      key, size.width, size.height, reserveSyncMarkers
    ));
  }
  return { size, plans: await cache.get(cacheKey) };
}

function noWatermark(reason = "No image watermark found. Check the selected image and passphrase.") {
  return { detected: false, reason };
}

async function decodeRegion(pixels, width, height, originX, originY, regionWidth, regionHeight, plans) {
  const measured = measureRegion(
    pixels, width, height, originX, originY,
    regionWidth, regionHeight, plans, MAX_PACKET_BITS
  );

  // V7 uses host-adaptive one-sided modulation. Earlier versions used
  // signed modulation and must retain their original decoding path.
  const decoded = decodeFromScores(
    measured.adaptiveScores,
    new Set([VERSION])
  ) || decodeFromScores(measured.scores, LEGACY_VERSIONS);
  if (!decoded) return null;

  return {
    detected: true,
    message: decoded.message,
    formatVersion: decoded.formatVersion,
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

export async function embedImageWatermark({ pixels, width, height, message, key }) {
  validateImage(pixels, width, height);
  if (!key || key.length < 4) throw new Error("Use a passphrase of at least four characters.");

  const packet = createPacket(message);
  const bits = toBits(packet);
  const grid = getCanonicalSize(width, height);
  const plans = await createLayerPlans(key, grid.width, grid.height);
  const output = new Uint8ClampedArray(pixels);

  // Embed synchronization first, then reserve those coordinates so payload
  // carriers cannot overwrite the registration pattern.
  const syncMarkers = await embedImageSyncMarkers({
    pixels: output,
    originalPixels: pixels,
    width,
    height,
    gridWidth: grid.width,
    gridHeight: grid.height,
    key
  });
  const reservedMask = createImageSyncMask(grid.width, grid.height);

  for (const layerId of EMBED_ORDER) {
    applyLayer(
      output, width, height, grid.width, grid.height,
      plans[layerId], bits, reservedMask, pixels
    );
  }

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

export async function debugImageWatermarkDecode({ pixels, width, height, key }) {
  validateImage(pixels, width, height);
  const cache = new Map();
  const planSet = await getPlansForRegion(key, width, height, cache, true);
  const measured = measureRegion(
    pixels, width, height, 0, 0, width, height,
    planSet.plans, MAX_PACKET_BITS
  );

  const inspect = (scores, acceptedVersions) => makeBitReaders(scores).map(candidate => {
    const headerBytes = readBytes(candidate.read, 6);
    const header = parseHeader(candidate.read);
    return {
      reader: candidate.name,
      headerBytes: Array.from(headerBytes),
      parsedHeader: header,
      accepted: Boolean(header && acceptedVersions.has(header.version))
    };
  });

  const layerStats = {};
  for (const mode of ["scores", "adaptiveScores"]) {
    layerStats[mode] = {};
    for (const layer of LAYERS) {
      const values = measured[mode][layer.id];
      layerStats[mode][layer.id] = {
        min: Math.min(...values),
        max: Math.max(...values),
        mean: values.reduce((sum, value) => sum + value, 0) / values.length,
        positive: values.filter(value => value >= 0).length,
        first24: Array.from(values.slice(0, 24))
      };
    }
  }

  return {
    grid: { width: measured.gridWidth, height: measured.gridHeight },
    adaptiveReaders: inspect(measured.adaptiveScores, new Set([VERSION])),
    legacyReaders: inspect(measured.scores, LEGACY_VERSIONS),
    layerStats,
    adaptiveDecode: decodeFromScores(measured.adaptiveScores, new Set([VERSION])),
    legacyDecode: decodeFromScores(measured.scores, LEGACY_VERSIONS)
  };
}

export async function detectImageWatermark({ pixels, width, height, key, searchScreenshot = false }) {
  validateImage(pixels, width, height);
  if (!key || key.length < 4) throw new Error("Enter the same passphrase used during encoding.");

  const cache = new Map();
  const directPlanSet = await getPlansForRegion(
    key, width, height, cache, true
  );
  const direct = await decodeRegion(
    pixels, width, height, 0, 0, width, height,
    directPlanSet.plans
  );
  if (direct) return direct;

  // Older v4/v5 files did not reserve synchronization marker coordinates
  // and therefore require the original all-pixel carrier plan.
  const legacyPlanSet = await getPlansForRegion(
    key, width, height, cache, false
  );
  const legacyDirect = await decodeRegion(
    pixels, width, height, 0, 0, width, height,
    legacyPlanSet.plans
  );
  if (legacyDirect) {
    legacyDirect.syncMarkers = false;
    return legacyDirect;
  }

  // Keep old v3 Sierpiński files readable. This is decode-only compatibility;
  // all new embeds continue to use the invisible three-scale pixel carrier.
  const legacyV3 = await detectLegacyImageWatermarkV3({
    pixels, width, height, key, searchScreenshot: false
  });
  if (legacyV3.detected) {
    legacyV3.formatVersion = 3;
    return legacyV3;
  }

  if (searchScreenshot) {
    const registered = await registerImageFromSyncMarkers({
      pixels, width, height, key
    });

    if (registered) {
      const registeredPlanSet = await getPlansForRegion(
        key, registered.width, registered.height, cache, true
      );
      const decoded = await decodeRegion(
        registered.pixels,
        registered.width,
        registered.height,
        0, 0, registered.width, registered.height,
        registeredPlanSet.plans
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

  return noWatermark(searchScreenshot
    ? "No image watermark found. The image may have been recompressed, resized, cropped, or the screenshot preview could not be registered."
    : "No direct image watermark found. Screenshot search is off; enable it only when checking a screenshot containing a watermarked image.");
}
