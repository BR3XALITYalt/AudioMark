const MARKER_ROWS = 3;
const MARKER_COLUMNS = 3;
const RING_COUNT = 16;
const MARKER_RADIUS_RATIO = 0.12;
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

function popcount(value) {
  let count = 0;
  while (value) {
    value &= value - 1;
    count++;
  }
  return count;
}

function hammingDistance(a, b) {
  return popcount(a ^ b);
}

async function createMarkerCodes(key) {
  if (!globalThis.crypto?.subtle) {
    throw new Error("Web Crypto is unavailable. Open AudioMark over HTTPS or localhost.");
  }

  const material = new TextEncoder().encode(key + "\u0000AudioMark-invisible-registration-v1");
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", material));
  const random = makeRandom(digest);
  const candidates = Array.from({ length: 1 << RING_COUNT }, (_, value) => value)
    .filter(value => popcount(value) === RING_COUNT / 2);

  for (let i = candidates.length - 1; i > 0; i--) {
    const j = random.next() % (i + 1);
    [candidates[i], candidates[j]] = [candidates[j], candidates[i]];
  }

  const codes = [];
  for (const value of candidates) {
    if (codes.every(code => hammingDistance(code, value) >= 6)) {
      codes.push(value);
      if (codes.length === MARKER_ROWS * MARKER_COLUMNS) break;
    }
  }

  if (codes.length !== MARKER_ROWS * MARKER_COLUMNS) {
    throw new Error("Could not generate the image registration markers.");
  }
  return codes;
}

function canonicalSize(width, height) {
  const scale = Math.min(1, 512 / Math.max(width, height));
  return {
    width: Math.max(1, Math.floor(width * scale)),
    height: Math.max(1, Math.floor(height * scale))
  };
}

