import {
  embedImageSyncMarkers,
  createImageSyncMask
} from "./imageRegistration.js";
import { detectLegacyImageWatermarkV3 } from "./legacyImageWatermarkV3.js";
import { rsEncode, rsDecode } from "./reedSolomon.js";

const MAX_MESSAGE_BYTES = 12;
const MAX_VIDEO_MESSAGE_BYTES = 64;
const MAGIC = [0x41, 0x4d, 0x49, 0x4d];
const VERSION = 7;
const LEGACY_VERSIONS = new Set([4, 5, 6]);
const RS_BYTES = 14;
const MAX_PACKET_BITS = (8 + MAX_MESSAGE_BYTES + RS_BYTES) * 8;
const MAX_VIDEO_PACKET_BITS = (8 + MAX_VIDEO_MESSAGE_BYTES + RS_BYTES) * 8;
const CANONICAL_MAX_DIMENSION = 512;
const MIN_IMAGE_DIMENSION = 224;

const LAYERS = [
  { id: "pixel", size: 1, strength: 1.32, maxRepeats: 160, weight: 2 },
  { id: "block2", size: 2, strength: 1.00, maxRepeats: 48, weight: 1 },
  { id: "block4", size: 4, strength: 0.60, maxRepeats: 24, weight: 1 }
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

function createPacket(message, maxMessageBytes = MAX_MESSAGE_BYTES) {
  if (typeof message !== "string" || message.length < 1) {
    throw new Error("Enter a watermark message.");
  }
  if (message.length > maxMessageBytes) {
    throw new Error("Image messages are limited to " + maxMessageBytes + " printable ASCII characters.");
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
  return rsEncode(packet, RS_BYTES);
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

async function createLayerPlans(key, gridWidth, gridHeight, reserveSyncMarkers = true, maxPacketBits = MAX_PACKET_BITS) {
  if (!globalThis.crypto?.subtle) {
    throw new Error("Web Crypto is unavailable. Open AutoMark over HTTPS or localhost.");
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
      Math.floor(availablePositions.length / maxPacketBits)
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
    const carrierCount = maxPacketBits * repeats;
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

function applyBlock(pixels, width, height, gridWidth, gridHeight, originX, originY, regionWidth, regionHeight, x, y, size, delta, reservedMask = null, originalPixels = null, maxDelta = 4, signed = false) {
  const bounds = sourceBounds(
    x, y, size, width, height, gridWidth, gridHeight,
    originX, originY, regionWidth, regionHeight
  );

  // Images use one-sided modulation: the logical carrier polarity decides
  // whether a cell is shifted, and block brightness picks the direction.
  // Video uses signed modulation so compression near mid-gray cannot flip
  // the measured direction.
  if (!signed && delta <= 0) return;

  let direction = 1;
  if (!signed) {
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
    direction = hostCount && hostLuma / hostCount < 127.5 ? 1 : -1;
  }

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

      const adjustment = signed
        ? ditheredAdjustment(delta, px, py, size)
        : direction * ditheredAdjustment(Math.abs(delta), px, py, size);
      if (adjustment === 0) continue;

      // Bound the total payload plus registration change against the original.
      if (originalPixels && (
        Math.abs(pixels[offset] + adjustment - originalPixels[offset]) > maxDelta ||
        Math.abs(pixels[offset + 1] + adjustment - originalPixels[offset + 1]) > maxDelta ||
        Math.abs(pixels[offset + 2] + adjustment - originalPixels[offset + 2]) > maxDelta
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
  const innerMean = innerSum / innerArea;
  const residual = innerMean - ringMean;

  // The encoder chooses the one-sided shift direction from the carrier
  // cell's own brightness. The ring is only a local trend estimate and can
  // sit on the other side of mid-gray on gradients, so estimate direction
  // from the measured cell itself.
  const hostDirection = innerMean < 127.5 ? 1 : -1;
  const ringDirection = ringMean < 127.5 ? 1 : -1;
  const hybridDirection = Math.abs(innerMean - 127.5) < 3
    ? ringDirection
    : hostDirection;
  const flippedDirection = Math.abs(innerMean - 127.5) < 3
    ? -hostDirection
    : hostDirection;
  return { residual, hostDirection, ringDirection, hybridDirection, flippedDirection };
}

function applyLayer(output, width, height, gridWidth, gridHeight, plan, bits, reservedMask = null, originalPixels = null, originX = 0, originY = 0, regionWidth = width, regionHeight = height, strengthScale = 1, maxDelta = 4, signed = false) {
  const carrierCount = bits.length * plan.repeats;

  for (let i = 0; i < carrierCount; i++) {
    const position = plan.positions[i];
    const x = (position % plan.columns) * plan.size;
    const y = Math.floor(position / plan.columns) * plan.size;
    const bit = bits[Math.floor(i / plan.repeats)] ? 1 : -1;
    const delta = bit * plan.polarities[i] * plan.strength * strengthScale;

    applyBlock(
      output, width, height, gridWidth, gridHeight,
      originX, originY, regionWidth, regionHeight,
      x, y, plan.size, delta, reservedMask, originalPixels, maxDelta, signed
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
    const residual = adaptiveHost === "ring"
      ? measured.residual * measured.ringDirection
      : adaptiveHost === "hybrid"
        ? measured.residual * measured.hybridDirection
        : adaptiveHost === "flip"
          ? measured.residual * measured.flippedDirection
          : adaptiveHost === true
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
      name: "weighted",
      read: (index) =>
        pixel[index] * 1.4 + block2[index] + block4[index] * 0.8 >= 0,
      soft: (index) => pixel[index] * 1.4 + block2[index] + block4[index] * 0.8
    },
    {
      name: "weighted-soft",
      read: (index) =>
        pixel[index] * 1.2 + block2[index] + block4[index] * 0.9 >= 0,
      soft: (index) => pixel[index] * 1.2 + block2[index] + block4[index] * 0.9
    },
    {
      name: "combined",
      read: (index) => pixel[index] + block2[index] + block4[index] >= 0,
      soft: (index) => pixel[index] + block2[index] + block4[index]
    },
    {
      name: "pixel",
      read: (index) => pixel[index] >= 0,
      soft: (index) => pixel[index]
    },
    {
      name: "2x2+4x4",
      read: (index) => block2[index] + block4[index] >= 0,
      soft: (index) => block2[index] + block4[index]
    },
    {
      name: "2x2",
      read: (index) => block2[index] >= 0,
      soft: (index) => block2[index]
    },
    {
      name: "4x4",
      read: (index) => block4[index] >= 0,
      soft: (index) => block4[index]
    }
  ];
}

function parseHeader(bitReader, maxMessageBytes = MAX_MESSAGE_BYTES) {
  const header = readBytes(bitReader, 6);
  if (!MAGIC.every((value, index) => header[index] === value) ||
      (header[4] !== VERSION && !LEGACY_VERSIONS.has(header[4])) ||
      header[5] < 1 || header[5] > maxMessageBytes) {
    return null;
  }
  return { version: header[4], messageLength: header[5] };
}

function verifyPacketBytes(packet, messageLength) {
  if (packet.length < 8 + messageLength) return null;
  const body = packet.slice(4, 6 + messageLength);
  const storedCrc = (packet[6 + messageLength] << 8) | packet[7 + messageLength];
  if (crc16(body) !== storedCrc) return null;
  let message = "";
  for (let i = 0; i < messageLength; i++) {
    const code = packet[6 + i];
    if (code < 0x20 || code > 0x7e) return null;
    message += String.fromCharCode(code);
  }
  return message.length === messageLength ? message : null;
}

function chaseRsDecode(rawPacket, candidate, packetLength, messageLength) {
  // Soft-decision Chase decoding: try flipping up to four least-confident
  // bits among the weakest positions, then let Reed-Solomon repair bytes.
  const reliability = [];
  for (let bit = 0; bit < packetLength * 8; bit++) {
    reliability.push({ bit, weight: Math.abs(candidate.soft(bit)) });
  }
  reliability.sort((a, b) => a.weight - b.weight);
  const positions = reliability.slice(0, 22).map(item => item.bit);
  const bytes = new Uint8Array(rawPacket);
  let attempts = 0;
  let found = null;
  const flip = (bit) => { bytes[bit >> 3] ^= 1 << (7 - (bit & 7)); };
  const search = (start, left, flips) => {
    if (found || attempts > 12000) return;
    attempts++;
    const corrected = rsDecode(bytes, RS_BYTES);
    if (corrected) {
      const message = verifyPacketBytes(corrected.slice(0, 8 + messageLength), messageLength);
      if (message !== null) { found = message; return; }
    }
    if (left === 0) return;
    for (let k = start; k < positions.length; k++) {
      const bit = positions[k];
      flip(bit);
      flips.push(bit);
      search(k + 1, left - 1, flips);
      flips.pop();
      flip(bit);
      if (found) return;
    }
  };
  for (let depth = 1; depth <= 4 && !found; depth++) search(0, depth, []);
  return found;
}

function decodeHeaderWithChase(candidate, maxMessageBytes) {
  const direct = parseHeader(candidate.read, maxMessageBytes);
  if (direct) return { ...direct, bytes: null };
  const ranked = [];
  for (let bit = 0; bit < 48; bit++) {
    ranked.push({ bit, weight: Math.abs(candidate.soft(bit)) });
  }
  ranked.sort((a, b) => a.weight - b.weight);
  const positions = ranked.slice(0, 8).map(item => item.bit);
  const bits = new Uint8Array(48);
  for (let bit = 0; bit < 48; bit++) bits[bit] = candidate.read(bit) ? 1 : 0;
  const bytesOf = () => {
    const out = new Uint8Array(6);
    for (let byte = 0; byte < 6; byte++) {
      let value = 0;
      for (let b = 0; b < 8; b++) value = (value << 1) | bits[byte * 8 + b];
      out[byte] = value;
    }
    return out;
  };
  let found = null;
  const search = (start, left) => {
    if (found) return;
    const headerBytes = bytesOf();
    const header = parseHeader(bit => {
      if (bit >= 48) return candidate.read(bit);
      return ((headerBytes[bit >> 3] >> (7 - (bit & 7))) & 1) === 1;
    }, maxMessageBytes);
    if (header) { found = { ...header, bytes: headerBytes }; return; }
    if (left === 0) return;
    for (let k = start; k < positions.length; k++) {
      const bit = positions[k];
      bits[bit] ^= 1;
      search(k + 1, left - 1);
      bits[bit] ^= 1;
      if (found) return;
    }
  };
  for (let depth = 1; depth <= 2 && !found; depth++) search(0, depth);
  return found;
}

function decodeFromScores(scoreSets, acceptedVersions, maxMessageBytes = MAX_MESSAGE_BYTES) {
  for (const candidate of makeBitReaders(scoreSets)) {
    const header = decodeHeaderWithChase(candidate, maxMessageBytes);
    if (!header || !acceptedVersions.has(header.version)) continue;

    const messageLength = header.messageLength;
    const coreLength = 8 + messageLength;
    const packetLength = coreLength + RS_BYTES;
    const rawPacket = readBytes(candidate.read, packetLength);
    if (header.bytes) rawPacket.set(header.bytes, 0);
    let message = null;
    const corrected = rsDecode(rawPacket, RS_BYTES);
    if (corrected) message = verifyPacketBytes(corrected.slice(0, coreLength), messageLength);
    if (message === null) message = verifyPacketBytes(rawPacket.slice(0, coreLength), messageLength);
    if (message === null && header.version === VERSION) {
      message = chaseRsDecode(rawPacket, candidate, packetLength, messageLength);
    }
    if (message !== null) {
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


function measureRegion(pixels, width, height, originX, originY, regionWidth, regionHeight, plans, bitCount, adaptive = true) {
  const size = getCanonicalSize(regionWidth, regionHeight);
  const luma = buildCanonicalLuma(
    pixels, width, height, size.width, size.height,
    originX, originY, regionWidth, regionHeight
  );
  const integral = buildIntegralImage(luma, size.width, size.height);
  const scores = {};
  const adaptiveScores = {};
  const hybridScores = {};
  const flippedScores = {};
  const ringScores = {};

  for (const layer of LAYERS) {
    scores[layer.id] = readLayerScores(
      integral, size.width, size.height, plans[layer.id], bitCount, false
    );
    if (adaptive) {
      adaptiveScores[layer.id] = readLayerScores(
        integral, size.width, size.height, plans[layer.id], bitCount, true
      );
      hybridScores[layer.id] = readLayerScores(
        integral, size.width, size.height, plans[layer.id], bitCount, "hybrid"
      );
      flippedScores[layer.id] = readLayerScores(
        integral, size.width, size.height, plans[layer.id], bitCount, "flip"
      );
      ringScores[layer.id] = readLayerScores(
        integral, size.width, size.height, plans[layer.id], bitCount, "ring"
      );
    }
  }

  return { scores, adaptiveScores, hybridScores, flippedScores, ringScores, gridWidth: size.width, gridHeight: size.height };
}

async function getPlansForRegion(key, regionWidth, regionHeight, cache, reserveSyncMarkers = true, maxMessageBytes = MAX_MESSAGE_BYTES) {
  const size = getCanonicalSize(regionWidth, regionHeight);
  const maxPacketBits = (8 + maxMessageBytes + RS_BYTES) * 8;
  const cacheKey = size.width + "x" + size.height +
    (reserveSyncMarkers ? ":sync" : ":legacy") + ":m" + maxMessageBytes;
  if (!cache.has(cacheKey)) {
    cache.set(cacheKey, createLayerPlans(
      key, size.width, size.height, reserveSyncMarkers, maxPacketBits
    ));
  }
  return { size, plans: await cache.get(cacheKey) };
}

function noWatermark(reason = "No image watermark found. Check the selected image and passphrase.") {
  return { detected: false, reason };
}

async function decodeRegion(pixels, width, height, originX, originY, regionWidth, regionHeight, plans, maxMessageBytes = MAX_MESSAGE_BYTES) {
  const bitCount = (8 + maxMessageBytes + RS_BYTES) * 8;
  const measured = measureRegion(
    pixels, width, height, originX, originY,
    regionWidth, regionHeight, plans, bitCount, true
  );

  // V7 uses host-adaptive one-sided modulation. Earlier versions used
  // signed modulation and must retain their original decoding path.
  const decoded = decodeFromScores(
    measured.adaptiveScores,
    new Set([VERSION]),
    maxMessageBytes
  ) || decodeFromScores(
    measured.hybridScores,
    new Set([VERSION]),
    maxMessageBytes
  ) || decodeFromScores(
    measured.flippedScores,
    new Set([VERSION]),
    maxMessageBytes
  ) || decodeFromScores(
    measured.ringScores,
    new Set([VERSION]),
    maxMessageBytes
  ) || decodeFromScores(
    measured.scores,
    new Set([VERSION]),
    maxMessageBytes
  ) || decodeFromScores(measured.scores, LEGACY_VERSIONS, maxMessageBytes);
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

export async function embedImageWatermark({ pixels, width, height, message, key, maxMessageBytes = MAX_MESSAGE_BYTES, strengthScale = 1, maxDelta = 4, signed = false }) {
  validateImage(pixels, width, height);
  if (!key || key.length < 4) throw new Error("Use a passphrase of at least four characters.");

  const packet = createPacket(message, maxMessageBytes);
  const bits = toBits(packet);
  const grid = getCanonicalSize(width, height);
  const plans = await createLayerPlans(
    key, grid.width, grid.height, true, (8 + maxMessageBytes + RS_BYTES) * 8
  );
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
      plans[layerId], bits, reservedMask, pixels,
      0, 0, width, height, strengthScale, maxDelta, signed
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

function findScreenshotCrop(pixels, width, height) {
  const luma = new Float32Array(width * height);
  for (let i = 0; i < luma.length; i++) {
    const offset = i * 4;
    luma[i] = 0.299 * pixels[offset] + 0.587 * pixels[offset + 1] + 0.114 * pixels[offset + 2];
  }
  const rowCount = new Int32Array(height);
  const columnCount = new Int32Array(width);
  for (let y = 0; y < height - 1; y++) {
    const row = y * width;
    for (let x = 0; x < width - 1; x++) {
      const value = luma[row + x];
      const gradient = Math.abs(value - luma[row + x + 1]) +
        Math.abs(value - luma[row + width + x]);
      if (gradient > 0.8) {
        rowCount[y]++;
        columnCount[x]++;
      }
    }
  }
  const longestRun = (values, limit) => {
    let bestStart = 0;
    let bestEnd = -1;
    let start = -1;
    for (let i = 0; i < values.length; i++) {
      if (values[i] > limit) {
        if (start < 0) start = i;
      } else {
        if (start >= 0 && i - start > bestEnd - bestStart + 1) {
          bestStart = start;
          bestEnd = i - 1;
        }
        start = -1;
      }
    }
    if (start >= 0 && values.length - start > bestEnd - bestStart + 1) {
      bestStart = start;
      bestEnd = values.length - 1;
    }
    return [bestStart, bestEnd];
  };
  const [rowStart, rowEnd] = longestRun(rowCount, width * 0.15);
  const [columnStart, columnEnd] = longestRun(columnCount, Math.max(10, (rowEnd - rowStart + 1) * 0.15));
  const x = Math.min(width - 1, columnStart + 1);
  const y = Math.min(height - 1, rowStart + 1);
  const cropWidth = columnEnd - x + 1;
  const cropHeight = rowEnd - y + 1;
  if (cropWidth < width * 0.15 || cropHeight < height * 0.15 ||
      cropWidth > width - 4 || cropHeight > height - 4) return null;
  if (cropWidth < 64 || cropHeight < 64) return null;
  const aspect = cropWidth / cropHeight;
  if (aspect < 0.2 || aspect > 5) return null;
  return { x, y, width: cropWidth, height: cropHeight };
}

function resampleScreenshotCrop(pixels, width, height, crop, mode, offsetX, offsetY) {
  const luma = new Float32Array(crop.width * crop.height);
  for (let y = 0; y < crop.height; y++) {
    const sourceRow = (crop.y + y) * width + crop.x;
    for (let x = 0; x < crop.width; x++) {
      const offset = (sourceRow + x) * 4;
      luma[y * crop.width + x] = 0.299 * pixels[offset] +
        0.587 * pixels[offset + 1] + 0.114 * pixels[offset + 2];
    }
  }
  const target = canonicalSizeForScreenshot(crop.width, crop.height);
  const output = new Uint8ClampedArray(target.width * target.height * 4);
  for (let y = 0; y < target.height; y++) {
    for (let x = 0; x < target.width; x++) {
      let value;
      if (mode === "average") {
        const x0 = Math.floor(x * crop.width / target.width);
        const x1 = Math.max(x0 + 1, Math.floor((x + 1) * crop.width / target.width));
        const y0 = Math.floor(y * crop.height / target.height);
        const y1 = Math.max(y0 + 1, Math.floor((y + 1) * crop.height / target.height));
        let sum = 0;
        let count = 0;
        for (let yy = y0; yy < Math.min(crop.height, y1); yy++) {
          const row = yy * crop.width;
          for (let xx = x0; xx < Math.min(crop.width, x1); xx++) {
            sum += luma[row + xx];
            count++;
          }
        }
        value = count ? sum / count : 0;
      } else if (mode === "nearest") {
        const sx = Math.min(crop.width - 1, Math.floor((x + 0.5) * crop.width / target.width));
        const sy = Math.min(crop.height - 1, Math.floor((y + 0.5) * crop.height / target.height));
        value = luma[sy * crop.width + sx];
      } else {
        const fx = Math.min(crop.width - 1, Math.max(0, (x + offsetX) * crop.width / target.width - 0.5));
        const fy = Math.min(crop.height - 1, Math.max(0, (y + offsetY) * crop.height / target.height - 0.5));
        const x0 = Math.floor(fx);
        const y0 = Math.floor(fy);
        const x1 = Math.min(crop.width - 1, x0 + 1);
        const y1 = Math.min(crop.height - 1, y0 + 1);
        const ax = fx - x0;
        const ay = fy - y0;
        const top = luma[y0 * crop.width + x0] * (1 - ax) + luma[y0 * crop.width + x1] * ax;
        const bottom = luma[y1 * crop.width + x0] * (1 - ax) + luma[y1 * crop.width + x1] * ax;
        value = top * (1 - ay) + bottom * ay;
      }
      const clamped = Math.max(0, Math.min(255, Math.round(value)));
      const out = (y * target.width + x) * 4;
      output[out] = clamped;
      output[out + 1] = clamped;
      output[out + 2] = clamped;
      output[out + 3] = 255;
    }
  }
  return { pixels: output, width: target.width, height: target.height };
}

function canonicalSizeForScreenshot(width, height) {
  const scale = Math.min(1, 512 / Math.max(width, height));
  return {
    width: Math.max(1, Math.floor(width * scale)),
    height: Math.max(1, Math.floor(height * scale))
  };
}

function transformDihedral(pixels, width, height, op) {
  if (op === 0) return { pixels, width, height };
  const swap = op === 1 || op === 3 || op === 5 || op === 7;
  const outWidth = swap ? height : width;
  const outHeight = swap ? width : height;
  const output = new Uint8ClampedArray(outWidth * outHeight * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let dx, dy;
      if (op === 1) { dx = height - 1 - y; dy = x; }
      else if (op === 2) { dx = width - 1 - x; dy = height - 1 - y; }
      else if (op === 3) { dx = y; dy = width - 1 - x; }
      else if (op === 4) { dx = width - 1 - x; dy = y; }
      else if (op === 5) { dx = height - 1 - y; dy = width - 1 - x; }
      else if (op === 6) { dx = x; dy = height - 1 - y; }
      else { dx = y; dy = x; }
      const source = (y * width + x) * 4;
      const target = (dy * outWidth + dx) * 4;
      output[target] = pixels[source];
      output[target + 1] = pixels[source + 1];
      output[target + 2] = pixels[source + 2];
      output[target + 3] = pixels[source + 3];
    }
  }
  return { pixels: output, width: outWidth, height: outHeight };
}

async function decodeScreenshotCrop(pixels, width, height, key, cache) {
  const crop = findScreenshotCrop(pixels, width, height);
  if (!crop) return null;
  const attempts = [
    { mode: "nearest", offsetX: 0, offsetY: 0 },
    { mode: "average", offsetX: 0, offsetY: 0 },
    ...[[0, 0], [0.25, 0], [0.5, 0], [0.75, 0], [0, 0.25], [0.25, 0.25], [0.5, 0.25], [0.75, 0.25], [0, 0.5], [0.25, 0.5], [0.5, 0.5], [0.75, 0.5], [0, 0.75], [0.25, 0.75], [0.5, 0.75], [0.75, 0.75]].map(
      ([offsetX, offsetY]) => ({ mode: "bilinear", offsetX, offsetY })
    )
  ];
  for (const attempt of attempts) {
    const resampled = resampleScreenshotCrop(
      pixels, width, height, crop, attempt.mode, attempt.offsetX, attempt.offsetY
    );
    const plans = await getPlansForRegion(
      key, resampled.width, resampled.height, cache, true
    );
    let decoded = await decodeRegion(
      resampled.pixels, resampled.width, resampled.height,
      0, 0, resampled.width, resampled.height, plans.plans
    );
    if (!decoded) {
      const longPlans = await getPlansForRegion(
        key, resampled.width, resampled.height, cache, true, MAX_VIDEO_MESSAGE_BYTES
      );
      decoded = await decodeRegion(
        resampled.pixels, resampled.width, resampled.height,
        0, 0, resampled.width, resampled.height,
        longPlans.plans, MAX_VIDEO_MESSAGE_BYTES
      );
    }
    if (decoded) {
      decoded.screenshotCrop = { ...crop };
      decoded.registration = {
        rotationDegrees: 0,
        scale: crop.width / (resampled.width * (width / 674)),
        mirrored: false,
        markersUsed: 0,
        residual: 0,
        position: { x: crop.x, y: crop.y }
      };
      return decoded;
    }
  }
  return null;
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

  // Video frames use a longer printable message that carries the original
  // message plus the frame timestamp. Try that carrier layout next.
  const longPlanSet = await getPlansForRegion(
    key, width, height, cache, true, MAX_VIDEO_MESSAGE_BYTES
  );
  const longDirect = await decodeRegion(
    pixels, width, height, 0, 0, width, height,
    longPlanSet.plans, MAX_VIDEO_MESSAGE_BYTES
  );
  if (longDirect) return longDirect;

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
    const cropped = await decodeScreenshotCrop(pixels, width, height, key, cache);
    if (cropped) return cropped;

    for (let op = 1; op <= 7; op++) {
      const oriented = transformDihedral(pixels, width, height, op);
      const orientedPlans = await getPlansForRegion(
        key, oriented.width, oriented.height, cache, true
      );
      let orientedDecoded = await decodeRegion(
        oriented.pixels, oriented.width, oriented.height,
        0, 0, oriented.width, oriented.height, orientedPlans.plans
      );
      if (!orientedDecoded) {
        const orientedLong = await getPlansForRegion(
          key, oriented.width, oriented.height, cache, true, MAX_VIDEO_MESSAGE_BYTES
        );
        orientedDecoded = await decodeRegion(
          oriented.pixels, oriented.width, oriented.height,
          0, 0, oriented.width, oriented.height,
          orientedLong.plans, MAX_VIDEO_MESSAGE_BYTES
        );
      }
      if (orientedDecoded) {
        orientedDecoded.registration = {
          rotationDegrees: op === 1 ? -90 : op === 2 ? 180 : op === 3 ? 90 : 0,
          scale: 1,
          mirrored: op >= 4,
          markersUsed: 0,
          residual: 0,
          position: { x: 0, y: 0 }
        };
        orientedDecoded.screenshotCrop = { x: 0, y: 0, width, height };
        return orientedDecoded;
      }
    }

  }

  return noWatermark(searchScreenshot
    ? "No image watermark found. The image may have been recompressed, resized, cropped, or the screenshot preview could not be registered."
    : "No direct image watermark found. Screenshot search is off; enable it only when checking a screenshot containing a watermarked image.");
}
