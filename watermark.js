const CHIPS_PER_BIT = 512;
const CHIP_RATE = 11025;
const BLOCK_SECONDS = CHIPS_PER_BIT / CHIP_RATE;
const MAX_MESSAGE_BYTES = 32;
const PACKET_BITS = 40 * 8;
const QUIET_FLOOR = 0.0008;
const MAX_ADDITION_RMS = 0.004;

const SYNC = [0xA7, 0xD3, 0xC9, 0x5B];
const VERSION = 1;

function mix32(value) {
  value = Math.imul(value ^ (value >>> 16), 0x21f0aaad);
  value = Math.imul(value ^ (value >>> 15), 0x735a2d97);
  return (value ^ (value >>> 15)) >>> 0;
}

function xoshiro128(seedWords, position) {
  const multipliers = [0x9e3779b1, 0x85ebca77, 0xc2b2ae3d, 0x27d4eb2f];
  const s = seedWords.map((word, index) =>
    mix32(word ^ Math.imul(position + 1, multipliers[index]))
  );

  if ((s[0] | s[1] | s[2] | s[3]) === 0) s[0] = 1;

  const rotl = (value, count) =>
    ((value << count) | (value >>> (32 - count))) >>> 0;

  return function nextUint32() {
    const result = Math.imul(rotl(Math.imul(s[1], 5) >>> 0, 7), 9) >>> 0;
    const t = (s[1] << 9) >>> 0;

    s[2] = (s[2] ^ s[0]) >>> 0;
    s[3] = (s[3] ^ s[1]) >>> 0;
    s[1] = (s[1] ^ s[2]) >>> 0;
    s[0] = (s[0] ^ s[3]) >>> 0;
    s[2] = (s[2] ^ t) >>> 0;
    s[3] = rotl(s[3], 11);

    return result;
  };
}

async function deriveKeyWords(key) {
  if (!globalThis.crypto?.subtle) {
    throw new Error("Web Crypto is unavailable. Open AudioMark over HTTPS or localhost.");
  }

  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(key)
  );
  const view = new DataView(digest);

  return [
    view.getUint32(0, true),
    view.getUint32(4, true),
    view.getUint32(8, true),
    view.getUint32(12, true)
  ];
}

function makeBiquad(type, frequency, sampleRate, q = Math.SQRT1_2) {
  const omega = 2 * Math.PI * frequency / sampleRate;
  const cosine = Math.cos(omega);
  const alpha = Math.sin(omega) / (2 * q);

  let b0;
  let b1;
  let b2;

  if (type === "highpass") {
    b0 = (1 + cosine) / 2;
    b1 = -(1 + cosine);
    b2 = (1 + cosine) / 2;
  } else {
    b0 = (1 - cosine) / 2;
    b1 = 1 - cosine;
    b2 = (1 - cosine) / 2;
  }

  const a0 = 1 + alpha;
  const a1 = -2 * cosine;
  const a2 = 1 - alpha;

  return {
    b0: b0 / a0,
    b1: b1 / a0,
    b2: b2 / a0,
    a1: a1 / a0,
    a2: a2 / a0,
    x1: 0,
    x2: 0,
    y1: 0,
    y2: 0,
    process(input) {
      const output =
        this.b0 * input +
        this.b1 * this.x1 +
        this.b2 * this.x2 -
        this.a1 * this.y1 -
        this.a2 * this.y2;

      this.x2 = this.x1;
      this.x1 = input;
      this.y2 = this.y1;
      this.y1 = output;

      return output;
    }
  };
}

function filterBand(input, sampleRate) {
  const highpass = makeBiquad("highpass", 1200, sampleRate);
  const lowpass = makeBiquad("lowpass", Math.min(5100, sampleRate * 0.42), sampleRate);
  const output = new Float32Array(input.length);

  for (let i = 0; i < input.length; i++) {
    output[i] = lowpass.process(highpass.process(input[i]));
  }

  return output;
}

