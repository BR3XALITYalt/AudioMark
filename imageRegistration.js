const MARKER_ROWS = 3;
const MARKER_COLUMNS = 3;
const MARKER_GRID_SIZE = 16;
const MARKER_CHIP_SIZE = 2;
const MARKER_RADIUS = MARKER_GRID_SIZE * MARKER_CHIP_SIZE / 2;
const MARKER_STRENGTH = 1.00;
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
    throw new Error("Web Crypto is unavailable. Open AudioMark over HTTPS or localhost.");
  }

  const codes = [];
  for (let markerId = 0; markerId < MARKER_ROWS * MARKER_COLUMNS; markerId++) {
    const material = new TextEncoder().encode(
      key + "\\u0000AudioMark-invisible-registration-v6:" + markerId
    );
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", material));
    const random = makeRandom(digest);
    const code = new Int8Array(MARKER_GRID_SIZE * MARKER_GRID_SIZE);
    let positive = 0;
    for (let i = 0; i < code.length; i++) {
      code[i] = (random.next() & 1) === 0 ? -1 : 1;
      positive += code[i] > 0 ? 1 : 0;
    }
    if (positive === 0 || positive === code.length) {
      code[0] = 1;
    }
    codes.push(code);
  }
  return codes;
}

function transformMarkerCode(code, rotation, mirrored) {
  const size = MARKER_GRID_SIZE;
  const output = new Int8Array(code.length);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let sx = x;
      let sy = y;
      if (mirrored) sx = size - 1 - sx;

      if (rotation === 90) {
        [sx, sy] = [sy, size - 1 - sx];
      } else if (rotation === 180) {
        sx = size - 1 - sx;
        sy = size - 1 - sy;
      } else if (rotation === 270) {
        [sx, sy] = [size - 1 - sy, sx];
      }

      output[y * size + x] = code[sy * size + sx];
    }
  }
  return output;
}

function createMarkerVariants(codes) {
  const variants = [];
  for (let rotation = 0; rotation < 360; rotation += 90) {
    for (const mirrored of [false, true]) {
      variants.push({
        rotation,
        mirrored,
        codes: codes.map(code => transformMarkerCode(code, rotation, mirrored))
      });
    }
  }
  return variants;
}

