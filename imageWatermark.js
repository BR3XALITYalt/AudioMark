const MAX_MESSAGE_BYTES = 12;
const MAGIC = [0x41, 0x4d, 0x49, 0x4d];
const VERSION = 3;
const COPIES_PER_BIT = 3;
const GRID_SIZE = 32;
const LANES_PER_NODE = 2;
const CARRIER_CAPACITY = 486;
const PATCH_MARGIN = 0.07;
const TARGET_CORRELATION = 16;
const MAX_ADJUSTMENT = 22;
const SAMPLE_FREQUENCIES = [[1, 1], [1, 2]];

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
    throw new Error("Image messages are limited to " + MAX_MESSAGE_BYTES + " printable ASCII characters by the Sierpiński carrier capacity.");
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
    for (let b = 0; b < 8; b++) bits[i * 8 + b] = (packet[i] >>> (7 - b)) & 1;
  }
  return bits;
}

function validateImage(pixels, width, height) {
  if (!(pixels instanceof Uint8Array || pixels instanceof Uint8ClampedArray) ||
      pixels.length !== width * height * 4) {
    throw new Error("The selected image does not contain usable pixel data.");
  }
  if (!Number.isInteger(width) || !Number.isInteger(height) ||
      width < GRID_SIZE * 7 || height < GRID_SIZE * 7) {
    throw new Error("The image is too small for the Sierpiński carrier layout; minimum dimensions are 224 × 224 pixels.");
  }
}

function buildSierpinskiNodes() {
  const nodes = [];
  // Pascal's triangle modulo two: row & column === column.
  // This produces a five-level Sierpiński gasket with 3^5 = 243 nodes.
  for (let row = 0; row < GRID_SIZE; row++) {
    for (let column = 0; column <= row; column++) {
      if ((row & column) === column) nodes.push({ row, column });
    }
  }
  if (nodes.length !== 243) throw new Error("Invalid Sierpiński carrier geometry.");
  return nodes;
}

const SIERPINSKI_NODES = buildSierpinskiNodes();

async function createCarrierOrder(key) {
  if (!globalThis.crypto?.subtle) {
    throw new Error("Web Crypto is unavailable. Open AudioMark over HTTPS or localhost.");
  }
  const material = new TextEncoder().encode(key + "\u0000AudioMark-Sierpinski-Triangle-v3");
  const digest = await crypto.subtle.digest("SHA-256", material);
  const view = new DataView(digest);
  let state = view.getUint32(0, true) || 0x6d2b79f5;
  const order = Array.from({ length: SIERPINSKI_NODES.length * LANES_PER_NODE }, (_, i) => i);

  const randomUint = () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state >>> 0;
  };

  for (let i = order.length - 1; i > 0; i--) {
    const j = randomUint() % (i + 1);
    [order[i], order[j]] = [order[j], order[i]];
  }
  return order;
}

function getPatchBounds(nodeIndex, width, height) {
  const { row, column } = SIERPINSKI_NODES[nodeIndex];
  const cellWidth = width / GRID_SIZE;
  const cellHeight = height / GRID_SIZE;
  const centeredColumn = column + (GRID_SIZE - 1 - row) / 2;
  const left = centeredColumn * cellWidth;
  const top = row * cellHeight;
  return {
    x0: Math.max(0, Math.ceil(left + cellWidth * PATCH_MARGIN)),
    x1: Math.min(width, Math.floor(left + cellWidth * (1 - PATCH_MARGIN))),
    y0: Math.max(0, Math.ceil(top + cellHeight * PATCH_MARGIN)),
    y1: Math.min(height, Math.floor(top + cellHeight * (1 - PATCH_MARGIN)))
  };
}

function basisAt(x, y, patchWidth, patchHeight, lane) {
  const [fx, fy] = SAMPLE_FREQUENCIES[lane];
  return Math.cos(Math.PI * fx * (x + 0.5) / patchWidth) *
    Math.cos(Math.PI * fy * (y + 0.5) / patchHeight);
}

function luminanceAt(pixels, offset) {
  return 0.299 * pixels[offset] + 0.587 * pixels[offset + 1] + 0.114 * pixels[offset + 2];
}

