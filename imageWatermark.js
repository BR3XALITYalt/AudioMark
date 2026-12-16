const MAX_MESSAGE_BYTES = 32;
const MAGIC = [0x41, 0x4d, 0x49, 0x4d];
const VERSION = 1;
const COPIES_PER_BIT = 3;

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

function gcd(a, b) {
  while (b !== 0) {
    const remainder = a % b;
    a = b;
    b = remainder;
  }
  return a;
}

function countOpaquePixels(pixels, width, height) {
  let count = 0;
  for (let pixel = 0; pixel < width * height; pixel++) {
    if (pixels[pixel * 4 + 3] === 255) count++;
  }
  return count;
}

async function makePermutation(key, width, height) {
  if (!globalThis.crypto?.subtle) {
    throw new Error("Web Crypto is unavailable. Open AudioMark over HTTPS or localhost.");
  }

  const totalPixels = width * height;
  const material = new TextEncoder().encode(
    key + "\u0000" + width + "x" + height + "\u0000AudioMark-Image-v1"
  );
  const digest = await crypto.subtle.digest("SHA-256", material);
  const view = new DataView(digest);

  const start = view.getUint32(0, true) % totalPixels;
  let step = view.getUint32(4, true) % totalPixels || 1;
  while (gcd(step, totalPixels) !== 1) {
    step = (step + 1) % totalPixels || 1;
  }

  return { start, step, totalPixels };
}

function createRgbSlotIterator(pixels, permutation) {
  let cursor = 0;
  let pixel = -1;
  let channel = 3;

  return {
    next() {
      if (channel >= 3) {
        let found = false;
        while (cursor < permutation.totalPixels) {
          const candidate =
            (permutation.start + cursor * permutation.step) % permutation.totalPixels;
          cursor++;

          if (pixels[candidate * 4 + 3] === 255) {
            pixel = candidate;
            channel = 0;
            found = true;
            break;
          }
        }

        if (!found) {
          throw new Error("The image does not contain enough fully opaque pixels.");
        }
      }

      return pixel * 4 + channel++;
    }
  };
}

function readBytes(pixels, permutation, byteCount) {
  const bytes = new Uint8Array(byteCount);
  const slots = createRgbSlotIterator(pixels, permutation);

  for (let bitIndex = 0; bitIndex < byteCount * 8; bitIndex++) {
    let ones = 0;
    for (let copy = 0; copy < COPIES_PER_BIT; copy++) {
      ones += pixels[slots.next()] & 1;
    }
    const bit = ones >= 2 ? 1 : 0;
    bytes[Math.floor(bitIndex / 8)] |= bit << (7 - (bitIndex % 8));
  }

  return bytes;
}

function validateImage(pixels, width, height) {
  const isPixelArray =
    pixels instanceof Uint8Array || pixels instanceof Uint8ClampedArray;

  if (!isPixelArray || pixels.length !== width * height * 4) {
    throw new Error("The selected image does not contain usable pixel data.");
  }
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    throw new Error("The image dimensions are invalid.");
  }
}

export async function embedImageWatermark({ pixels, width, height, message, key }) {
  validateImage(pixels, width, height);
  if (!key || key.length < 4) {
    throw new Error("Use a passphrase of at least four characters.");
  }

  const packet = createPacket(message);
  const bits = toBits(packet);
  const opaquePixels = countOpaquePixels(pixels, width, height);
  const availableSlots = opaquePixels * 3;
  const requiredSlots = bits.length * COPIES_PER_BIT;

  if (requiredSlots > availableSlots) {
    throw new Error("This image is too small or does not have enough opaque pixels for the watermark.");
  }

  const permutation = await makePermutation(key, width, height);
  const slots = createRgbSlotIterator(pixels, permutation);
  const output = new Uint8ClampedArray(pixels);

  for (let bitIndex = 0; bitIndex < bits.length; bitIndex++) {
    for (let copy = 0; copy < COPIES_PER_BIT; copy++) {
      const dataIndex = slots.next();
      output[dataIndex] = (output[dataIndex] & 0xfe) | bits[bitIndex];
    }
  }

  return {
    pixels: output,
    width,
    height,
    message,
    bitsEmbedded: bits.length
  };
}

export async function detectImageWatermark({ pixels, width, height, key }) {
  validateImage(pixels, width, height);
  if (!key || key.length < 4) {
    throw new Error("Enter the same passphrase used during encoding.");
  }

  const opaquePixels = countOpaquePixels(pixels, width, height);
  const permutation = await makePermutation(key, width, height);
  if (opaquePixels * 3 < 6 * 8 * COPIES_PER_BIT) {
    return {
      detected: false,
      reason: "No image watermark found. The image may be too small or the passphrase may be incorrect."
    };
  }

  const header = readBytes(pixels, permutation, 6);
  const magicMatches = MAGIC.every((value, index) => header[index] === value);
  const messageLength = header[5];

  if (!magicMatches || header[4] !== VERSION ||
      messageLength < 1 || messageLength > MAX_MESSAGE_BYTES) {
    return {
      detected: false,
      reason: "No image watermark found. Check the selected image and passphrase."
    };
  }

  const packetLength = 8 + messageLength;
  if (packetLength * 8 * COPIES_PER_BIT > opaquePixels * 3) {
    return {
      detected: false,
      reason: "No image watermark found. The image may have been resized or recompressed."
    };
  }

  const packet = readBytes(pixels, permutation, packetLength);
  const body = packet.slice(4, 6 + messageLength);
  const storedCrc = (packet[6 + messageLength] << 8) |
    packet[7 + messageLength];

  if (crc16(body) !== storedCrc) {
    return {
      detected: false,
      reason: "No image watermark found. The image may have been changed or the passphrase may be incorrect."
    };
  }

  let message = "";
  for (let i = 0; i < messageLength; i++) {
    const code = packet[6 + i];
    if (code < 0x20 || code > 0x7e) {
      return {
        detected: false,
        reason: "No image watermark found. Check the selected image and passphrase."
      };
    }
    message += String.fromCharCode(code);
  }

  return {
    detected: true,
    message,
    copies: COPIES_PER_BIT
  };
}