function canonicalSize(width, height) {
  const scale = Math.min(1, 512 / Math.max(width, height));
  return {
    width: Math.max(1, Math.floor(width * scale)),
    height: Math.max(1, Math.floor(height * scale))
  };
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

          for (let py = bounds.y0; py < bounds.y1; py++) {
            let offset = (py * width + bounds.x0) * 4;
            for (let px = bounds.x0; px < bounds.x1; px++, offset += 4) {
              if (pixels[offset + 3] === 0) continue;
              const adjustment = ditheredStep(polarity * MARKER_STRENGTH, px, py);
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

function luminanceAt(pixels, offset) {
  return 0.299 * pixels[offset] + 0.587 * pixels[offset + 1] + 0.114 * pixels[offset + 2];
}

function buildCanonicalLuma(pixels, width, height, gridWidth, gridHeight) {
  const luma = new Float32Array(gridWidth * gridHeight);
  for (let y = 0; y < gridHeight; y++) {
    const y0 = Math.floor(y * height / gridHeight);
    const y1 = Math.max(y0 + 1, Math.floor((y + 1) * height / gridHeight));
    for (let x = 0; x < gridWidth; x++) {
      const x0 = Math.floor(x * width / gridWidth);
      const x1 = Math.max(x0 + 1, Math.floor((x + 1) * width / gridWidth));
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

function sampleLuma(values, width, height, x, y) {
  if (x < 0 || y < 0 || x > width - 1 || y > height - 1) return 0;
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const x1 = Math.min(width - 1, x0 + 1);
  const y1 = Math.min(height - 1, y0 + 1);
  const fx = x - x0;
  const fy = y - y0;
  const top = values[y0 * width + x0] * (1 - fx) + values[y0 * width + x1] * fx;
  const bottom = values[y1 * width + x0] * (1 - fx) + values[y1 * width + x1] * fx;
  return top * (1 - fy) + bottom * fy;
}

function scorePatchAt(luma, width, height, centerX, centerY, chipSize, code, coarse = false) {
  const chipsPerAxis = MARKER_GRID_SIZE;
  const patchSide = chipsPerAxis * chipSize;
  const radius = patchSide / 2;
  if (centerX - radius < 0 || centerY - radius < 0 ||
      centerX + radius > width || centerY + radius > height) {
    return { score: 0, correlation: 0 };
  }

  const sampleStep = coarse ? 2 : 1;
  const values = [];
  const signs = [];
  const coordinates = [];
  const normal = [[0,0,0],[0,0,0],[0,0,0]];
  const rhs = [0,0,0];

  for (let row = 0; row < chipsPerAxis; row += sampleStep) {
    for (let column = 0; column < chipsPerAxis; column += sampleStep) {
      const x = centerX + (column - (chipsPerAxis - 1) / 2) * chipSize;
      const y = centerY + (row - (chipsPerAxis - 1) / 2) * chipSize;
      const value = sampleLuma(luma, width, height, x, y);
      const u = (2 * column / (chipsPerAxis - 1)) - 1;
      const v = (2 * row / (chipsPerAxis - 1)) - 1;
      const basis = [1, u, v];
      values.push(value);
      signs.push(code[row * chipsPerAxis + column]);
      coordinates.push(basis);
      for (let i = 0; i < 3; i++) {
        rhs[i] += basis[i] * value;
        for (let j = 0; j < 3; j++) normal[i][j] += basis[i] * basis[j];
      }
    }
  }

  const trend = solve3(normal, rhs);
  if (!trend) return { score: 0, correlation: 0 };
  let dot = 0;
  let energy = 0;
  for (let i = 0; i < values.length; i++) {
    const basis = coordinates[i];
    const predicted = trend[0] + trend[1] * basis[1] + trend[2] * basis[2];
    const residual = values[i] - predicted;
    dot += residual * signs[i];
    energy += residual * residual;
  }

  return {
    score: dot / values.length,
    correlation: energy > 1e-9 ? dot / Math.sqrt(energy * values.length) : 0
  };
}

function addTopCandidate(list, candidate, limit = 256) {
  const quality = candidate.score * candidate.correlation;
  for (let i = 0; i < list.length; i++) {
    const existing = list[i];
    const separation = Math.max(4, Math.min(candidate.radius, existing.radius) * 0.35);
    if (Math.hypot(candidate.x - existing.x, candidate.y - existing.y) < separation) {
      if (quality > existing.score * existing.correlation) list[i] = candidate;
      list.sort((a, b) => b.score * b.correlation - a.score * a.correlation);
      return;
    }
  }
  list.push(candidate);
  list.sort((a, b) => b.score * b.correlation - a.score * a.correlation);
  if (list.length > limit) list.length = limit;
}

function pruneCandidates(candidates, limit = 4) {
  const sorted = [...candidates].sort(
    (a, b) => b.score * b.correlation - a.score * a.correlation
  );
  const result = [];
  for (const candidate of sorted) {
    const duplicate = result.some(other =>
      Math.hypot(candidate.x - other.x, candidate.y - other.y) <
      Math.max(4, Math.min(candidate.radius, other.radius) * 0.30)
    );
    if (!duplicate) result.push(candidate);
    if (result.length >= limit) break;
  }
  return result;
}

function scanMarkerCandidates(luma, width, height, codes) {
  const variants = createMarkerVariants(codes);
  const candidates = variants.map(() => Array.from({ length: codes.length }, () => []));
  const chipSizes = [1.0, 1.25, 1.5, 1.75, 2.0, 2.25, 2.5];
  const step = 2;

  for (const chipSize of chipSizes) {
    const radius = MARKER_GRID_SIZE * chipSize / 2;
    const margin = Math.ceil(radius);

    for (let centerY = margin; centerY < height - margin; centerY += step) {
      for (let centerX = margin; centerX < width - margin; centerX += step) {
        for (let orientation = 0; orientation < variants.length; orientation++) {
          const variant = variants[orientation];
          for (let markerId = 0; markerId < codes.length; markerId++) {
            const result = scorePatchAt(
              luma, width, height, centerX, centerY,
              chipSize, variant.codes[markerId], true
            );
            if (result.score > 0.04 && result.correlation > 0.14) {
              addTopCandidate(candidates[orientation][markerId], {
                x: centerX,
                y: centerY,
                radius,
                chipSize,
                orientation,
                score: result.score,
                correlation: result.correlation
              });
            }
          }
        }
      }
    }
  }

  return candidates.map((orientationSets, orientation) =>
    orientationSets.map((list, markerId) => {
      const coarse = pruneCandidates(list, 30);
      const refined = [];

      for (const candidate of coarse) {
        for (const chipSize of [
          Math.max(0.8, candidate.chipSize - 0.15),
          candidate.chipSize,
          Math.min(3.0, candidate.chipSize + 0.15)
        ]) {
          const radius = MARKER_GRID_SIZE * chipSize / 2;
          for (let dy = -1; dy <= 1; dy++) {
            for (let dx = -1; dx <= 1; dx++) {
              const x = candidate.x + dx;
              const y = candidate.y + dy;
              const result = scorePatchAt(
                luma, width, height, x, y,
                chipSize, variants[orientation].codes[markerId], false
              );
              if (result.score > 0.08 && result.correlation > 0.20) {
                refined.push({
                  x, y, radius, chipSize, orientation,
                  score: result.score,
                  correlation: result.correlation
                });
              }
            }
          }
        }
      }
      return pruneCandidates(refined, 32);
    })
  );
}

function solve3(matrix, values) {
  const a = matrix.map((row, index) => [...row, values[index]]);
  for (let column = 0; column < 3; column++) {
    let pivot = column;
    for (let row = column + 1; row < 3; row++) {
      if (Math.abs(a[row][column]) > Math.abs(a[pivot][column])) pivot = row;
    }
    if (Math.abs(a[pivot][column]) < 1e-9) return null;
    [a[column], a[pivot]] = [a[pivot], a[column]];
    const divisor = a[column][column];
    for (let j = column; j < 4; j++) a[column][j] /= divisor;
    for (let row = 0; row < 3; row++) {
      if (row === column) continue;
      const factor = a[row][column];
      for (let j = column; j < 4; j++) a[row][j] -= factor * a[column][j];
    }
  }
  return a.map(row => row[3]);
}

function fitAffine(points) {
  if (points.length < 3) return null;
  const matrix = points.map(point => [GRID_X[point.id % 3], GRID_Y[Math.floor(point.id / 3)], 1]);
  const x = solve3(matrix, points.map(point => point.x));
  const y = solve3(matrix, points.map(point => point.y));
  if (!x || !y) return null;
  return { a: x[0], b: x[1], tx: x[2], c: y[0], d: y[1], ty: y[2] };
}

function fitAffineLeastSquares(points) {
  if (points.length < 3) return null;

  const normal = [
    [0, 0, 0],
    [0, 0, 0],
    [0, 0, points.length]
  ];
  const rhsX = [0, 0, 0];
  const rhsY = [0, 0, 0];

  for (const point of points) {
    const u = GRID_X[point.id % 3];
    const v = GRID_Y[Math.floor(point.id / 3)];
    const basis = [u, v, 1];
    for (let row = 0; row < 3; row++) {
      rhsX[row] += basis[row] * point.x;
      rhsY[row] += basis[row] * point.y;
      for (let column = 0; column < 3; column++) {
        normal[row][column] += basis[row] * basis[column];
      }
    }
  }

  const x = solve3(normal, rhsX);
  const y = solve3(normal, rhsY);
  if (!x || !y) return null;
  return { a: x[0], b: x[1], tx: x[2], c: y[0], d: y[1], ty: y[2] };
}

function predict(transform, markerId) {
  const u = GRID_X[markerId % 3];
  const v = GRID_Y[Math.floor(markerId / 3)];
  return {
    x: transform.a * u + transform.b * v + transform.tx,
    y: transform.c * u + transform.d * v + transform.ty
  };
}

function fitRegisteredTransform(candidateSets, targetWidth, targetHeight) {
  let best = null;
  for (let orientation = 0; orientation < 8; orientation++) {
    const sets = candidateSets[orientation];
    const ids = sets
      .map((list, id) => list.length ? id : -1)
      .filter(id => id >= 0);

    if (ids.length < 3) continue;

  const triplets = [];
  for (let i = 0; i < ids.length - 2; i++) {
    for (let j = i + 1; j < ids.length - 1; j++) {
      for (let k = j + 1; k < ids.length; k++) {
        const selectedIds = [ids[i], ids[j], ids[k]];
        const p0 = [GRID_X[selectedIds[0] % 3], GRID_Y[Math.floor(selectedIds[0] / 3)]];
        const p1 = [GRID_X[selectedIds[1] % 3], GRID_Y[Math.floor(selectedIds[1] / 3)]];
        const p2 = [GRID_X[selectedIds[2] % 3], GRID_Y[Math.floor(selectedIds[2] / 3)]];
        const sourceArea = (p1[0] - p0[0]) * (p2[1] - p0[1]) -
          (p1[1] - p0[1]) * (p2[0] - p0[0]);
        if (Math.abs(sourceArea) >= 1e-4) {
          triplets.push({ ids: selectedIds, area: Math.abs(sourceArea) });
        }
      }
    }
  }

  // Broad triangles constrain rotation, scale and reflection more accurately.
  // Keep a few alternatives so partial crops can still register.
  triplets.sort((a, b) => b.area - a.area);
  for (const triplet of triplets.slice(0, 84)) {
        const selectedIds = triplet.ids;
        const first = sets[selectedIds[0]].slice(0, 16);
        const second = sets[selectedIds[1]].slice(0, 16);
        const third = sets[selectedIds[2]].slice(0, 16);

        for (const a of first) {
          for (const b of second) {
            for (const c of third) {
              const transform = fitAffine([
                { ...a, id: selectedIds[0] },
                { ...b, id: selectedIds[1] },
                { ...c, id: selectedIds[2] }
              ]);
              if (!transform) continue;

              const normX = Math.hypot(transform.a, transform.c);
              const normY = Math.hypot(transform.b, transform.d);
              if (!normX || !normY) continue;

              const aspect = normX / normY;
              if (aspect < 0.40 || aspect > 2.5) continue;

              const determinant = transform.a * transform.d - transform.b * transform.c;
              const orthogonality = Math.abs(
                transform.a * transform.b + transform.c * transform.d
              ) / (normX * normY);
              if (orthogonality > 0.28) continue;

              // Marker centers are quantized to whole canonical pixels.
              // Snap inferred dimensions to the nearest valid pixel count and
              // clamp the minimum to the encoder's 224px carrier requirement.
              const inferredWidth = aspect <= 1
                ? Math.max(224, Math.round(512 * aspect))
                : 512;
              const inferredHeight = aspect <= 1
                ? 512
                : Math.max(224, Math.round(512 / aspect));

              const scaleX = normX / inferredWidth;
              const scaleY = normY / inferredHeight;
              const scale = (scaleX + scaleY) / 2;
              if (Math.abs(scaleX - scaleY) / scale > 0.22) continue;
              if (scale < 0.30 || scale > 3.5) continue;

              const expectedRadius = MARKER_RADIUS * scale;
              const tolerance = Math.max(3, expectedRadius * 0.35);
              const inliers = [];
              let radiusError = 0;
              for (const markerId of ids) {
                const point = predict(transform, markerId);
                let nearest = null;
                let nearestDistance = Infinity;
                for (const candidate of sets[markerId]) {
                  const distance = Math.hypot(candidate.x - point.x, candidate.y - point.y);
                  if (distance < nearestDistance) {
                    nearestDistance = distance;
                    nearest = candidate;
                  }
                }
                if (nearest && nearestDistance <= tolerance &&
                    Math.abs(nearest.radius - expectedRadius) <= tolerance) {
                  inliers.push({ ...nearest, id: markerId });
                  radiusError += Math.abs(nearest.radius - expectedRadius) / expectedRadius;
                }
              }

              if (inliers.length < 5) continue;
              radiusError /= inliers.length;
              const refined = fitAffineLeastSquares(inliers) || transform;
              const refinedNormX = Math.hypot(refined.a, refined.c);
              const refinedNormY = Math.hypot(refined.b, refined.d);
              const refinedScaleX = refinedNormX / inferredWidth;
              const refinedScaleY = refinedNormY / inferredHeight;
              const refinedScale = (refinedScaleX + refinedScaleY) / 2;

              let residual = 0;
              for (const point of inliers) {
                const estimate = predict(refined, point.id);
                residual += Math.hypot(estimate.x - point.x, estimate.y - point.y) ** 2;
              }
              residual = Math.sqrt(residual / inliers.length);
              const quality = inliers.reduce((sum, point) => sum + point.score * point.correlation, 0);
              const inputAspect = targetWidth / targetHeight;
              const aspectMismatch = Math.min(
                Math.abs(Math.log(aspect / inputAspect)),
                Math.abs(Math.log(aspect * inputAspect))
              );
              const refinedDeterminant = refined.a * refined.d - refined.b * refined.c;
              const rank = inliers.length * 10 + quality -
                residual * 2 - radiusError * 8 - aspectMismatch * 25;

              if (!best || rank > best.rank) {
                best = {
                  orientation,
                  ...refined,
                  width: inferredWidth,
                  height: inferredHeight,
                  scale: refinedScale,
                  rotationDegrees: Math.atan2(refined.c, refined.a) * 180 / Math.PI,
                  mirrored: refinedDeterminant < 0,
                  markersUsed: inliers.length,
                  residual,
                  rank
                };
              }
            }
          }
        }
  }
  }

  return best;
}

function bilinearSample(values, width, height, x, y) {
  if (x < 0 || y < 0 || x > width - 1 || y > height - 1) return 0;
  const x0 = Math.floor(x);
  const y0 = Math.floor(y);
  const x1 = Math.min(width - 1, x0 + 1);
  const y1 = Math.min(height - 1, y0 + 1);
  const fx = x - x0;
  const fy = y - y0;
  const top = values[y0 * width + x0] * (1 - fx) + values[y0 * width + x1] * fx;
  const bottom = values[y1 * width + x0] * (1 - fx) + values[y1 * width + x1] * fx;
  return top * (1 - fy) + bottom * fy;
}

function warpToCanonical(luma, sourceWidth, sourceHeight, transform) {
  const { width, height } = transform;
  const pixels = new Uint8ClampedArray(width * height * 4);

  for (let y = 0; y < height; y++) {
    const v = y / height;
    for (let x = 0; x < width; x++) {
      const u = x / width;
      const sourceX = transform.a * u + transform.b * v + transform.tx;
      const sourceY = transform.c * u + transform.d * v + transform.ty;
      const value = Math.max(0, Math.min(255,
        Math.round(bilinearSample(luma, sourceWidth, sourceHeight, sourceX, sourceY))
      ));
      const offset = (y * width + x) * 4;
      pixels[offset] = value;
      pixels[offset + 1] = value;
      pixels[offset + 2] = value;
      pixels[offset + 3] = 255;
    }
  }

  return pixels;
}

export async function registerImageFromSyncMarkers({ pixels, width, height, key }) {
  const size = canonicalSize(width, height);
  const luma = buildCanonicalLuma(pixels, width, height, size.width, size.height);
  const codes = await createMarkerCodes(key);
  const candidateSets = scanMarkerCandidates(luma, size.width, size.height, codes);
  const transform = fitRegisteredTransform(candidateSets, size.width, size.height);
  if (!transform) return null;

  return {
    pixels: warpToCanonical(luma, size.width, size.height, transform),
    width: transform.width,
    height: transform.height,
    rotationDegrees: transform.rotationDegrees,
    scale: transform.scale,
    mirrored: transform.mirrored,
    markerOrientation: transform.orientation,
    markersUsed: transform.markersUsed,
    residual: transform.residual,
    position: { x: transform.tx, y: transform.ty }
  };
}


export async function debugImageRegistration({ pixels, width, height, key }) {
  const size = canonicalSize(width, height);
  const luma = buildCanonicalLuma(pixels, width, height, size.width, size.height);
  const codes = await createMarkerCodes(key);
  const candidateSets = scanMarkerCandidates(luma, size.width, size.height, codes);
  const transform = fitRegisteredTransform(candidateSets, size.width, size.height);
  const normalCandidates = candidateSets[0];
  const markerGridScores = [];

  for (let markerId = 0; markerId < codes.length; markerId++) {
    const positions = [];
    for (let row = 0; row < MARKER_ROWS; row++) {
      for (let column = 0; column < MARKER_COLUMNS; column++) {
        const centerX = Math.round(GRID_X[column] * (size.width - 1));
        const centerY = Math.round(GRID_Y[row] * (size.height - 1));
        const result = scorePatchAt(
          luma, size.width, size.height,
          centerX, centerY, MARKER_CHIP_SIZE, codes[markerId], false
        );
        positions.push({
          x: centerX,
          y: centerY,
          score: Number(result.score.toFixed(3)),
          correlation: Number(result.correlation.toFixed(3))
        });
      }
    }
    markerGridScores.push({ markerId, positions });
  }

  return {
    size,
    markerGridScores,
    candidates: normalCandidates.map(list => list.slice(0, 40).map(candidate => ({
      x: candidate.x,
      y: candidate.y,
      radius: candidate.radius,
      chipSize: candidate.chipSize,
      score: Number(candidate.score.toFixed(3)),
      correlation: Number(candidate.correlation.toFixed(3))
    }))),
    transform: transform ? {
      width: transform.width,
      height: transform.height,
      scale: transform.scale,
      rotationDegrees: transform.rotationDegrees,
      mirrored: transform.mirrored,
      markerOrientation: transform.orientation,
      markersUsed: transform.markersUsed,
      residual: transform.residual,
      rank: transform.rank
    } : null
  };
}
