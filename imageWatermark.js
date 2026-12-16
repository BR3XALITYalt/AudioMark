const MAX_MESSAGE_BYTES = 32;
const MAGIC = [0x41, 0x4d, 0x49, 0x4d];
const VERSION = 2;
const COPIES_PER_BIT = 3;

// Four-by-four low-frequency DCT basis, spread across keyed image regions.
const BLOCK_SIZE = 4;
const FREQUENCY_X = 1;
const FREQUENCY_Y = 1;
const TARGET_CORRELATION = 9;
const GRID_SITE_BUDGET = 4608;

const BASIS = (() => {
  const values = [];
  for (let y = 0; y < BLOCK_SIZE; y++) {
    for (let x = 0; x < BLOCK_SIZE; x++) {
      values.push(
        Math.cos(Math.PI * (2 * x + 1) * FREQUENCY_X / (2 * BLOCK_SIZE)) *
        Math.cos(Math.PI * (2 * y + 1) * FREQUENCY_Y / (2 * BLOCK_SIZE))
      );
    }
  }
  return values;
})();
const BASIS_ENERGY = BASIS.reduce((sum, value) => sum + value * value, 0);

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
    throw new Error("The message must be 32 ASCII characters or fewer.");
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
  for (let byteIndex = 0; byteIndex < packet.length; byteIndex++) {
    for (let bit = 0; bit < 8; bit++) {
      bits[byteIndex * 8 + bit] = (packet[byteIndex] >>> (7 - bit)) & 1;
    }
  }
  return bits;
}

function validateImage(pixels, width, height) {
  const isPixelArray =
    pixels instanceof Uint8Array || pixels instanceof Uint8ClampedArray;

  if (!isPixelArray || pixels.length !== width * height * 4) {
    throw new Error("The selected image does not contain usable pixel data.");
  }
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 32 || height < 32) {
    throw new Error("The image is too small for a robust watermark.");
  }
}

async function createSiteOrder(key, width, height) {
  if (!globalThis.crypto?.subtle) {
    throw new Error("Web Crypto is unavailable. Open AudioMark over HTTPS or localhost.");
  }

  const material = new TextEncoder().encode(key + "\u0000AudioMark-Image-DCT-v2");
  const digest = await crypto.subtle.digest("SHA-256", material);
  const view = new DataView(digest);
  let state = view.getUint32(0, true) || 0x6d2b79f5;

  const aspect = width / height;
  const columns = Math.max(24, Math.round(Math.sqrt(GRID_SITE_BUDGET * aspect)));
  const rows = Math.max(24, Math.ceil(GRID_SITE_BUDGET / columns));
  const count = columns * rows;
  const order = new Uint32Array(count);
  for (let i = 0; i < count; i++) order[i] = i;

  const randomUint = () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return state >>> 0;
  };

  for (let i = count - 1; i > 0; i--) {
    const j = randomUint() % (i + 1);
    const temporary = order[i];
    order[i] = order[j];
    order[j] = temporary;
  }

  return { order, columns, rows };
}

function getSiteRect(siteIndex, siteOrder, width, height) {
  const column = siteIndex % siteOrder.columns;
  const row = Math.floor(siteIndex / siteOrder.columns);
  const side = Math.min(width, height) / 40;
  const left = side / 2 + (column / Math.max(1, siteOrder.columns - 1)) * (width - side);
  const top = side / 2 + (row / Math.max(1, siteOrder.rows - 1)) * (height - side);
  return { left: left - side / 2, top: top - side / 2, side };
}

function samplePixel(pixels, width, x, y) {
  const px = Math.max(0, Math.min(width - 1, Math.round(x)));
  const py = Math.max(0, Math.min(pixels.length / 4 / width - 1, Math.round(y)));
  const offset = (py * width + px) * 4;
  return {
    offset,
    luminance:
      0.299 * pixels[offset] +
      0.587 * pixels[offset + 1] +
      0.114 * pixels[offset + 2]
  };
}

function getBlockSamples(pixels, width, height, rect) {
  const samples = new Array(BLOCK_SIZE * BLOCK_SIZE);
  for (let y = 0; y < BLOCK_SIZE; y++) {
    for (let x = 0; x < BLOCK_SIZE; x++) {
      const px = rect.left + (x + 0.5) * rect.side / BLOCK_SIZE;
      const py = rect.top + (y + 0.5) * rect.side / BLOCK_SIZE;
      samples[y * BLOCK_SIZE + x] = samplePixel(pixels, width, px, py);
    }
  }
  return samples;
}