function makeCarrier(seedWords, bitPosition, length, sampleRate, detector = false) {
  const random = xoshiro128(seedWords, bitPosition);
  const highpass = makeBiquad("highpass", 1200, sampleRate);
  const lowpass = makeBiquad("lowpass", Math.min(5100, sampleRate * 0.42), sampleRate);
  const carrier = new Float32Array(length);

  let currentChip = -1;
  let chipValue = 1;
  let energy = 0;

  for (let i = 0; i < length; i++) {
    const chipIndex = Math.min(
      CHIPS_PER_BIT - 1,
      Math.floor(i * CHIPS_PER_BIT / length)
    );

    if (chipIndex !== currentChip) {
      chipValue = (random() & 1) === 0 ? -1 : 1;
      currentChip = chipIndex;
    }

    let value = lowpass.process(highpass.process(chipValue));

    const fadeLength = Math.max(8, Math.floor(length * 0.035));
    const edgeDistance = Math.min(i + 1, length - i);
    if (edgeDistance < fadeLength) {
      const fade = 0.5 - 0.5 * Math.cos(Math.PI * edgeDistance / fadeLength);
      value *= fade;
    }

    carrier[i] = value;
    energy += value * value;
  }

  const rms = Math.sqrt(energy / Math.max(1, length));
  if (rms > 0) {
    const scale = 1 / rms;
    for (let i = 0; i < length; i++) carrier[i] *= scale;
  }

  return detector ? filterBand(carrier, sampleRate) : carrier;
}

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

  const payload = new Uint8Array(MAX_MESSAGE_BYTES);

  for (let i = 0; i < message.length; i++) {
    const code = message.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) {
      throw new Error("Use printable ASCII only (characters 32 through 126).");
    }
    payload[i] = code;
  }

  const body = new Uint8Array(2 + MAX_MESSAGE_BYTES);
  body[0] = VERSION;
  body[1] = message.length;
  body.set(payload, 2);

  const checksum = crc16(body);
  const packet = new Uint8Array(40);
  packet.set(SYNC, 0);
  packet.set(body, 4);
  packet[38] = (checksum >>> 8) & 0xff;
  packet[39] = checksum & 0xff;

  const bits = new Uint8Array(PACKET_BITS);
  for (let byteIndex = 0; byteIndex < packet.length; byteIndex++) {
    for (let bit = 0; bit < 8; bit++) {
      bits[byteIndex * 8 + bit] = (packet[byteIndex] >>> (7 - bit)) & 1;
    }
  }

  return bits;
}

function blockBounds(blockIndex, sampleRate) {
  const start = Math.round(blockIndex * BLOCK_SECONDS * sampleRate);
  const end = Math.round((blockIndex + 1) * BLOCK_SECONDS * sampleRate);
  return { start, end, length: end - start };
}

function makeMonoBlock(channels, start, length) {
  const mono = new Float32Array(length);
  const scale = 1 / channels.length;

  for (let i = 0; i < length; i++) {
    let sample = 0;
    for (const channel of channels) sample += channel[start + i] || 0;
    mono[i] = sample * scale;
  }

  return mono;
}

function getRepeatCount(frameCount, sampleRate) {
  return Math.floor(frameCount / (sampleRate * BLOCK_SECONDS * PACKET_BITS));
}

function getCarrier(cache, seedWords, bitPosition, length, sampleRate, detector) {
  const cacheKey = bitPosition + ":" + length + ":" + (detector ? "d" : "e");
  let carrier = cache.get(cacheKey);

  if (!carrier) {
    carrier = makeCarrier(seedWords, bitPosition, length, sampleRate, detector);
    cache.set(cacheKey, carrier);
  }

  return carrier;
}

export async function embedWatermark({
  channels,
  sampleRate,
  message,
  key,
  strength = 0.018,
  onProgress = () => {}
}) {
  if (!Array.isArray(channels) || channels.length === 0 || !channels[0]?.length) {
    throw new Error("The selected audio file contains no usable audio.");
  }
  if (sampleRate < 16000) {
    throw new Error("AudioMark requires a sample rate of at least 16 kHz.");
  }
  if (!key || key.length < 4) {
    throw new Error("Use a passphrase of at least four characters.");
  }

  const bits = createPacket(message);
  const frameCount = channels[0].length;
  const repeats = getRepeatCount(frameCount, sampleRate);

  if (repeats < 1) {
    throw new Error("This track is too short. The first complete watermark packet needs about 14.9 seconds.");
  }

  const seedWords = await deriveKeyWords(key);
  const output = channels.map(channel => new Float32Array(channel));
  const totalBlocks = repeats * PACKET_BITS;
  const carrierCache = new Map();

  let peak = 0;
  for (const channel of channels) {
    for (let i = 0; i < channel.length; i++) {
      peak = Math.max(peak, Math.abs(channel[i]));
    }
  }

  // Reserve headroom for the added, band-limited noise-like carrier.
  const headroom = peak > 0.984 ? 0.984 / peak : 1;
  const stats = { repeats, blocksEmbedded: 0, quietBlocksSkipped: 0, headroom };

  for (let block = 0; block < totalBlocks; block++) {
    const { start, end, length } = blockBounds(block, sampleRate);
    const mono = makeMonoBlock(channels, start, length);
    const band = filterBand(mono, sampleRate);

    let energy = 0;
    for (let i = 0; i < band.length; i++) energy += band[i] * band[i];
    const bandRms = Math.sqrt(energy / Math.max(1, band.length));

    if (bandRms >= QUIET_FLOOR) {
      const bitPosition = block % PACKET_BITS;
      const carrier = getCarrier(
        carrierCache, seedWords, bitPosition, length, sampleRate, false
      );
      const bitSign = bits[bitPosition] ? 1 : -1;
      const gain = Math.min(bandRms * strength, MAX_ADDITION_RMS);

      for (const channel of output) {
        for (let i = 0; i < length; i++) {
          const index = start + i;
          channel[index] = channel[index] * headroom +
            bitSign * carrier[i] * gain;
        }
      }

      stats.blocksEmbedded++;
    } else {
      stats.quietBlocksSkipped++;
      for (const channel of output) {
        for (let i = start; i < end; i++) channel[i] *= headroom;
      }
    }

    if (block % 16 === 0 || block === totalBlocks - 1) {
      onProgress((block + 1) / totalBlocks);
      await new Promise(resolve => setTimeout(resolve, 0));
    }
  }

  // Apply the same small headroom adjustment to samples outside full packets.
  const processedFrames = blockBounds(totalBlocks, sampleRate).start;
  if (headroom !== 1) {
    for (const channel of output) {
      for (let i = processedFrames; i < channel.length; i++) channel[i] *= headroom;
    }
  }

  return {
    channels: output,
    sampleRate,
    message,
    repeats,
    blocksEmbedded: stats.blocksEmbedded,
    quietBlocksSkipped: stats.quietBlocksSkipped,
    headroom
  };
}

