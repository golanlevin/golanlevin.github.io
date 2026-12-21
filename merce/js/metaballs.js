// SPDX-License-Identifier: GPL-3.0-or-later
// Merce's Isosurface. Copyright (C) 2009, 2026 Golan Levin.
//
// Metaball isosurface, ported from CMetaballs (Andreas Jönsson, AngelCode) as modified
// for "Merce's Isosurface" (2009).
//
// Field: sum of mass / distance^2 over all balls, thresholded at LEVEL, sampled on a
// grid spanning [-1, 1]^3. Rather than marching the whole grid, the surface is found by
// walking from each ball's center in -z until the surface is hit, then flood-filling
// along the surface through neighboring voxels.

import { CUBE_VERTICES, CUBE_EDGES, CUBE_TRIANGLES, CUBE_NEIGHBORS } from './mcTables.js';

const LEVEL = 100.0;

export class Metaballs {
  constructor(maxBalls, gridSize = 128) {
    this.nBalls = 0;
    this.bx = new Float64Array(maxBalls);
    this.by = new Float64Array(maxBalls);
    this.bz = new Float64Array(maxBalls);
    this.bm = new Float64Array(maxBalls);

    this.N = gridSize;
    this.N1 = gridSize + 1;
    this.voxelSize = 2.0 / gridSize;
    const n1 = this.N1;
    this.gridEnergy = new Float32Array(n1 * n1 * n1);
    this.pointStatus = new Uint8Array(n1 * n1 * n1);
    this.voxelStatus = new Uint8Array(gridSize * gridSize * gridSize); // 1 computed, 2 queued
    this.open = new Int32Array(3 * 4096);

    this.capacity = 0;
    this.positions = null;
    this.normals = null;
    this.vertexCount = 0;
    this._ensureCapacity(150000);

    this._b = new Float64Array(8);
    this._edgeVert = new Int32Array(12);
  }

  setBalls(n, xs, ys, zs, masses) {
    this.nBalls = n;
    for (let i = 0; i < n; i++) {
      this.bx[i] = xs[i];
      this.by[i] = ys[i];
      this.bz[i] = zs[i];
      this.bm[i] = Math.max(0, masses[i]);
    }
  }

  _ensureCapacity(nVerts) {
    if (nVerts <= this.capacity) return;
    const cap = Math.max(nVerts, this.capacity * 2);
    const p = new Float32Array(cap * 3), n = new Float32Array(cap * 3);
    if (this.positions) { p.set(this.positions); n.set(this.normals); }
    this.positions = p;
    this.normals = n;
    this.capacity = cap;
  }

  _energy(x, y, z) {
    const { bx, by, bz, bm, nBalls } = this;
    let e = 0;
    for (let i = 0; i < nBalls; i++) {
      const dx = bx[i] - x, dy = by[i] - y, dz = bz[i] - z;
      let d2 = dx * dx + dy * dy + dz * dz;
      if (d2 < 0.0001) d2 = 0.0001;
      e += bm[i] / d2;
    }
    return e;
  }

  _pointEnergy(x, y, z) {
    const N = this.N, n1 = this.N1;
    const k = x + y * n1 + z * n1 * n1;
    if (this.pointStatus[k]) return this.gridEnergy[k];
    let e = 0;
    // Energy on (and next to) the border is forced to zero so the surface is always closed.
    if (!(x <= 1 || y <= 1 || z <= 1 || x >= N || y >= N || z >= N)) {
      const vs = this.voxelSize;
      e = this._energy(x * vs - 1, y * vs - 1, z * vs - 1);
    }
    this.gridEnergy[k] = e;
    this.pointStatus[k] = 1;
    return e;
  }

