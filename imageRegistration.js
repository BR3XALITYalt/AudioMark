const MARKER_ROWS = 3;
const MARKER_COLUMNS = 3;
const MARKER_GRID_SIZE = 16;
const MARKER_CHIP_SIZE = 2;
const MARKER_RADIUS = MARKER_GRID_SIZE * MARKER_CHIP_SIZE / 2;
const MARKER_STRENGTH = 1.15;
const GRID_X = [0.14, 0.50, 0.86];
const GRID_Y = [0.12, 0.50, 0.88];

function makeRandom(seedBytes) {
  const view = new DataView(seedBytes.buffer, seedBytes.byteOffset, seedBytes.byteLength);
  let state = view.getUint32(0, true) || 0x6d2b79f5;
  return {
    next() {
      state ^= state << 13;
      state ^= state >>> 17;
      state ^= state << 5;
      return state >>> 0;
    }
  };
}

async function createMarkerCodes(key) {
  if (!globalThis.crypto?.subtle) {
    throw new Error("Web Crypto is unavailable. Open AutoMark over HTTPS or localhost.");
  }

  const codes = [];
  for (let markerId = 0; markerId < MARKER_ROWS * MARKER_COLUMNS; markerId++) {
    const material = new TextEncoder().encode(
      key + "\\u0000AudioMark-invisible-registration-v6:" + markerId
    );
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", material));
    const random = makeRandom(digest);
    const base = new Int8Array(8 * 8);

    // Make each keyed patch invariant under horizontal/vertical reflection
    // and quarter-turn rotation while retaining a noise-like 2D code.
    for (let row = 0; row < 8; row++) {
      for (let column = row; column < 8; column++) {
        const value = (random.next() & 1) === 0 ? -1 : 1;
        base[row * 8 + column] = value;
        base[column * 8 + row] = value;
      }
    }

    const code = new Int8Array(MARKER_GRID_SIZE * MARKER_GRID_SIZE);
    for (let row = 0; row < MARKER_GRID_SIZE; row++) {
      for (let column = 0; column < MARKER_GRID_SIZE; column++) {
        const baseRow = Math.min(row, MARKER_GRID_SIZE - 1 - row);
        const baseColumn = Math.min(column, MARKER_GRID_SIZE - 1 - column);
        code[row * MARKER_GRID_SIZE + column] = base[baseRow * 8 + baseColumn];
      }
    }
    codes.push(code);
  }
  return codes;
}

function sourceBounds(x, y, size, width, height, gridWidth, gridHeight) {
  const x0 = Math.floor(x * width / gridWidth);
  const x1 = Math.max(x0 + 1, Math.floor((x + size) * width / gridWidth));
  const y0 = Math.floor(y * height / gridHeight);
  const y1 = Math.max(y0 + 1, Math.floor((y + size) * height / gridHeight));
  return {
    x0,
    x1: Math.min(width, x1),
    y0,
    y1: Math.min(height, y1)
  };
}

function ditheredStep(delta, x, y) {
  const magnitude = Math.abs(delta);
  const whole = Math.floor(magnitude);
  const fraction = magnitude - whole;
  let hash = Math.imul(x + 1, 0x9e3779b1) ^
    Math.imul(y + 1, 0x85ebca6b);
  hash = Math.imul(hash ^ (hash >>> 16), 0x7feb352d);
  hash = Math.imul(hash ^ (hash >>> 15), 0x846ca68b);
  hash ^= hash >>> 16;
  const extra = (hash >>> 0) / 0x100000000 < fraction ? 1 : 0;
  return Math.sign(delta) * (whole + extra);
}

export function createImageSyncMask(gridWidth, gridHeight) {
  const mask = new Uint8Array(gridWidth * gridHeight);
  for (let row = 0; row < MARKER_ROWS; row++) {
    for (let column = 0; column < MARKER_COLUMNS; column++) {
      const centerX = Math.round(GRID_X[column] * (gridWidth - 1));
      const centerY = Math.round(GRID_Y[row] * (gridHeight - 1));
      const left = centerX - MARKER_RADIUS;
      const top = centerY - MARKER_RADIUS;
      for (let y = Math.max(0, top); y < Math.min(gridHeight, top + MARKER_GRID_SIZE * MARKER_CHIP_SIZE); y++) {
        for (let x = Math.max(0, left); x < Math.min(gridWidth, left + MARKER_GRID_SIZE * MARKER_CHIP_SIZE); x++) {
          mask[y * gridWidth + x] = 1;
        }
      }
    }
  }
  return mask;
}

export async function embedImageSyncMarkers({
  pixels, originalPixels = pixels, width, height, gridWidth, gridHeight, key
}) {
  const codes = await createMarkerCodes(key);

  for (let row = 0; row < MARKER_ROWS; row++) {
    for (let column = 0; column < MARKER_COLUMNS; column++) {
      const markerId = row * MARKER_COLUMNS + column;
      const centerX = Math.round(GRID_X[column] * (gridWidth - 1));
      const centerY = Math.round(GRID_Y[row] * (gridHeight - 1));
      const left = centerX - MARKER_RADIUS;
      const top = centerY - MARKER_RADIUS;
      const code = codes[markerId];

      for (let chipY = 0; chipY < MARKER_GRID_SIZE; chipY++) {
        for (let chipX = 0; chipX < MARKER_GRID_SIZE; chipX++) {
          const polarity = code[chipY * MARKER_GRID_SIZE + chipX];
          const bounds = sourceBounds(
            left + chipX * MARKER_CHIP_SIZE,
            top + chipY * MARKER_CHIP_SIZE,
            MARKER_CHIP_SIZE,
            width, height, gridWidth, gridHeight
          );

          // Signed modulation: both code polarities carry energy. This
          // gives the registration matcher twice the signal of one-sided
          // modulation at the same per-pixel change.
          for (let py = bounds.y0; py < bounds.y1; py++) {
            let offset = (py * width + bounds.x0) * 4;
            for (let px = bounds.x0; px < bounds.x1; px++, offset += 4) {
              if (pixels[offset + 3] === 0) continue;
              const adjustment = polarity * ditheredStep(MARKER_STRENGTH, px, py);
              if (adjustment === 0) continue;

              if (
                Math.abs(pixels[offset] + adjustment - originalPixels[offset]) > 4 ||
                Math.abs(pixels[offset + 1] + adjustment - originalPixels[offset + 1]) > 4 ||
                Math.abs(pixels[offset + 2] + adjustment - originalPixels[offset + 2]) > 4
              ) continue;

              pixels[offset] = Math.max(0, Math.min(255, pixels[offset] + adjustment));
              pixels[offset + 1] = Math.max(0, Math.min(255, pixels[offset + 1] + adjustment));
              pixels[offset + 2] = Math.max(0, Math.min(255, pixels[offset + 2] + adjustment));
            }
          }
        }
      }
    }
  }

  return {
    count: MARKER_ROWS * MARKER_COLUMNS,
    chipSize: MARKER_CHIP_SIZE,
    strength: MARKER_STRENGTH
  };
}