function blockCorrelation(pixels, width, bounds, lane, originX = 0, originY = 0) {
  const patchWidth = bounds.x1 - bounds.x0;
  const patchHeight = bounds.y1 - bounds.y0;
  if (patchWidth < 4 || patchHeight < 6) return 0;

  let sum = 0;
  let count = 0;
  for (let y = 0; y < patchHeight; y++) {
    let offset = ((originY + bounds.y0 + y) * width + originX + bounds.x0) * 4;
    for (let x = 0; x < patchWidth; x++, offset += 4) {
      sum += luminanceAt(pixels, offset);
      count++;
    }
  }
  const mean = sum / count;
  let correlation = 0;
  let energy = 0;
  for (let y = 0; y < patchHeight; y++) {
    let offset = ((originY + bounds.y0 + y) * width + originX + bounds.x0) * 4;
    for (let x = 0; x < patchWidth; x++, offset += 4) {
      const basis = basisAt(x, y, patchWidth, patchHeight, lane);
      correlation += (luminanceAt(pixels, offset) - mean) * basis;
      energy += basis * basis;
    }
  }
  return energy > 0 ? correlation / energy : 0;
}

function embedCarrier(pixels, width, bounds, lane, bit) {
  const score = blockCorrelation(pixels, width, bounds, lane);
  const target = bit ? TARGET_CORRELATION : -TARGET_CORRELATION;
  const adjustment = Math.max(-MAX_ADJUSTMENT, Math.min(MAX_ADJUSTMENT, target - score));
  const patchWidth = bounds.x1 - bounds.x0;
  const patchHeight = bounds.y1 - bounds.y0;

  for (let y = 0; y < patchHeight; y++) {
    let offset = ((bounds.y0 + y) * width + bounds.x0) * 4;
    for (let x = 0; x < patchWidth; x++, offset += 4) {
      const alpha = pixels[offset + 3] / 255;
      if (alpha === 0) continue;
      const delta = adjustment * basisAt(x, y, patchWidth, patchHeight, lane);
      pixels[offset] = Math.max(0, Math.min(255, pixels[offset] + delta));
      pixels[offset + 1] = Math.max(0, Math.min(255, pixels[offset + 1] + delta));
      pixels[offset + 2] = Math.max(0, Math.min(255, pixels[offset + 2] + delta));
    }
  }
}

function readPacket(pixels, strideWidth, regionWidth, regionHeight, carrierOrder, byteCount, originX = 0, originY = 0) {
  const bytes = new Uint8Array(byteCount);
  let carrierIndex = 0;
  const bitCount = byteCount * 8;

  for (let bitIndex = 0; bitIndex < bitCount; bitIndex++) {
    let positive = 0;
    for (let copy = 0; copy < COPIES_PER_BIT; copy++) {
      const encodedCarrier = carrierOrder[carrierIndex++];
      const nodeIndex = Math.floor(encodedCarrier / LANES_PER_NODE);
      const lane = encodedCarrier % LANES_PER_NODE;
      const bounds = getPatchBounds(nodeIndex, regionWidth, regionHeight);
      if (blockCorrelation(pixels, strideWidth, bounds, lane, originX, originY) >= 0) positive++;
    }
    if (positive >= 2) bytes[Math.floor(bitIndex / 8)] |= 1 << (7 - (bitIndex % 8));
  }
  return bytes;
}

function decodePacket(pixels, strideWidth, regionWidth, regionHeight, carrierOrder, originX = 0, originY = 0) {
  const header = readPacket(pixels, strideWidth, regionWidth, regionHeight, carrierOrder, 6, originX, originY);
  const magicMatches = MAGIC.every((value, index) => header[index] === value);
  const messageLength = header[5];
  if (!magicMatches || header[4] !== VERSION || messageLength < 1 || messageLength > MAX_MESSAGE_BYTES) {
    return null;
  }
  const packetLength = 8 + messageLength;
  if (packetLength * 8 * COPIES_PER_BIT > CARRIER_CAPACITY) return null;
  const packet = readPacket(pixels, strideWidth, regionWidth, regionHeight, carrierOrder, packetLength, originX, originY);
  const body = packet.slice(4, 6 + messageLength);
  const storedCrc = (packet[6 + messageLength] << 8) | packet[7 + messageLength];
  if (crc16(body) !== storedCrc) return null;

  let message = "";
  for (let i = 0; i < messageLength; i++) {
    const code = packet[6 + i];
    if (code < 0x20 || code > 0x7e) return null;
    message += String.fromCharCode(code);
  }
  return { message, blocksChecked: packetLength * 8 * COPIES_PER_BIT };
}

function noWatermark(reason = "No image watermark found. Check the selected image and passphrase.") {
  return { detected: false, reason };
}