  // Polygonise one voxel; returns its case index.
  _voxel(x, y, z) {
    const b = this._b;
    b[0] = this._pointEnergy(x, y, z);
    b[1] = this._pointEnergy(x + 1, y, z);
    b[2] = this._pointEnergy(x + 1, y, z + 1);
    b[3] = this._pointEnergy(x, y, z + 1);
    b[4] = this._pointEnergy(x, y + 1, z);
    b[5] = this._pointEnergy(x + 1, y + 1, z);
    b[6] = this._pointEnergy(x + 1, y + 1, z + 1);
    b[7] = this._pointEnergy(x, y + 1, z + 1);

    let c = 0;
    for (let i = 0; i < 8; i++) if (b[i] > LEVEL) c |= 1 << i;

    const N = this.N;
    this.voxelStatus[x + y * N + z * N * N] = 1;
    if (c === 0 || c === 255) return c;

    const vs = this.voxelSize;
    const fx = x * vs - 1, fy = y * vs - 1, fz = z * vs - 1;
    const edgeVert = this._edgeVert;
    edgeVert.fill(-1);

    this._ensureCapacity(this.vertexCount + 16);
    const P = this.positions, Nn = this.normals;
    const base = c * 16;

    for (let i = 0; i < 16; i++) {
      const e = CUBE_TRIANGLES[base + i];
      if (e === -1) break;
      const out = this.vertexCount * 3;
      if (edgeVert[e] === -1) {
        const i0 = CUBE_EDGES[e][0], i1 = CUBE_EDGES[e][1];
        const c0 = CUBE_VERTICES[i0], c1 = CUBE_VERTICES[i1];
        const t = (LEVEL - b[i0]) / (b[i1] - b[i0]);
        const omt = 1 - t;
        const vx = fx + (c0[0] * omt + c1[0] * t) * vs;
        const vy = fy + (c0[1] * omt + c1[1] * t) * vs;
        const vz = fz + (c0[2] * omt + c1[2] * t) * vs;
        P[out] = vx; P[out + 1] = vy; P[out + 2] = vz;
        this._normal(vx, vy, vz, Nn, out);
        edgeVert[e] = out;
      } else {
        const src = edgeVert[e];
        P[out] = P[src]; P[out + 1] = P[src + 1]; P[out + 2] = P[src + 2];
        Nn[out] = Nn[src]; Nn[out + 1] = Nn[src + 1]; Nn[out + 2] = Nn[src + 2];
      }
      this.vertexCount++;
    }
    return c;
  }

  // Analytic normal: the (negated) gradient of the field, pointing outward.
  _normal(x, y, z, out, o) {
    const { bx, by, bz, bm, nBalls } = this;
    let nx = 0, ny = 0, nz = 0;
    for (let i = 0; i < nBalls; i++) {
      const dx = x - bx[i], dy = y - by[i], dz = z - bz[i];
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 <= 0) continue;
      const K = (2 * bm[i]) / (d2 * d2);
      nx += K * dx; ny += K * dy; nz += K * dz;
    }
    const h = Math.sqrt(nx * nx + ny * ny + nz * nz);
    if (h > 0) { nx /= h; ny /= h; nz /= h; }
    out[o] = nx; out[o + 1] = ny; out[o + 2] = nz;
  }

  _queue(x, y, z) {
    const N = this.N;
    const k = x + y * N + z * N * N;
    if (this.voxelStatus[k]) return; // computed or already queued
    if (this.nOpen * 3 + 3 > this.open.length) {
      const bigger = new Int32Array(this.open.length * 2);
      bigger.set(this.open);
      this.open = bigger;
    }
    const o = this.nOpen * 3;
    this.open[o] = x; this.open[o + 1] = y; this.open[o + 2] = z;
    this.voxelStatus[k] = 2;
    this.nOpen++;
  }

  _queueNeighbors(c, x, y, z) {
    const nb = CUBE_NEIGHBORS[c];
    if (nb & 1) this._queue(x + 1, y, z);
    if (nb & 2) this._queue(x - 1, y, z);
    if (nb & 4) this._queue(x, y + 1, z);
    if (nb & 8) this._queue(x, y - 1, z);
    if (nb & 16) this._queue(x, y, z + 1);
    if (nb & 32) this._queue(x, y, z - 1);
  }

  compute() {
    const N = this.N, vs = this.voxelSize;
    this.pointStatus.fill(0);
    this.voxelStatus.fill(0);
    this.vertexCount = 0;
    this.nOpen = 0;

    const toGrid = (v) => Math.min(N - 1, Math.max(0, Math.floor((v + 1) / vs + 0.5)));

    for (let i = 0; i < this.nBalls; i++) {
      if (!(this.bm[i] > 0)) continue;
      const x = toGrid(this.bx[i]), y = toGrid(this.by[i]);
      let z = toGrid(this.bz[i]);

      // Walk from the center of the ball until the surface is reached. If that voxel has
      // already been computed, this ball shares its surface with a previous one.
      let computed = false, c = 0;
      while (z >= 0) {
        if (this.voxelStatus[x + y * N + z * N * N] === 1) { computed = true; break; }
        c = this._voxel(x, y, z);
        if (c < 255) break;
        z--;
      }
      if (computed || z < 0) continue;

      // Follow the surface through neighboring voxels.
      this._queueNeighbors(c, x, y, z);
      while (this.nOpen) {
        this.nOpen--;
        const o = this.nOpen * 3;
        const vx = this.open[o], vy = this.open[o + 1], vz = this.open[o + 2];
        const vc = this._voxel(vx, vy, vz);
        this._queueNeighbors(vc, vx, vy, vz);
      }
    }
    return this.vertexCount;
  }
}
