// Reed-Solomon over GF(256), primitive polynomial 0x11d, with nsym parity bytes.
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
let x = 1;
for (let i = 0; i < 255; i++) {
  GF_EXP[i] = x;
  GF_LOG[x] = i;
  x <<= 1;
  if (x & 0x100) x ^= 0x11d;
}
for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function gfInv(a) {
  if (a === 0) throw new Error("GF inverse of zero");
  return GF_EXP[255 - GF_LOG[a]];
}

function polyMul(a, b) {
  const result = new Uint8Array(a.length + b.length - 1);
  for (let i = 0; i < a.length; i++) {
    for (let j = 0; j < b.length; j++) {
      result[i + j] ^= gfMul(a[i], b[j]);
    }
  }
  return result;
}

function polyEval(poly, xVal) {
  let y = poly[0];
  for (let i = 1; i < poly.length; i++) y = gfMul(y, xVal) ^ poly[i];
  return y;
}

function generatorPoly(nsym) {
  let g = new Uint8Array([1]);
  for (let i = 0; i < nsym; i++) g = polyMul(g, new Uint8Array([1, GF_EXP[i]]));
  return g;
}

export function rsEncode(data, nsym) {
  const gen = generatorPoly(nsym);
  const message = new Uint8Array(data);
  const ecc = new Uint8Array(nsym);
  for (let i = 0; i < message.length; i++) {
    const feedback = message[i] ^ ecc[0];
    ecc.copyWithin(0, 1);
    ecc[nsym - 1] = 0;
    if (feedback !== 0) {
      for (let j = 0; j < nsym; j++) ecc[j] ^= gfMul(gen[j + 1], feedback);
    }
  }
  const result = new Uint8Array(message.length + nsym);
  result.set(message, 0);
  result.set(ecc, message.length);
  return result;
}

function solveLinear(matrix, rhs) {
  const n = rhs.length;
  const a = matrix.map((row, i) => [...row, rhs[i]]);
  for (let col = 0; col < n; col++) {
    let pivot = col;
    while (pivot < n && a[pivot][col] === 0) pivot++;
    if (pivot === n) return null;
    [a[col], a[pivot]] = [a[pivot], a[col]];
    const inv = gfInv(a[col][col]);
    for (let j = col; j <= n; j++) a[col][j] = gfMul(a[col][j], inv);
    for (let row = 0; row < n; row++) {
      if (row === col) continue;
      const factor = a[row][col];
      if (factor === 0) continue;
      for (let j = col; j <= n; j++) a[row][j] ^= gfMul(factor, a[col][j]);
    }
  }
  return a.map(row => row[n]);
}

export function rsDecode(received, nsym) {
  const data = new Uint8Array(received);
  const n = data.length;
  const syndromes = new Uint8Array(nsym);
  let hasError = false;
  for (let i = 0; i < nsym; i++) {
    syndromes[i] = polyEval(data, GF_EXP[i]);
    if (syndromes[i] !== 0) hasError = true;
  }
  if (!hasError) return data;

  // Berlekamp-Massey.
  let C = new Uint8Array([1]);
  let B = new Uint8Array([1]);
  let L = 0;
  let m = 1;
  let b = 1;
  for (let nIndex = 0; nIndex < nsym; nIndex++) {
    let discrepancy = syndromes[nIndex];
    for (let i = 1; i <= L; i++) {
      if (i < C.length) discrepancy ^= gfMul(C[i], syndromes[nIndex - i]);
    }
    if (discrepancy === 0) {
      m++;
    } else if (2 * L <= nIndex) {
      const T = new Uint8Array(C);
      const scale = gfMul(discrepancy, gfInv(b));
      const shifted = new Uint8Array(B.length + m);
      for (let i = 0; i < B.length; i++) shifted[i + m] = gfMul(scale, B[i]);
      const nextLength = Math.max(C.length, shifted.length);
      const next = new Uint8Array(nextLength);
      next.set(C, 0);
      for (let i = 0; i < shifted.length; i++) next[i] ^= shifted[i];
      C = next;
      L = nIndex + 1 - L;
      B = T;
      b = discrepancy;
      m = 1;
    } else {
      const scale = gfMul(discrepancy, gfInv(b));
      const shifted = new Uint8Array(B.length + m);
      for (let i = 0; i < B.length; i++) shifted[i + m] = gfMul(scale, B[i]);
      const nextLength = Math.max(C.length, shifted.length);
      const next = new Uint8Array(nextLength);
      next.set(C, 0);
      for (let i = 0; i < shifted.length; i++) next[i] ^= shifted[i];
      C = next;
      m++;
    }
  }

  if (L === 0 || L * 2 > nsym) return null;

  // Chien search: roots of C give error positions.
  const positions = [];
  for (let pos = 0; pos < n; pos++) {
    const power = n - 1 - pos;
    let value = 0;
    for (let i = 0; i < C.length; i++) {
      value ^= gfMul(C[i], GF_EXP[(255 - (power * i) % 255) % 255]);
    }
    if (value === 0) positions.push(pos);
  }
  if (positions.length !== L) return null;

  // Solve error magnitudes from the first L syndromes.
  const matrix = [];
  for (let row = 0; row < L; row++) {
    const coefficients = positions.map(pos => {
      const power = n - 1 - pos;
      return GF_EXP[(power * row) % 255];
    });
    matrix.push(coefficients);
  }
  const magnitudes = solveLinear(matrix, Array.from(syndromes.slice(0, L)));
  if (!magnitudes) return null;
  for (let i = 0; i < positions.length; i++) data[positions[i]] ^= magnitudes[i];

  for (let i = 0; i < nsym; i++) {
    if (polyEval(data, GF_EXP[i]) !== 0) return null;
  }
  return data;
}
