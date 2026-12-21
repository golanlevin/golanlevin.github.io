// SPDX-License-Identifier: GPL-3.0-or-later
// Merce's Isosurface. Copyright (C) 2009, 2026 Golan Levin.
//
// three.js port (2026) of testApp.cpp (openFrameworks, 2009). Comments note where the
// original behavior lives.

import * as THREE from 'three';
import { parseBVH, computeJointPositions } from './bvh.js';
import { Metaballs } from './metaballs.js';

// ---------------------------------------------------------------- options
const params = new URLSearchParams(location.search);
const MOCAP_FPS = 30;          // the mocap's recorded rate; one real frame per 1/30 s
const FPS = 60;                // drawn frames per second: real frames alternating with
                               // frames interpolated halfway between them
const GRID = 128;              // isosurface grid resolution (the original used 120)
const PAUSE_MS = 10000;        // spacebar pause length
let mode = params.get('mode') === '16x9' ? '16x9' : 'window';

// When the piece is embedded in another page (e.g. frame.html), its "window" is the
// frame, so the layout options (16:9 / fill window) have no effect and are disabled.
const embedded = (() => { try { return window.self !== window.top; } catch { return true; } })();
document.body.classList.toggle('embedded', embedded);
if (embedded) mode = 'window'; // simply fill the frame

const BACKGROUND = [198 / 255, 199 / 255, 200 / 255]; // ofBackground(198,199,200)
const BOUNDS_SCALING = 1 / 120;
// The shadow silhouette is drawn at 1/SHADOW_DIV of the screen in each dimension. The
// original used 1/8 with a 21-tap Gaussian (cvSmooth(CV_GAUSSIAN, 21): sigma 3.5, radius
// 10, in silhouette pixels) and drew the result at 12x. At other resolutions the kernel
// and the drawing scale are adjusted so the shadow has the same size and softness on screen.
const SHADOW_DIV = 4;
const SHADOW_K = 8 / SHADOW_DIV;                           // silhouette pixels per original one
const SHADOW_BLUR_RADIUS = Math.round(10 * SHADOW_K);      // 20 at 1/4
const SHADOW_BLUR_SIZE = 2 * SHADOW_BLUR_RADIUS + 1;       // 41 taps at 1/4
const SHADOW_BLUR_SIGMA = 3.5 * SHADOW_K;                  // 7 at 1/4
const SHADOW_DRAW_SCALE = 12 / SHADOW_K;                   // 6 at 1/4
const REFERENCE_H = 800;       // the original ran full-screen at 1280x800

// ---------------------------------------------------------------- DOM
const stage = document.getElementById('stage');
const canvas = document.getElementById('c');
const helpEl = document.getElementById('help');
const msg = document.getElementById('msg');

// ---------------------------------------------------------------- renderer
// Color management is off: every value below is the raw value the fixed-function
// OpenGL pipeline wrote to the framebuffer in 2009.
THREE.ColorManagement.enabled = false;
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
renderer.setClearColor(new THREE.Color(...BACKGROUND), 1);

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(60, 1, 1, 10);

// openFrameworks' ofSetupScreen() makes a y-down world measured in pixels. `root`
// maps those coordinates into three.js' y-up world: glScalef(1,-1,1); glTranslatef(0,-h,0).
const root = new THREE.Object3D();
root.matrixAutoUpdate = false;
scene.add(root);

// ---------------------------------------------------------------- blob
// Dithering: a tiny per-pixel offset (at most half of one 8-bit step, the same on all
// three channels so it adds no color noise) that breaks up banding in the very gentle
// gradients of the form and its shadow. The pattern is fixed to the screen.
const DITHER_GLSL = /* glsl */ `
  float ditherNoise() {
    return fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453) - 0.5;
  }`;

