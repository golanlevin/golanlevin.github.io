// SPDX-License-Identifier: GPL-3.0-or-later
// Merce's Isosurface. Copyright (C) 2009, 2026 Golan Levin.
// Derived from bioviewer (bvh.cpp, misc.cpp), Copyright (C) 2002 Lucas Walter, licensed
// under the GNU General Public License, version 2 or (at your option) any later version.
//
// BVH loading and forward kinematics.
//
// This is a deliberately literal port of the 2009 parser (bvh.cpp, after Lucas Walter's
// "bioviewer") and of testApp::recursiveDraw(), including their idiosyncratic matrix
// conventions, so that the joint positions match the original piece exactly.
// Matrices are 16-element, column-major (OpenGL style), as in matrix16f.

const DEG_TO_RAD = Math.PI / 180;

function identity() {
  const m = new Float64Array(16);
  m[0] = m[5] = m[10] = m[15] = 1;
  return m;
}

// Full 4x4 product a*b (matrix16f operator*).
function mul(a, b) {
  const r = new Float64Array(16);
  for (let c = 0; c < 4; c++) {
    for (let row = 0; row < 4; row++) {
      r[c * 4 + row] =
        a[row] * b[c * 4] + a[4 + row] * b[c * 4 + 1] +
        a[8 + row] * b[c * 4 + 2] + a[12 + row] * b[c * 4 + 3];
    }
  }
  return r;
}

// matrix16f::Translate: move along the matrix's own axes.
function translateInPlace(m, x, y, z) {
  m[12] = m[0] * x + m[4] * y + m[8] * z + m[12];
  m[13] = m[1] * x + m[5] * y + m[9] * z + m[13];
  m[14] = m[2] * x + m[6] * y + m[10] * z + m[14];
}

// matrix16f::Rotate: multiply the upper-left 3x3 (and row 3) by m2's, keeping location.
function rotateInPlace(m, m2) {
  const t = Float64Array.from(m);
  for (let row = 0; row < 4; row++) {
    for (let c = 0; c < 3; c++) {
      t[c * 4 + row] = m[row] * m2[c * 4] + m[4 + row] * m2[c * 4 + 1] + m[8 + row] * m2[c * 4 + 2];
    }
  }
  m.set(t);
}

// matrix16f::RotateX/Y/Z(rad) applied to an identity matrix.
function rotX(rad) {
  const m = identity(), c = Math.cos(rad), s = Math.sin(rad);
  m[5] = c; m[9] = s; m[6] = -s; m[10] = c;
  return m;
}
function rotY(rad) {
  const m = identity(), c = Math.cos(rad), s = Math.sin(rad);
  m[0] = c; m[8] = -s; m[2] = s; m[10] = c;
  return m;
}
function rotZ(rad) {
  const m = identity(), c = Math.cos(rad), s = Math.sin(rad);
  m[0] = c; m[4] = s; m[1] = -s; m[5] = c;
  return m;
}

const CHANNEL = {
  Xposition: 'Xpos', Yposition: 'Ypos', Zposition: 'Zpos',
  Xrotation: 'Xrot', Yrotation: 'Yrot', Zrotation: 'Zrot',
};