export async function embedImageWatermark({ pixels, width, height, message, key }) {
  validateImage(pixels, width, height);
  if (!key || key.length < 4) throw new Error("Use a passphrase of at least four characters.");
  const packet = createPacket(message);
  const bits = toBits(packet);
  const requiredCarriers = bits.length * COPIES_PER_BIT;
  if (requiredCarriers > CARRIER_CAPACITY) {
    throw new Error("The image is too small for this message at the selected Sierpiński carrier redundancy.");
  }

  const carrierOrder = await createCarrierOrder(key);
  const output = new Uint8ClampedArray(pixels);
  let carrierIndex = 0;
  for (const bit of bits) {
    for (let copy = 0; copy < COPIES_PER_BIT; copy++) {
      const encodedCarrier = carrierOrder[carrierIndex++];
      const nodeIndex = Math.floor(encodedCarrier / LANES_PER_NODE);
      const lane = encodedCarrier % LANES_PER_NODE;
      const bounds = getPatchBounds(nodeIndex, width, height);
      if (bounds.x1 - bounds.x0 < 4 || bounds.y1 - bounds.y0 < 6) {
        throw new Error("The image is too small for the Sierpiński carrier blocks.");
      }
      embedCarrier(output, width, bounds, lane, bit);
    }
  }

  return {
    pixels: output,
    width,
    height,
    message,
    bitsEmbedded: bits.length,
    blocksEmbedded: carrierIndex,
    copiesPerBit: COPIES_PER_BIT,
    method: "keyed Sierpiński-triangle block spread"
  };
}

async function detectWithinCrop(pixels, width, height, carrierOrder) {
  const decoded = decodePacket(pixels, width, width, height, carrierOrder);
  if (!decoded) return null;
  return {
    detected: true,
    message: decoded.message,
    copies: COPIES_PER_BIT,
    blocksChecked: decoded.blocksChecked,
    method: "keyed Sierpiński-triangle block spread"
  };
}

async function searchScreenshotRegion(pixels, width, height, carrierOrder) {
  const aspect = width / height;
  // BitChat screenshots usually contain the image as a large inset preview.
  // Search likely display sizes and offsets without copying each candidate crop.
  const fractions = [0.705, 0.70, 0.71, 0.69, 0.715, 0.685, 0.72, 0.675, 0.725, 0.65, 0.75, 0.60, 0.80, 0.55, 0.85, 0.90, 0.95];
  for (const fraction of fractions) {
    const cropWidth = Math.round(width * fraction);
    const cropHeight = Math.round(cropWidth / aspect);
    if (cropWidth < GRID_SIZE * 6 || cropHeight < GRID_SIZE * 6 ||
        cropWidth > width || cropHeight > height) continue;
    const maxX = width - cropWidth;
    const maxY = height - cropHeight;
    const stepX = Math.max(4, Math.round(cropWidth / 40));
    const stepY = Math.max(4, Math.round(cropHeight / 40));
    const xs = new Set([0, maxX]);
    const ys = new Set([0, maxY]);
    for (let x = 0; x <= maxX; x += stepX) xs.add(x);
    for (let y = 0; y <= maxY; y += stepY) ys.add(y);
    for (const y of ys) {
      for (const x of xs) {
        const decoded = decodePacket(pixels, width, cropWidth, cropHeight, carrierOrder, x, y);
        if (decoded) {
          return {
            detected: true,
            message: decoded.message,
            copies: COPIES_PER_BIT,
            blocksChecked: decoded.blocksChecked,
            method: "keyed Sierpiński-triangle block spread",
            screenshotCrop: { x, y, width: cropWidth, height: cropHeight }
          };
        }
      }
    }
  }
  return null;
}

export async function detectImageWatermark({ pixels, width, height, key, searchScreenshot = true }) {
  validateImage(pixels, width, height);
  if (!key || key.length < 4) throw new Error("Enter the same passphrase used during encoding.");
  const carrierOrder = await createCarrierOrder(key);
  const direct = await detectWithinCrop(pixels, width, height, carrierOrder);
  if (direct) return direct;
  if (searchScreenshot) {
    const found = await searchScreenshotRegion(pixels, width, height, carrierOrder);
    if (found) return found;
  }
  return noWatermark("No Sierpiński image watermark found. The image may have been recompressed, resized, cropped, or displayed inside a screenshot whose image region could not be located.");
}