const blobGeometry = new THREE.BufferGeometry();
const blobMaterial = new THREE.ShaderMaterial({
  side: THREE.DoubleSide,
  // The original GL_LIGHT0 setup: glColor 0.5 tracking ambient+diffuse, light ambient
  // (.45,.43,.44), diffuse (1,.99,.98), specular .1 with shininess 0, default global
  // ambient .2, two-sided lighting, light along the view axis. The original evaluated
  // this per vertex (Gouraud); here the same formula is evaluated per pixel (Phong),
  // from the interpolated, renormalized normal, for smoother shading.
  vertexShader: /* glsl */ `
    varying vec3 vNormal;
    void main() {
      vNormal = normalMatrix * normal;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }`,
  fragmentShader: /* glsl */ `
    varying vec3 vNormal;
    ${DITHER_GLSL}
    void main() {
      vec3 n = normalize(vNormal);
      float ndl = max(n.z, 0.0);
      vec3 ambient = 0.5 * (vec3(0.2) + vec3(0.45, 0.43, 0.44));
      vec3 diffuse = 0.5 * vec3(1.0, 0.99, 0.98) * ndl;
      vec3 specular = ndl > 0.0 ? vec3(0.1) : vec3(0.0);
      vec3 color = min(ambient + diffuse + specular, vec3(1.0));
      gl_FragColor = vec4(color + ditherNoise() / 255.0, 1.0);
    }`,
});
const blob = new THREE.Mesh(blobGeometry, blobMaterial);
blob.matrixAutoUpdate = false;
blob.frustumCulled = false;
root.add(blob);

// ---------------------------------------------------------------- drop shadow
// The original read back the depth buffer, marked every 8th pixel that the blob
// covered, blurred that silhouette with OpenCV, and drew it as a translucent texture on
// a plane tilted 60 degrees behind the blob. Here: render the silhouette into a small
// target, blur it in two passes, and draw it the same way.
const rtOpts = { minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, depthBuffer: true };
let maskRT = new THREE.WebGLRenderTarget(1, 1, rtOpts);
let blurRT = new THREE.WebGLRenderTarget(1, 1, { ...rtOpts, depthBuffer: false });
let shadowRT = new THREE.WebGLRenderTarget(1, 1, { ...rtOpts, depthBuffer: false });
const maskMaterial = new THREE.MeshBasicMaterial({ color: 0xffffff, side: THREE.DoubleSide });