// Token-driven state machine, as in bvh::process().
export function parseBVH(text) {
  const tokens = text.split(/\s+/).filter(Boolean);
  const newPart = (parent) => ({ name: '', offset: [0, 0, 0], channels: [], child: [], parent, motion: [] });

  let mode = 'NONE';
  let root = null, current = null;
  let vertIndex = 0, channelsNum = 0, framesNum = 0, frameTime = 0;
  let partIndex = 0, channelIndex = 0;
  const linear = []; // parts that have children, in depth-first order
  let T = identity(), RX = identity(), RY = identity(), RZ = identity();

  const recurs = (part) => {
    const m0 = identity();
    translateInPlace(m0, part.offset[0], part.offset[1], part.offset[2]);
    part.motion.push(m0);
    if (part.child.length) linear.push(part);
    for (const c of part.child) recurs(c);
  };

  for (const tok of tokens) {
    switch (tok) {
      case 'OFFSET': vertIndex = 0; mode = 'OFFSET'; continue;
      case 'ROOT': root = newPart(null); current = root; mode = 'ROOT'; continue;
      case '{': continue;
      case '}': if (current !== root) { current = current.parent; mode = 'NONE'; } continue;
      case 'JOINT': { const p = newPart(current); current.child.push(p); current = p; mode = 'JOINT'; continue; }
      case 'CHANNELS': mode = 'CHANNELS'; continue;
      case 'End': mode = 'End'; continue;
      case 'Site': { const p = newPart(current); current.child.push(p); current = p; mode = 'NONE'; continue; }
      case 'MOTION': mode = 'MOTION'; continue;
      case 'Frames:': mode = 'Frames'; continue;
      case 'Frame': mode = 'Frame'; continue;
      case 'Time:': mode = 'Time'; continue;
    }
    switch (mode) {
      case 'ROOT': root.name = tok; mode = 'NONE'; break;
      case 'JOINT': current.name = tok; mode = 'NONE'; break;
      case 'OFFSET':
        current.offset[vertIndex++] = parseFloat(tok);
        if (vertIndex > 2) { vertIndex = 0; mode = 'NONE'; }
        break;
      case 'CHANNELS':
        if (channelsNum === 0) channelsNum = parseInt(tok, 10);
        else if (CHANNEL[tok]) current.channels.push(CHANNEL[tok]);
        if (current.channels.length === channelsNum) { mode = 'NONE'; channelsNum = 0; }
        break;
      case 'Frames': framesNum = parseInt(tok, 10); mode = 'NONE'; break;
      case 'Time':
        frameTime = parseFloat(tok);
        mode = 'MOTIONDATA';
        current = root;
        recurs(root);
        break;
      case 'MOTIONDATA': {
        const v = parseFloat(tok);
        const part = linear[partIndex];
        switch (part.channels[channelIndex]) {
          case 'Xpos': translateInPlace(T, v, 0, 0); break;
          case 'Ypos': translateInPlace(T, 0, v, 0); break;
          case 'Zpos': translateInPlace(T, 0, 0, v); break;
          case 'Zrot': RZ = rotZ(-v * DEG_TO_RAD); break;
          case 'Yrot': RY = rotY(-v * DEG_TO_RAD); break;
          case 'Xrot': RX = rotX(-v * DEG_TO_RAD); break;
        }
        channelIndex++;
        if (channelIndex >= part.channels.length) {
          part.motion.push(mul(T, mul(mul(RZ, RX), RY)));
          T = identity(); RX = identity(); RY = identity(); RZ = identity();
          channelIndex = 0;
          partIndex++;
        }
        if (partIndex >= linear.length) partIndex = 0;
        break;
      }
    }
  }
  return { root, framesNum: linear[0].motion.length - 1, declaredFrames: framesNum, frameTime };
}

// Forward kinematics for every frame of several skeletons, as in testApp::recursiveDraw().
// Returns positions indexed by "counter" (1..nFrames; index 0 is the rest pose, unused).
export function computeJointPositions(skeletons) {
  const nFrames = Math.min(...skeletons.map((s) => s.framesNum));

  const countJoints = (p) => 1 + p.child.filter((c) => c.child.length).reduce((a, c) => a + countJoints(c), 0);
  const nPoints = skeletons.reduce((a, s) => a + countJoints(s.root), 0);

  const positions = new Float32Array((nFrames + 1) * nPoints * 3);
  const levels = new Int32Array(nPoints);

  for (let counter = 0; counter <= nFrames; counter++) {
    let idx = 0;
    const visit = (part, level, top) => {
      const M = mul(top, part.motion[0]);
      const mc = part.motion[counter];
      translateInPlace(M, mc[12], mc[13], mc[14]);
      rotateInPlace(M, mc);
      const o = (counter * nPoints + idx) * 3;
      positions[o] = M[12];
      positions[o + 1] = M[13];
      positions[o + 2] = M[14];
      levels[idx] = level;
      idx++;
      for (const c of part.child) if (c.child.length) visit(c, level + 1, M);
    };
    for (const s of skeletons) visit(s.root, 0, identity());
  }

  // The original centered the data on a running average (0.999/0.001 per point) that it
  // accumulated during its first pass through frames 2..nFrames, then froze. We compute
  // that final value up front, so the piece looks from the start as it did once settled.
  const avg = [0, 0, 0];
  for (let counter = 2; counter <= nFrames; counter++) {
    for (let i = 0; i < nPoints; i++) {
      const o = (counter * nPoints + i) * 3;
      for (let k = 0; k < 3; k++) avg[k] = 0.999 * avg[k] + 0.001 * positions[o + k];
    }
  }

  return { nFrames, nPoints, positions, levels, center: avg };
}