export async function detectWatermark({
  channels,
  sampleRate,
  key,
  onProgress = () => {}
}) {
  if (!Array.isArray(channels) || channels.length === 0 || !channels[0]?.length) {
    throw new Error("The selected audio file contains no usable audio.");
  }
  if (sampleRate < 16000) {
    throw new Error("AudioMark requires a sample rate of at least 16 kHz.");
  }
  if (!key || key.length < 4) {
    throw new Error("Enter the same passphrase used during encoding.");
  }

  const frameCount = channels[0].length;
  const repeats = getRepeatCount(frameCount, sampleRate);

  if (repeats < 1) {
    throw new Error("The selected file is too short to contain a complete AudioMark packet.");
  }

  const seedWords = await deriveKeyWords(key);
  const carrierCache = new Map();
  const sums = new Float64Array(PACKET_BITS);
  const counts = new Uint32Array(PACKET_BITS);
  const totalBlocks = repeats * PACKET_BITS;

  for (let block = 0; block < totalBlocks; block++) {
    const { start, length } = blockBounds(block, sampleRate);
    const mono = makeMonoBlock(channels, start, length);
    const band = filterBand(mono, sampleRate);

    let signalEnergy = 0;
    for (let i = 0; i < band.length; i++) signalEnergy += band[i] * band[i];

    const bitPosition = block % PACKET_BITS;
    if (signalEnergy > QUIET_FLOOR * QUIET_FLOOR * length) {
      const reference = getCarrier(
        carrierCache, seedWords, bitPosition, length, sampleRate, true
      );

      let dot = 0;
      let referenceEnergy = 0;

      for (let i = 0; i < length; i++) {
        dot += band[i] * reference[i];
        referenceEnergy += reference[i] * reference[i];
      }

      const score = dot / Math.sqrt(
        Math.max(1e-20, signalEnergy * referenceEnergy)
      );

      sums[bitPosition] += score;
      counts[bitPosition]++;
    }

    if (block % 16 === 0 || block === totalBlocks - 1) {
      onProgress((block + 1) / totalBlocks);
      await new Promise(resolve => setTimeout(resolve, 0));
    }
  }

  const scores = new Float64Array(PACKET_BITS);
  const decodedBits = new Uint8Array(PACKET_BITS);

  for (let i = 0; i < PACKET_BITS; i++) {
    scores[i] = counts[i] ? sums[i] / counts[i] : 0;
    decodedBits[i] = scores[i] > 0 ? 1 : 0;
  }

  const packet = new Uint8Array(40);
  for (let byteIndex = 0; byteIndex < packet.length; byteIndex++) {
    let value = 0;
    for (let bit = 0; bit < 8; bit++) {
      value = (value << 1) | decodedBits[byteIndex * 8 + bit];
    }
    packet[byteIndex] = value;
  }

  for (let i = 0; i < SYNC.length; i++) {
    if (packet[i] !== SYNC[i]) {
      return {
        detected: false,
        reason: "No matching watermark signature was found.",
        repeats
      };
    }
  }

  if (packet[4] !== VERSION) {
    return {
      detected: false,
      reason: "A signature-like pattern was found, but its version is unsupported.",
      repeats
    };
  }

  const length = packet[5];
  if (length < 1 || length > MAX_MESSAGE_BYTES) {
    return {
      detected: false,
      reason: "The detected packet has an invalid message length.",
      repeats
    };
  }

  const body = packet.slice(4, 38);
  const storedCrc = (packet[38] << 8) | packet[39];
  if (crc16(body) !== storedCrc) {
    return {
      detected: false,
      reason: "A possible watermark was found, but its integrity check failed.",
      repeats
    };
  }

  let message = "";
  for (let i = 0; i < length; i++) {
    const code = packet[6 + i];
    if (code < 0x20 || code > 0x7e) {
      return {
        detected: false,
        reason: "The packet passed its header check but contains invalid ASCII.",
        repeats
      };
    }
    message += String.fromCharCode(code);
  }

  const syncScore = scores.slice(0, 32).reduce((sum, score, index) => {
    const expected = (SYNC[Math.floor(index / 8)] >>> (7 - (index % 8))) & 1;
    return sum + (expected ? score : -score);
  }, 0) / 32;

  onProgress(1);

  return {
    detected: true,
    message,
    repeats,
    syncScore,
    blocksUsed: counts.reduce((sum, count) => sum + count, 0)
  };
}