const blurWeights = (() => {
  const r = SHADOW_BLUR_RADIUS;
  const sigma = SHADOW_BLUR_SIGMA;
  const w = [];
  for (let i = -r; i <= r; i++) w.push(Math.exp(-(i * i) / (2 * sigma * sigma)));
  const s = w.reduce((a, b) => a + b, 0);
  return w.map((v) => v / s);
})();
const blurMaterial = new THREE.ShaderMaterial({
  uniforms: { tex: { value: null }, step: { value: new THREE.Vector2() }, weights: { value: blurWeights } },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() { vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }`,
  fragmentShader: /* glsl */ `
    uniform sampler2D tex;
    uniform vec2 step;
    uniform float weights[${SHADOW_BLUR_SIZE}];
    varying vec2 vUv;
    void main() {
      float s = 0.0;
      for (int i = 0; i < ${SHADOW_BLUR_SIZE}; i++) {
        s += weights[i] * texture2D(tex, vUv + step * float(i - ${SHADOW_BLUR_RADIUS})).r;
      }
      gl_FragColor = vec4(s, s, s, 1.0);
    }`,
  depthTest: false,
  depthWrite: false,
});
const blurScene = new THREE.Scene();
blurScene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), blurMaterial));
const blurCamera = new THREE.Camera();

// glColor4f(0, 0.002, 0.005, 0.17) modulating a luminance+alpha texture,
// with glBlendFunc(GL_ONE, GL_ONE_MINUS_SRC_ALPHA).
const shadowMaterial = new THREE.ShaderMaterial({
  uniforms: { tex: { value: null } },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
  fragmentShader: /* glsl */ `
    uniform sampler2D tex;
    varying vec2 vUv;
    ${DITHER_GLSL}
    void main() {
      float a = texture2D(tex, vUv).r;
      // Dither the shadow's opacity so the darkened background varies by about half an
      // 8-bit step (the background is ~0.78, hence 0.64/255); faded out where there is
      // no shadow, so the plain background stays untouched.
      float d = ditherNoise() * (0.64 * 2.0 / 255.0) * smoothstep(0.0, 0.02, a);
      gl_FragColor = vec4(0.0, 0.002 * a, 0.005 * a, 0.17 * a + d);
    }`,
  transparent: true,
  depthWrite: false,
  depthTest: true,
  side: THREE.DoubleSide,
  blending: THREE.CustomBlending,
  blendEquation: THREE.AddEquation,
  blendSrc: THREE.OneFactor,
  blendDst: THREE.OneMinusSrcAlphaFactor,
});
const shadowGeometry = new THREE.BufferGeometry();
const shadow = new THREE.Mesh(shadowGeometry, shadowMaterial);
shadow.matrixAutoUpdate = false;
shadow.frustumCulled = false;
root.add(shadow);

// ---------------------------------------------------------------- layout
let W = 1, H = 1, shadowW = 1, shadowH = 1;

// The info panel and its button keep their full size in windows of 1280x720 and up, and
// shrink in proportion below that (as they do inside frame.html), but never below half size.
function scaleUI() {
  const ui = Math.min(1, Math.max(0.5, Math.min(window.innerWidth / 1280, window.innerHeight / 720)));
  document.documentElement.style.setProperty('--ui', ui.toFixed(3));
}

function layout() {
  scaleUI();
  const vw = window.innerWidth, vh = window.innerHeight;
  let w = vw, h = vh;
  if (mode === '16x9') {
    w = Math.min(vw, (vh * 16) / 9);
    h = (w * 9) / 16;
  }
  w = Math.max(1, Math.round(w));
  h = Math.max(1, Math.round(h));
  canvas.style.width = w + 'px';
  canvas.style.height = h + 'px';
  canvas.style.left = Math.round((vw - w) / 2) + 'px';
  canvas.style.top = Math.round((vh - h) / 2) + 'px';
  stage.classList.toggle('letterbox', mode === '16x9');
  renderer.setSize(w, h, false);
  W = w; H = h;

  // ofSetupScreen(): 60-degree perspective whose z=0 plane is exactly w x h pixels.
  const dist = H / 2 / Math.tan(Math.PI / 6);
  camera.aspect = W / H;
  camera.near = dist / 10;
  camera.far = dist * 10;
  camera.position.set(W / 2, H / 2, dist);
  camera.lookAt(W / 2, H / 2, 0);
  camera.updateProjectionMatrix();
  camera.updateMatrixWorld();

  root.matrix.makeScale(1, -1, 1).multiply(new THREE.Matrix4().makeTranslation(0, -H, 0));
  root.matrixWorldNeedsUpdate = true;

  // Shadow buffers and the plane they are drawn on.
  shadowW = Math.max(1, Math.floor(W / SHADOW_DIV));
  shadowH = Math.max(1, Math.floor(H / SHADOW_DIV));
  maskRT.setSize(shadowW, shadowH);
  blurRT.setSize(shadowW, shadowH);
  shadowRT.setSize(shadowW, shadowH);

  // shadowTex.draw(0, 0, shadowW, -shadowH): texture row 0 (the bottom of the screen) at y=0.
  shadowGeometry.setAttribute('position', new THREE.Float32BufferAttribute(
    [0, 0, 0, shadowW, 0, 0, shadowW, -shadowH, 0, 0, -shadowH, 0], 3));
  shadowGeometry.setAttribute('uv', new THREE.Float32BufferAttribute([0, 0, 1, 0, 1, 1, 0, 1], 2));
  shadowGeometry.setIndex([0, 1, 2, 0, 2, 3]);

  // glTranslatef(0,0,-200); glTranslatef(.53w,.73h,0); glScalef(12,12,1) (at 1/8);
  // glRotatef(60,1,0,0); glTranslatef(-shadowW/2, shadowH/2, 0)
  // The -200 px depth offset is scaled with the window so the shadow keeps the
  // proportions it had at the original 1280x800.
  const m = new THREE.Matrix4();
  shadow.matrix.identity()
    .multiply(m.makeTranslation(0, 0, -200 * (H / REFERENCE_H)))
    .multiply(m.makeTranslation(0.53 * W, 0.73 * H, 0))
    .multiply(m.makeScale(SHADOW_DRAW_SCALE, SHADOW_DRAW_SCALE, 1))
    .multiply(m.makeRotationX(THREE.MathUtils.degToRad(60)))
    .multiply(m.makeTranslation(-shadowW / 2, shadowH / 2, 0));
  shadow.matrixWorldNeedsUpdate = true;
}

// ---------------------------------------------------------------- animation state
let J = null;            // joint positions for every frame
let metaballs = null;
let ballX, ballY, ballZ, ballM;
let counter = 0, counter2 = 0;
let started = false;

// Playback position, counted in half-frames of mocap data. It advances by 1 per drawn
// frame, so even values are real frames and odd values are the in-between frames,
// interpolated halfway between two real frames.
let halfFrames = 0;
// The piece's clock advances only with frames, so pausing freezes everything
// (mocap, breathing masses, slow rotations) and resuming continues seamlessly.
const elapsedMs = () => (halfFrames * 1000) / (2 * MOCAP_FPS);

// The original's smoothing constants are per frame at 30 fps. At 60 fps each one is
// applied twice as often, so it is square-rooted to keep the same behavior over time.
const perFrame = (k) => Math.pow(k, MOCAP_FPS / FPS);

// Mouse: dragging horizontally spins the blob about its vertical axis.
let mouseX = 0, mouseY = 0, mouseXBlur = 0, mouseYBlur = 0, mouseXRotate = 0;
let mousePressed = false;

// The mouse half of the original's update(). Runs every drawn frame, even while paused.
// While paused, the form turns only while it is being dragged: the easing back toward
// its unrotated position (the original's *= 0.99) waits until playback resumes.
function updateMouse(paused) {
  const a = perFrame(0.8);
  mouseXBlur = a * mouseXBlur + (1 - a) * mouseX;
  mouseYBlur = a * mouseYBlur + (1 - a) * mouseY;
  if (mousePressed) {
    const b = perFrame(0.5);
    mouseXRotate = b * mouseXRotate + (1 - b) * ((mouseXBlur - 0.5 * W) / 4.0);
  } else if (!paused) {
    mouseXRotate *= perFrame(0.99);
  }
}

// Advance the mocap by one drawn frame and move the metaballs (the rest of update() + draw()).
function tick() {
  halfFrames++;
  const odd = halfFrames % 2 === 1;
  counter2 = Math.floor(halfFrames / 2) % J.nFrames;
  counter = counter2 + 1;
  const next = ((counter2 + 1) % J.nFrames) + 1; // the following real frame (wraps to 1)

  // Motion blur: heavy near the loop point (hiding the seam), none mid-loop.
  let frac = (counter + (odd ? 0.5 : 0)) / J.nFrames;
  frac = 0.5 + 0.5 * Math.cos(2 * Math.PI * frac);
  frac = 0.05 + 0.95 * frac;
  const A = perFrame(Math.pow(frac, 4.0));
  const B = 1 - A;

  const t = elapsedMs();
  const massBase = 0.147 + 0.035 * Math.sin(t / 4000.0);
  const P = J.positions, n = J.nPoints, c = J.center;
  for (let i = 0; i < n; i++) {
    const o = (counter * n + i) * 3;
    let px = P[o], py = P[o + 1], pz = P[o + 2];
    if (odd) {
      const q = (next * n + i) * 3;
      px = 0.5 * (px + P[q]);
      py = 0.5 * (py + P[q + 1]);
      pz = 0.5 * (pz + P[q + 2]);
    }
    const bx = (px - c[0]) * BOUNDS_SCALING;
    const by = (py - c[1]) * BOUNDS_SCALING;
    const bz = (pz - c[2]) * BOUNDS_SCALING;
    if (!started) {
      ballX[i] = bx; ballY[i] = by; ballZ[i] = bz;
    } else {
      ballX[i] = A * ballX[i] + B * bx;
      ballY[i] = A * ballY[i] + B * by;
      ballZ[i] = A * ballZ[i] + B * bz;
    }
    ballM[i] = massBase + 0.010 * Math.sin(t / 1300.0 - J.levels[i]);
  }
  started = true;
}

function updateMesh() {
  metaballs.setBalls(J.nPoints, ballX, ballY, ballZ, ballM);
  const count = metaballs.compute();
  let pos = blobGeometry.getAttribute('position');
  if (!pos || pos.array !== metaballs.positions) {
    blobGeometry.setAttribute('position', new THREE.BufferAttribute(metaballs.positions, 3).setUsage(THREE.DynamicDrawUsage));
    blobGeometry.setAttribute('normal', new THREE.BufferAttribute(metaballs.normals, 3).setUsage(THREE.DynamicDrawUsage));
  } else {
    pos.needsUpdate = true;
    blobGeometry.getAttribute('normal').needsUpdate = true;
  }
  blobGeometry.setDrawRange(0, count);
}

function updateBlobTransform() {
  const t = elapsedMs();
  const sz = 0.75 * Math.min(W, H);
  const m = new THREE.Matrix4();
  const d = THREE.MathUtils.degToRad;
  blob.matrix.identity()
    .multiply(m.makeTranslation(W / 2, H / 2, 0))
    .multiply(m.makeScale(sz, sz, sz))
    .multiply(m.makeRotationY(d(mouseXRotate)))
    .multiply(m.makeRotationY(d(40 * Math.sin(t / 65432.0))))
    .multiply(m.makeRotationZ(d(30 * Math.sin(t / 40000.0))));
  blob.matrixWorldNeedsUpdate = true;
}

function render() {
  updateBlobTransform();
  scene.updateMatrixWorld();

  // 1. silhouette of the blob, at 1/SHADOW_DIV resolution
  shadow.visible = false;
  scene.overrideMaterial = maskMaterial;
  renderer.setClearColor(0x000000, 1);
  renderer.setRenderTarget(maskRT);
  renderer.clear();
  renderer.render(scene, camera);
  scene.overrideMaterial = null;
  shadow.visible = true;

  // 2. separable Gaussian blur
  blurMaterial.uniforms.tex.value = maskRT.texture;
  blurMaterial.uniforms.step.value.set(1 / shadowW, 0);
  renderer.setRenderTarget(blurRT);
  renderer.render(blurScene, blurCamera);
  blurMaterial.uniforms.tex.value = blurRT.texture;
  blurMaterial.uniforms.step.value.set(0, 1 / shadowH);
  renderer.setRenderTarget(shadowRT);
  renderer.render(blurScene, blurCamera);

  // 3. the scene: blob, then the shadow plane behind it
  shadowMaterial.uniforms.tex.value = shadowRT.texture;
  renderer.setRenderTarget(null);
  renderer.setClearColor(new THREE.Color(...BACKGROUND), 1);
  renderer.clear();
  renderer.render(scene, camera);
}

// ---------------------------------------------------------------- main loop
// Exactly 60 frames per second: the display is redrawn only when a frame is due, whatever
// the monitor's refresh rate. If the browser falls behind, frames are dropped rather than
// sped up, so playback never runs faster or slower than intended.
let nextFrameAt = 0;
let pausedUntil = 0;

function frame(now) {
  requestAnimationFrame(frame);
  // Allow ~2 ms of slack so frames land reliably on the display's refreshes.
  if (now < nextFrameAt - 2) return;
  nextFrameAt = Math.max(nextFrameAt + 1000 / FPS, now);

  if (pausedUntil && now >= pausedUntil) pausedUntil = 0;
  updateMouse(!!pausedUntil); // the form can still be spun while paused
  if (!pausedUntil) {
    tick();
    updateMesh();
  }
  render();
}

function togglePause() {
  pausedUntil = pausedUntil ? 0 : performance.now() + PAUSE_MS;
}

// Secret (not in the info panel): while paused, the left/right arrow keys step one drawn
// frame (1/60 s) back or forward. Each step restarts the 10-second pause.
//
// Stepping back can't simply undo a frame, because the loop-seam smoothing carries state
// from frame to frame. Instead the joint motion is replayed (cheaply, without meshing) up to
// the target frame, starting one full loop earlier. That window always passes mid-loop,
// where the smoothing has no memory, so the replayed state matches the original exactly.
function stepFrame(dir) {
  if (!pausedUntil || !J) return;
  if (dir > 0) {
    tick();
  } else {
    const target = halfFrames - 1;
    if (target < 1) return; // already at the very first frame
    halfFrames = Math.max(0, target - 2 * J.nFrames);
    started = false;
    while (halfFrames < target) tick();
  }
  updateMesh();
  pausedUntil = performance.now() + PAUSE_MS;
}


// ---------------------------------------------------------------- interaction
function canvasXY(e) {
  const r = canvas.getBoundingClientRect();
  return [e.clientX - r.left, e.clientY - r.top];
}
window.addEventListener('pointermove', (e) => {
  [mouseX, mouseY] = canvasXY(e);
  mousePressed = (e.buttons & 1) === 1;
  wake();
});
canvas.addEventListener('pointerdown', (e) => {
  [mouseX, mouseY] = canvasXY(e);
  mousePressed = true;
  canvas.setPointerCapture(e.pointerId);
});
window.addEventListener('pointerup', () => { mousePressed = false; });
window.addEventListener('pointercancel', () => { mousePressed = false; });

function setMode(m) {
  mode = m;
  const url = new URL(location.href);
  if (m === '16x9') url.searchParams.set('mode', '16x9'); else url.searchParams.delete('mode');
  history.replaceState(null, '', url);
  layout();
}

function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen();
  else (document.documentElement.requestFullscreen || document.documentElement.webkitRequestFullscreen)
    .call(document.documentElement).catch?.(() => {});
}

// The help panel fades out after 10 seconds, or as soon as the user clicks anywhere.
let helpTimer = 0;
function showHelp(open) {
  helpEl.classList.toggle('open', open);
  clearTimeout(helpTimer);
  if (open) helpTimer = setTimeout(() => showHelp(false), 10000);
}
function toggleHelp() {
  showHelp(!helpEl.classList.contains('open'));
}
window.addEventListener('pointerdown', (e) => {
  if (!e.target.closest('#help-button')) showHelp(false);
});

window.addEventListener('keydown', (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  switch (e.key) {
    case ' ': if (!e.repeat) togglePause(); break;
    case 'ArrowRight': stepFrame(+1); break; // secret: frame step while paused
    case 'ArrowLeft': stepFrame(-1); break;
    case 'f': case 'F': toggleFullscreen(); break;
    case '1': if (!embedded) setMode('16x9'); break;
    case '2': if (!embedded) setMode('window'); break;
    case 'h': case 'H': case '?': toggleHelp(); break;
    case 'Escape': showHelp(false); break;
    default: return;
  }
  e.preventDefault();
  wake();
});

// The original hid the cursor. Here it, and the controls, fade out when idle.
let idleTimer = 0;
function wake() {
  document.body.classList.remove('idle');
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => document.body.classList.add('idle'), 2500);
}

document.getElementById('help-button').addEventListener('click', (e) => {
  toggleHelp();
  e.currentTarget.blur(); // keep the spacebar for pausing, not re-clicking the button
});
// Re-layout, and redraw immediately so a resize while paused doesn't leave a stale frame.
function relayout() {
  layout();
  if (J) render();
}
document.addEventListener('fullscreenchange', relayout);
window.addEventListener('resize', relayout);

// ---------------------------------------------------------------- start
async function main() {
  layout();
  wake();
  try {
    const [l, r] = await Promise.all(
      ['data/lwrist.bvh.txt', 'data/rwrist.bvh.txt'].map((u) =>
        fetch(u).then((res) => { if (!res.ok) throw new Error(`${u}: ${res.status}`); return res.text(); })));
    J = computeJointPositions([parseBVH(l), parseBVH(r)]);
  } catch (err) {
    msg.hidden = false;
    msg.textContent = 'Could not load the motion-capture data. Serve this folder over http ' +
      '(for example: python3 -m http.server) rather than opening the file directly. ' + err.message;
    throw err;
  }
  metaballs = new Metaballs(J.nPoints, GRID);
  ballX = new Float64Array(J.nPoints);
  ballY = new Float64Array(J.nPoints);
  ballZ = new Float64Array(J.nPoints);
  ballM = new Float64Array(J.nPoints);
  mouseX = mouseXBlur = W / 2;
  mouseY = mouseYBlur = H / 2;
  requestAnimationFrame(frame);
}
main();