function sourceBounds(x, y, width, height, gridWidth, gridHeight) {
  const x0 = Math.floor(x * width / gridWidth);
  const x1 = Math.max(x0 + 1, Math.floor((x + 1) * width / gridWidth));
  const y0 = Math.floor(y * height / gridHeight);
  const y1 = Math.max(y0 + 1, Math.floor((y + 1) * height / gridHeight));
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
  const radius = Math.max(8, Math.round(Math.min(gridWidth, gridHeight) * MARKER_RADIUS_RATIO));

  for (let row = 0; row < MARKER_ROWS; row++) {
    for (let column = 0; column < MARKER_COLUMNS; column++) {
      const centerX = Math.round(GRID_X[column] * (gridWidth - 1));
      const centerY = Math.round(GRID_Y[row] * (gridHeight - 1));

      for (let y = Math.max(0, centerY - radius); y <= Math.min(gridHeight - 1, centerY + radius); y++) {
        for (let x = Math.max(0, centerX - radius); x <= Math.min(gridWidth - 1, centerX + radius); x++) {
          const dx = x - centerX;
          const dy = y - centerY;
          if (dx * dx + dy * dy < radius * radius) {
            mask[y * gridWidth + x] = 1;
          }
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
  const radius = Math.max(8, Math.round(Math.min(gridWidth, gridHeight) * MARKER_RADIUS_RATIO));

  for (let row = 0; row < MARKER_ROWS; row++) {
    for (let column = 0; column < MARKER_COLUMNS; column++) {
      const markerId = row * MARKER_COLUMNS + column;
      const centerX = Math.round(GRID_X[column] * (gridWidth - 1));
      const centerY = Math.round(GRID_Y[row] * (gridHeight - 1));
      const code = codes[markerId];

      for (let gy = Math.max(0, centerY - radius); gy <= Math.min(gridHeight - 1, centerY + radius); gy++) {
        for (let gx = Math.max(0, centerX - radius); gx <= Math.min(gridWidth - 1, centerX + radius); gx++) {
          const dx = gx - centerX;
          const dy = gy - centerY;
          const distance = Math.sqrt(dx * dx + dy * dy);
          if (distance >= radius) continue;

          const ring = Math.min(RING_COUNT - 1, Math.floor(distance / radius * RING_COUNT));
          const polarity = (code >>> ring) & 1 ? 1 : -1;
          const bounds = sourceBounds(gx, gy, width, height, gridWidth, gridHeight);

          for (let py = bounds.y0; py < bounds.y1; py++) {
            let offset = (py * width + bounds.x0) * 4;
            for (let px = bounds.x0; px < bounds.x1; px++, offset += 4) {
              if (pixels[offset + 3] === 0) continue;
              const adjustment = ditheredStep(polarity * MARKER_STRENGTH, px, py);
              if (adjustment === 0) continue;

              // Keep the combined watermark inside the established per-channel
              // invisibility bound, even where payload and registration overlap.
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
    radius,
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

function makeRingOffsets(radius, width) {
  const rings = Array.from({ length: RING_COUNT }, () => []);
  for (let dy = -radius; dy <= radius; dy++) {
    for (let dx = -radius; dx <= radius; dx++) {
      const distance = Math.sqrt(dx * dx + dy * dy);
      if (distance >= radius) continue;
      const ring = Math.min(RING_COUNT - 1, Math.floor(distance / radius * RING_COUNT));
      rings[ring].push(dy * width + dx);
    }
  }
  return rings.map(ring => Int32Array.from(ring));
}

function detrendRingMeans(means) {
  // Remove smooth radial brightness changes caused by the host image.
  const matrix = [];
  const values = [];
  for (let ring = 0; ring < RING_COUNT; ring++) {
    const t = (2 * ring / (RING_COUNT - 1)) - 1;
    matrix.push([1, t, t * t]);
    values.push(means[ring]);
  }

  const normal = [[0,0,0],[0,0,0],[0,0,0]];
  const rhs = [0,0,0];
  for (let row = 0; row < RING_COUNT; row++) {
    const basis = matrix[row];
    for (let i = 0; i < 3; i++) {
      rhs[i] += basis[i] * values[row];
      for (let j = 0; j < 3; j++) normal[i][j] += basis[i] * basis[j];
    }
  }

  const trend = solve3(normal, rhs);
  if (!trend) return null;

  const residuals = new Float64Array(RING_COUNT);
  for (let ring = 0; ring < RING_COUNT; ring++) {
    const t = (2 * ring / (RING_COUNT - 1)) - 1;
    residuals[ring] = means[ring] -
      (trend[0] + trend[1] * t + trend[2] * t * t);
  }
  return residuals;
}

function scoreRingCode(residuals, code) {
  if (!residuals) return { score: 0, correlation: 0 };
  let dot = 0;
  let energy = 0;
  for (let ring = 0; ring < RING_COUNT; ring++) {
    dot += residuals[ring] * (((code >>> ring) & 1) ? 1 : -1);
    energy += residuals[ring] * residuals[ring];
  }

  return {
    score: dot / RING_COUNT,
    correlation: energy > 1e-9
      ? dot / Math.sqrt(energy * RING_COUNT)
      : 0
  };
}

function scoreMarkerAt(luma, width, centerX, centerY, rings, code) {
  const means = new Float64Array(RING_COUNT);

  for (let ring = 0; ring < RING_COUNT; ring++) {
    const offsets = rings[ring];
    if (offsets.length < 4) return { score: 0, correlation: 0 };
    let sum = 0;
    for (let i = 0; i < offsets.length; i++) {
      sum += luma[centerY * width + centerX + offsets[i]];
    }
    means[ring] = sum / offsets.length;
  }

  return scoreRingCode(detrendRingMeans(means), code);
}

function addTopCandidate(list, candidate, limit = 256) {
  const quality = candidate.score * candidate.correlation;

  // Keep spatially separated peaks. A global top-N list tends to fill with
  // strong natural image features and can discard a real, quieter marker.
  for (let i = 0; i < list.length; i++) {
    const existing = list[i];
    const separation = Math.max(
      5,
      Math.min(candidate.radius, existing.radius) * 0.65
    );
    if (Math.hypot(candidate.x - existing.x, candidate.y - existing.y) < separation) {
      const existingQuality = existing.score * existing.correlation;
      if (quality > existingQuality) list[i] = candidate;
      list.sort((a, b) => (b.score * b.correlation) - (a.score * a.correlation));
      return;
    }
  }

  list.push(candidate);
  list.sort((a, b) => (b.score * b.correlation) - (a.score * a.correlation));
  if (list.length > limit) list.length = limit;
}

function pruneCandidates(candidates, limit = 4) {
  const sorted = [...candidates].sort(
    (a, b) => (b.score * b.correlation) - (a.score * a.correlation)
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
  const minDimension = Math.min(width, height);
  const minRadius = Math.max(10, Math.round(minDimension * 0.08));
  const maxRadius = Math.min(56, Math.round(minDimension * 0.16));
  const candidates = Array.from({ length: codes.length }, () => []);

  for (let radius = minRadius; radius <= maxRadius; radius += 1) {
    const rings = makeRingOffsets(radius, width);
    const margin = radius + 1;
    for (let y = margin; y < height - margin; y += 4) {
      for (let x = margin; x < width - margin; x += 4) {
        const ringMeans = new Float64Array(RING_COUNT);
        let overall = 0;
        let valid = true;

        for (let ring = 0; ring < RING_COUNT; ring++) {
          const offsets = rings[ring];
          if (offsets.length < 4) {
            valid = false;
            break;
          }
          let sum = 0;
          for (let i = 0; i < offsets.length; i++) {
            sum += luma[y * width + x + offsets[i]];
          }
          ringMeans[ring] = sum / offsets.length;
          overall += ringMeans[ring];
        }
        if (!valid) continue;

        const residuals = detrendRingMeans(ringMeans);
        if (!residuals) continue;
        for (let markerId = 0; markerId < codes.length; markerId++) {
          const { score, correlation } = scoreRingCode(residuals, codes[markerId]);
          if (score > 0 && correlation > 0) {
            addTopCandidate(candidates[markerId], {
              x, y, radius, score, correlation
            });
          }
        }
      }
    }
  }

  return candidates.map((list, markerId) => {
    const coarse = pruneCandidates(list, 64);
    const refined = [];

    for (const candidate of coarse) {
      for (let radius = Math.max(minRadius, candidate.radius - 2);
           radius <= Math.min(maxRadius, candidate.radius + 2); radius++) {
        const rings = makeRingOffsets(radius, width);
        for (let dy = -2; dy <= 2; dy++) {
          for (let dx = -2; dx <= 2; dx++) {
            const x = candidate.x + dx;
            const y = candidate.y + dy;
            if (x < radius || y < radius || x >= width - radius || y >= height - radius) continue;
            const result = scoreMarkerAt(luma, width, x, y, rings, codes[markerId]);
            if (result.score > 0 && result.correlation > 0) {
              refined.push({ x, y, radius, ...result });
            }
          }
        }
      }
    }

    return pruneCandidates(refined, 40);
  });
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
  const ids = candidateSets
    .map((list, id) => list.length ? id : -1)
    .filter(id => id >= 0);

  if (ids.length < 3) return null;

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
        const first = candidateSets[selectedIds[0]].slice(0, 24);
        const second = candidateSets[selectedIds[1]].slice(0, 24);
        const third = candidateSets[selectedIds[2]].slice(0, 24);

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

              const expectedRadius = Math.max(8, Math.round(Math.min(inferredWidth, inferredHeight) * MARKER_RADIUS_RATIO)) * scale;
              const tolerance = Math.max(3, expectedRadius * 0.35);
              const inliers = [];
              let radiusError = 0;
              for (const markerId of ids) {
                const point = predict(transform, markerId);
                let nearest = null;
                let nearestDistance = Infinity;
                for (const candidate of candidateSets[markerId]) {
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
  const expectedRadius = Math.max(8, Math.round(Math.min(size.width, size.height) * MARKER_RADIUS_RATIO));
  const expectedMarkers = [];
  const markerGridScores = [];
  const rings = makeRingOffsets(expectedRadius, size.width);
  for (let markerId = 0; markerId < codes.length; markerId++) {
    const rowScores = [];
    for (let row = 0; row < MARKER_ROWS; row++) {
      for (let column = 0; column < MARKER_COLUMNS; column++) {
        const x = Math.round(GRID_X[column] * (size.width - 1));
        const y = Math.round(GRID_Y[row] * (size.height - 1));
        const score = scoreMarkerAt(luma, size.width, x, y, rings, codes[markerId]);
        rowScores.push({
          x, y,
          score: Number(score.score.toFixed(3)),
          correlation: Number(score.correlation.toFixed(3))
        });
      }
    }
    markerGridScores.push({ markerId, positions: rowScores });
  }

  for (let row = 0; row < MARKER_ROWS; row++) {
    for (let column = 0; column < MARKER_COLUMNS; column++) {
      const id = row * MARKER_COLUMNS + column;
      const x = Math.round(GRID_X[column] * (size.width - 1));
      const y = Math.round(GRID_Y[row] * (size.height - 1));
      const score = scoreMarkerAt(luma, size.width, x, y, rings, codes[id]);
      expectedMarkers.push({
        id, x, y, radius: expectedRadius,
        score: Number(score.score.toFixed(3)),
        correlation: Number(score.correlation.toFixed(3))
      });
    }
  }
  return {
    size,
    expectedMarkers,
    markerGridScores,
    candidates: candidateSets.map(list => list.slice(0, 40).map(candidate => ({
      x: candidate.x,
      y: candidate.y,
      radius: candidate.radius,
      score: Number(candidate.score.toFixed(3)),
      correlation: Number(candidate.correlation.toFixed(3))
    }))),
    transform: transform ? {
      width: transform.width,
      height: transform.height,
      scale: transform.scale,
      rotationDegrees: transform.rotationDegrees,
      mirrored: transform.mirrored,
      markersUsed: transform.markersUsed,
      residual: transform.residual,
      rank: transform.rank
    } : null
  };
}