function blockCorrelation(samples) {
  let mean = 0;
  for (const sample of samples) mean += sample.luminance;
  mean /= samples.length;

  let score = 0;
  for (let i = 0; i < samples.length; i++) {
    score += (samples[i].luminance - mean) * BASIS[i];
  }
  return score / BASIS_ENERGY;
}

function embedBlock(output, width, height, siteIndex, siteOrder, bit) {
  const rect = getSiteRect(siteIndex, siteOrder, width, height);
  const samples = getBlockSamples(output, width, height, rect);
  const score = blockCorrelation(samples);
  const target = bit ? TARGET_CORRELATION : -TARGET_CORRELATION;
  const adjustment = Math.max(-18, Math.min(18, target - score));

  for (let i = 0; i < samples.length; i++) {
    const offset = samples[i].offset;
    const delta = adjustment * BASIS[i];
    output[offset] = Math.max(0, Math.min(255, output[offset] + delta));
    output[offset + 1] = Math.max(0, Math.min(255, output[offset + 1] + delta));
    output[offset + 2] = Math.max(0, Math.min(255, output[offset + 2] + delta));
  }
}

function readBlock(output, width, height, siteIndex, siteOrder) {
  const rect = getSiteRect(siteIndex, siteOrder, width, height);
  return blockCorrelation(getBlockSamples(output, width, height, rect));
}

function readPacketBits(pixels, width, height, siteOrder, bitCount) {
  const bytes = new Uint8Array(Math.ceil(bitCount / 8));
  let siteIndex = 0;

  for (let bitIndex = 0; bitIndex < bitCount; bitIndex++) {
    let positive = 0;
    for (let copy = 0; copy < COPIES_PER_BIT; copy++) {
      const score = readBlock(
        pixels,
        width,
        height,
        siteOrder.order[siteIndex++],
        siteOrder
      );
      if (score >= 0) positive++;
    }

    if (positive >= 2) {
      bytes[Math.floor(bitIndex / 8)] |= 1 << (7 - (bitIndex % 8));
    }
  }

  return bytes;
}

function noWatermark(reason = "No image watermark found. Check the selected image and passphrase.") {
  return { detected: false, reason };
}

export async function embedImageWatermark({ pixels, width, height, message, key }) {
  validateImage(pixels, width, height);
  if (!key || key.length < 4) {
    throw new Error("Use a passphrase of at least four characters.");
  }

  const packet = createPacket(message);
  const bits = toBits(packet);
  const requiredSites = bits.length * COPIES_PER_BIT;
  const siteOrder = await createSiteOrder(key, width, height);

  if (requiredSites > siteOrder.order.length) {
    throw new Error("The image does not have enough area for this watermark message.");
  }

  const output = new Uint8ClampedArray(pixels);
  let siteIndex = 0;
  for (const bit of bits) {
    for (let copy = 0; copy < COPIES_PER_BIT; copy++) {
      embedBlock(
        output,
        width,
        height,
        siteOrder.order[siteIndex++],
        siteOrder,
        bit
      );
    }
  }

  return {
    pixels: output,
    width,
    height,
    message,
    bitsEmbedded: bits.length,
    blocksEmbedded: siteIndex,
    copiesPerBit: COPIES_PER_BIT,
    method: "keyed low-frequency block spread"
  };
}

export async function detectImageWatermark({ pixels, width, height, key }) {
  validateImage(pixels, width, height);
  if (!key || key.length < 4) {
    throw new Error("Enter the same passphrase used during encoding.");
  }

  const siteOrder = await createSiteOrder(key, width, height);
  const header = readPacketBits(pixels, width, height, siteOrder, 6 * 8);
  const magicMatches = MAGIC.every((value, index) => header[index] === value);
  const messageLength = header[5];

  if (!magicMatches || header[4] !== VERSION ||
      messageLength < 1 || messageLength > MAX_MESSAGE_BYTES) {
    return noWatermark();
  }

  const packetLength = 8 + messageLength;
  const packet = readPacketBits(pixels, width, height, siteOrder, packetLength * 8);
  const body = packet.slice(4, 6 + messageLength);
  const storedCrc = (packet[6 + messageLength] << 8) |
    packet[7 + messageLength];

  if (crc16(body) !== storedCrc) {
    return noWatermark("No image watermark found. The image may have been resized, recompressed, or cropped too aggressively.");
  }

  let message = "";
  for (let i = 0; i < messageLength; i++) {
    const code = packet[6 + i];
    if (code < 0x20 || code > 0x7e) return noWatermark();
    message += String.fromCharCode(code);
  }

  return {
    detected: true,
    message,
    copies: COPIES_PER_BIT,
    blocksChecked: packetLength * 8 * COPIES_PER_BIT,
    method: "keyed low-frequency block spread"
  };
}
