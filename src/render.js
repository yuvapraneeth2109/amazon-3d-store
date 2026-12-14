// Studio Render page — progressive, physically based path tracing of a single
// sofa using three-gpu-pathtracer (WebGPU). Opened from the catalog with:
//   render.html?model=/models/model1.glb&texture=red&pose=closed&name=Sofa
//
// Optional camera parameters (written by "Copy link to view"):
//   &view=hero|front|back|left34|right34|top|left|right|low
//   &cam=x,y,z&look=x,y,z&lens=40      (metres / millimetres)
//   &bg=studio|living                  (background set)

import {
  ACESFilmicToneMapping,
  AnimationMixer,
  Box3,
  Color,
  EquirectangularReflectionMapping,
  Group,
  LoopOnce,
  MathUtils,
  PerspectiveCamera,
  PropertyBinding,
  RectAreaLight,
  Scene,
  Sphere,
  SRGBColorSpace,
  TextureLoader,
  Vector3,
  WebGPURenderer,
} from 'three/webgpu';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { HDRLoader } from 'three/examples/jsm/loaders/HDRLoader.js';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { WebGPUPathTracer, OIDNDenoiser } from 'three-gpu-pathtracer/webgpu';
import { GenerateMeshBVHWorker } from 'three-mesh-bvh/worker';
import { initUNetFromURL } from 'oidn-webgpu';
import { Backdrop } from './render/Backdrop.js';

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const ENV_URL = '/HDR_Avataar_engine.hdr';
const DENOISE_WEIGHTS_URL = '/denoise/rt_hdr_alb_nrm.tza';

// Same fabric sets and brightness boosts as the catalog, so renders match.
// Navy photographs much darker than red, so its base colour is lifted.
// Fabric_Mat_G is the metal frame — it is never brightened, because a
// metal albedo above 1.0 adds energy and blows out in a path tracer.
const COLORS = {
  red: { label: 'Red', hex: '#801822', brightness: 1.0 },
  blue: { label: 'Blue', hex: '#1a365d', brightness: 2.6 },
};
const FRAME_MATERIAL = 'Fabric_Mat_G';

const QUALITY = {
  draft: { samples: 32, caption: '32 samples per pixel · quick preview' },
  high: { samples: 256, caption: '256 samples per pixel · catalog quality' },
  ultra: { samples: 1024, caption: '1024 samples per pixel · hero shots, slow on phones' },
};

const SIZES = {
  screen: null,
  fhd: [1920, 1080],
  square: [2048, 2048],
  portrait: [1600, 2000],
  uhd: [3840, 2160],
};

// Camera angle presets. Angles are measured around the sofa:
//   rotate 0° = straight in front, +90° = from the right, ±180° = from behind
//   height 0° = level with the look-at point, 88° = looking straight down
// lookAt is the look-at height as a fraction of the sofa's height.
const VIEWS = {
  hero: { label: 'Hero ¾', rotate: -30, height: 14, lookAt: 0.42 },
  front: { label: 'Front', rotate: 0, height: 6, lookAt: 0.45 },
  back: { label: 'Back', rotate: 180, height: 12, lookAt: 0.45 },
  left34: { label: 'Left ¾', rotate: -45, height: 16, lookAt: 0.42 },
  right34: { label: 'Right ¾', rotate: 45, height: 16, lookAt: 0.42 },
  top: { label: 'Top', rotate: 0, height: 88, lookAt: 0.3 },
  left: { label: 'Left side', rotate: -90, height: 6, lookAt: 0.45 },
  right: { label: 'Right side', rotate: 90, height: 6, lookAt: 0.45 },
  low: { label: 'Low angle', rotate: -25, height: -4, lookAt: 0.6 },
};
const DEFAULT_VIEW = 'hero';

// Background sets. "studio" is the seamless backdrop built in code; the
// others are room models. For a room:
//   sofaSpot   where the sofa stands, in the room file's own coordinates
//              (the room is moved so this spot becomes the world origin)
//   bounds     the space the camera may move in, in the room file's
//              coordinates, kept clear of the walls and the ceiling
//   blockedViews  presets that would look out of an open side of the set
const BACKGROUNDS = {
  studio: {
    label: 'Studio',
    caption: 'Seamless studio backdrop. It turns with the camera, so every angle works.',
  },
  living: {
    label: 'Living room',
    url: '/backgrounds/living-room.glb',
    sofaSpot: [-0.49, 0, 0.6], // centre of the carpet
    bounds: { min: [-3.7, 0.05, -1.6], max: [1.6, 2.3, 4.2] },
    blockedViews: ['back', 'right'],
    caption: 'Back and Right side are off here — those sides of the room are open.',
    // Photo lighting, in sofa coordinates (origin = sofa centre on the floor).
    // These are invisible to the camera, like softboxes outside the frame.
    // The room on its own is only lit through the window and open sides.
    lights: [
      // Key: large softbox high, front-left of the sofa
      { position: [-1.7, 2.1, 2.2], target: [0, 0.5, 0], width: 1.8, height: 1.2, intensity: 6 },
      // Fill: soft light bounced off the ceiling above the sofa
      { position: [0.2, 2.36, 0.4], target: [0.2, 0, 0.4], width: 2.4, height: 2.0, intensity: 2 },
    ],
  },
};
// Products that open in a room instead of the studio.
const PRODUCT_BACKGROUND = {
  '/models/model7.glb': 'living',
};

const HEIGHT_LIMITS = [-30, 88]; // degrees
const LENS_LIMITS = [18, 135]; // mm, full-frame equivalent
const DEFAULT_LENS = 40;
const SENSOR_HEIGHT = 24; // mm, full-frame sensor
const MIN_CAMERA_Y = 0.03; // metres — the camera never goes under the floor

// ---------------------------------------------------------------------------
// URL parameters (validated — only local catalog models are loadable)
// ---------------------------------------------------------------------------

const params = new URLSearchParams(window.location.search);
const rawModel = params.get('model') || '/models/model1.glb';
const MODEL_URL = /^\/models\/[\w-]+\.glb$/.test(rawModel) ? rawModel : '/models/model1.glb';
const PRODUCT_NAME = (params.get('name') || 'Sofa').slice(0, 80);
const HAS_COLORS = params.has('texture') && params.get('texture') in COLORS;

function parseVector(value) {
  if (!value) return null;
  const parts = value.split(',').map(Number);
  if (parts.length !== 3 || !parts.every(Number.isFinite)) return null;
  return new Vector3(...parts);
}

const URL_CAMERA = {
  view: params.get('view') in VIEWS ? params.get('view') : null,
  position: parseVector(params.get('cam')),
  target: parseVector(params.get('look')),
  lens: Number.isFinite(parseFloat(params.get('lens'))) ? parseFloat(params.get('lens')) : null,
};

const state = {
  background:
    params.get('bg') in BACKGROUNDS ? params.get('bg') : PRODUCT_BACKGROUND[MODEL_URL] || 'studio',
  color: HAS_COLORS ? params.get('texture') : null,
  pose: params.get('pose') === 'open' ? 'open' : 'closed',
  quality: 'high',
  size: 'screen',
  exposure: 1.0,
  denoise: true,
  complete: false,
  lens: clamp(URL_CAMERA.lens ?? DEFAULT_LENS, ...LENS_LIMITS),
  view: DEFAULT_VIEW, // active preset, or null for a custom camera
};

// ---------------------------------------------------------------------------
// DOM
// ---------------------------------------------------------------------------

const $ = (id) => document.getElementById(id);
const stage = $('stage');
const overlay = $('overlay');
const overlayTitle = $('overlay-title');
const overlayDetail = $('overlay-detail');
const overlayBarFill = $('overlay-bar-fill');
const statusBox = $('status');
const statusText = $('status-text');
const statusTime = $('status-time');
const progressFill = $('progress-fill');
const downloadBtn = $('download-btn');
const resetViewBtn = $('reset-view-btn');
const sizeSelect = $('size-select');
const sizeCaption = $('size-caption');
const exposureInput = $('exposure');
const exposureValue = $('exposure-value');
const denoiseToggle = $('denoise-toggle');
const qualityCaption = $('quality-caption');
const copyCoordsBtn = $('copy-coords-btn');
const copyLinkBtn = $('copy-link-btn');
const backgroundCaption = $('background-caption');

// Slider + number pairs for the orbit controls
const orbitInputs = {
  rotate: { range: $('azimuth-range'), num: $('azimuth-num'), decimals: 0 },
  height: { range: $('elevation-range'), num: $('elevation-num'), decimals: 0 },
  distance: { range: $('distance-range'), num: $('distance-num'), decimals: 2 },
  lens: { range: $('lens-range'), num: $('lens-num'), decimals: 0 },
};
const coordInputs = {
  camera: [$('cam-x'), $('cam-y'), $('cam-z')],
  target: [$('look-x'), $('look-y'), $('look-z')],
};

document.title = `${PRODUCT_NAME} · Studio Render`;
$('product-title').textContent = PRODUCT_NAME;

// "Open 3D viewer instead" keeps the same model and colour.
{
  const fallback = new URLSearchParams({ model: MODEL_URL });
  if (state.color) fallback.set('texture', state.color);
  $('fallback-3d-link').href = `ar.html?${fallback.toString()}`;
}

// ---------------------------------------------------------------------------
// Three.js / path tracer objects
// ---------------------------------------------------------------------------

let renderer, pathTracer, denoiser, camera, controls, scene;
let modelRoot = null;
let poseController = null;
let backdropPivot = null; // the studio set
let activeRoom = null; // { key, root, bounds: Box3 } while a room is shown
const roomCache = new Map(); // key -> Promise<Object3D>
let downloadRequested = false;

const gltfLoader = new GLTFLoader();
gltfLoader.setMeshoptDecoder(MeshoptDecoder); // room files use meshopt compression
let sceneReady = false;

// Measurements of the placed sofa, used for framing and limits.
// { height, halfX, halfZ, radius, minDistance, maxDistance }
let framing = null;

// True while the code (not the user) is moving the camera.
let movingCameraInCode = false;
let uiSyncPending = false;

// All scene edits run one after another so a fast double-click can't
// interleave texture swaps or rebuilds.
let editQueue = Promise.resolve();
function queueEdit(fn) {
  editQueue = editQueue.then(fn).catch((err) => {
    console.error(err);
    setStatus('Something went wrong — try again', 0);
  });
  return editQueue;
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

init().catch((err) => {
  console.error(err);
  showError(
    'This render couldn’t start',
    'Something went wrong while preparing the scene. Try reloading the page, or use the regular 3D viewer.'
  );
});

async function init() {
  buildPanel();
  setCameraUiEnabled(false);

  if (!(await isWebGPUAvailable())) {
    showError(
      'Studio Render needs WebGPU',
      'This browser can’t run the path tracer. It works in Chrome or Edge on desktop and Android, and Safari on iPhone, iPad and Mac (iOS / macOS 26 or newer).'
    );
    return;
  }

  // Renderer
  renderer = new WebGPURenderer({ antialias: false, trackTimestamp: true });
  await renderer.init();
  if (!renderer.backend || !renderer.backend.isWebGPUBackend) {
    showError(
      'Studio Render needs WebGPU',
      'Your browser fell back to WebGL, which the path tracer doesn’t support.'
    );
    return;
  }
  renderer.toneMapping = ACESFilmicToneMapping;
  renderer.toneMappingExposure = state.exposure;
  stage.appendChild(renderer.domElement);

  // Path tracer
  pathTracer = new WebGPUPathTracer(renderer);
  pathTracer.setBVHWorker(GenerateMeshBVHWorker);
  pathTracer.maxSamples = QUALITY[state.quality].samples;
  pathTracer.filterGlossyFactor = 0.5;
  pathTracer.addEventListener('progress', onTracerProgress);
  pathTracer.addEventListener('complete', onTracerComplete);

  denoiser = new OIDNDenoiser({ initUNetFromURL, auxWeightsUrl: DENOISE_WEIGHTS_URL });
  denoiser.addEventListener('error', (e) => {
    console.warn('Denoiser failed, continuing without it:', e.error);
    state.denoise = false;
    denoiseToggle.checked = false;
    denoiseToggle.disabled = true;
    pathTracer.setDenoiser(null);
  });
  pathTracer.setDenoiser(state.denoise ? denoiser : null);

  // Camera + controls
  camera = new PerspectiveCamera(fovFromLens(state.lens), 1, 0.01, 500);
  controls = new OrbitControls(camera, renderer.domElement);
  controls.enableDamping = false; // damping would keep resetting the accumulation
  controls.enablePan = false;
  // Angle limits match the Height slider; the floor is handled separately.
  controls.minPolarAngle = MathUtils.degToRad(90 - HEIGHT_LIMITS[1]);
  controls.maxPolarAngle = MathUtils.degToRad(90 - HEIGHT_LIMITS[0]);
  controls.addEventListener('change', onUserMovedCamera);

  // Load the environment and the model together
  setOverlay('Loading model…', '', 0);
  const [envMap, gltf] = await Promise.all([
    new HDRLoader().loadAsync(ENV_URL),
    gltfLoader.loadAsync(MODEL_URL, (e) => {
      if (e.total) {
        const mb = (n) => (n / 1048576).toFixed(1);
        setOverlay('Loading model…', `${mb(e.loaded)} of ${mb(e.total)} MB`, e.loaded / e.total);
      }
    }),
  ]).catch((err) => {
    console.error(err);
    showError('Couldn’t load this sofa', 'The 3D model or lighting file failed to download. Check your connection and reload.');
    throw err;
  });

  // Scene
  scene = new Scene();
  envMap.mapping = EquirectangularReflectionMapping;
  scene.environment = envMap;
  scene.background = new Color(0xe4e4e8); // matches the backdrop, seen only at the far edges

  modelRoot = gltf.scene;
  scene.add(modelRoot);

  // Pose (footrest) — only for models whose animation has an "Open" clip
  poseController = createPoseController(gltf);
  $('pose-section').hidden = !poseController;
  if (poseController) poseController.apply(state.pose);
  else state.pose = 'closed';
  syncPressed('pose-buttons', 'data-pose', state.pose);

  // Fabric
  if (state.color) {
    setOverlay('Applying fabric…', '', 1);
    await applyFabric(state.color);
  }

  // Sit the sofa on the floor, centred, and build the studio around it
  placeModelAndBackdrop();
  if (state.background !== 'studio') {
    try {
      await setBackgroundSet(state.background);
    } catch (err) {
      console.error(err);
      setBackgroundSet('studio');
      backgroundCaption.textContent = 'The room couldn’t load, so the studio backdrop is used instead.';
    }
  } else {
    setBackgroundSet('studio');
  }
  applyOutputSize();
  applyInitialCamera();

  setOverlay('Preparing the scene…', 'Building acceleration structures', 0);
  await pathTracer.setScene(scene, camera);
  sceneReady = true;

  new ResizeObserver(() => requestAnimationFrame(applyOutputSize)).observe(stage);
  downloadBtn.disabled = false;
  resetViewBtn.disabled = false;
  setCameraUiEnabled(true);
  scheduleUiSync();
  renderer.setAnimationLoop(animate);
}

async function isWebGPUAvailable() {
  if (!navigator.gpu) return false;
  try {
    const adapter = await navigator.gpu.requestAdapter();
    return !!adapter;
  } catch {
    return false;
  }
}

function animate() {
  pathTracer.renderSample();

  // The canvas must be read in the same task it was drawn in.
  if (downloadRequested) {
    downloadRequested = false;
    saveCanvasAsPng();
  }
}

// ---------------------------------------------------------------------------
// Model setup
// ---------------------------------------------------------------------------

// Models 1–5 store a closed sofa and an open (footrest out) sofa as two
// separate part sets. Their animation shrinks one set away and grows the
// other in. Jumping the mixer to the first or last frame gives a clean
// closed or open pose; the shrunken set is then hidden so it never
// reaches the path tracer.
function createPoseController(gltf) {
  const clips = gltf.animations || [];
  if (!clips.some((clip) => /open/i.test(clip.name))) return null;

  const mixer = new AnimationMixer(gltf.scene);
  let duration = 0;
  const animatedNodes = new Set();

  for (const clip of clips) {
    const action = mixer.clipAction(clip);
    action.setLoop(LoopOnce, 1);
    action.clampWhenFinished = true;
    action.play();
    duration = Math.max(duration, clip.duration);
    for (const track of clip.tracks) {
      const { nodeName } = PropertyBinding.parseTrackName(track.name);
      const node = gltf.scene.getObjectByName(nodeName);
      if (node) animatedNodes.add(node);
    }
  }

  return {
    apply(pose) {
      mixer.setTime(pose === 'open' ? duration : 0);
      for (const node of animatedNodes) {
        const s = node.scale;
        node.visible = Math.max(Math.abs(s.x), Math.abs(s.y), Math.abs(s.z)) > 0.005;
      }
      gltf.scene.updateMatrixWorld(true);
    },
  };
}

const textureLoader = new TextureLoader();
const textureCache = new Map();

function loadTexture(url, isColor) {
  if (!textureCache.has(url)) {
    textureCache.set(
      url,
      textureLoader.loadAsync(url).then((tex) => {
        tex.flipY = false; // glTF UV convention
        if (isColor) tex.colorSpace = SRGBColorSpace;
        return tex;
      })
    );
  }
  return textureCache.get(url);
}

async function applyFabric(colorKey) {
  const { brightness } = COLORS[colorKey];
  const materials = new Map();

  modelRoot.traverse((obj) => {
    if (!obj.isMesh) return;
    const list = Array.isArray(obj.material) ? obj.material : [obj.material];
    for (const mat of list) {
      const match = (mat.name || '').match(/Fabric_Mat_[A-G]/i);
      if (match) materials.set(mat, match[0]);
    }
  });

  await Promise.all(
    [...materials].map(async ([mat, slot]) => {
      const base = `/textures/${colorKey}/${slot}`;
      const [map, normalMap, roughnessMap, metalnessMap] = await Promise.all([
        loadTexture(`${base}_BaseColor.jpg`, true),
        loadTexture(`${base}_Normal.jpg`, false),
        loadTexture(`${base}_Roughness.jpg`, false),
        loadTexture(`${base}_Metallic.jpg`, false),
      ]);
      mat.map = map;
      mat.normalMap = normalMap;
      mat.roughnessMap = roughnessMap; // read from the green channel
      mat.metalnessMap = metalnessMap; // read from the blue channel
      mat.roughness = 1;
      mat.metalness = 1;
      mat.color.setScalar(slot.toUpperCase() === FRAME_MATERIAL.toUpperCase() ? 1 : brightness);
      mat.needsUpdate = true;
    })
  );
}

function computeVisibleBox(root) {
  root.updateMatrixWorld(true);
  const box = new Box3();
  root.traverseVisible((obj) => {
    if (obj.isMesh) box.expandByObject(obj, false);
  });
  return box;
}

function placeModelAndBackdrop() {
  // Centre on X/Z and stand on y = 0, using the visible (closed) pose.
  // From here on the world origin is the centre of the sofa on the floor.
  const box = computeVisibleBox(modelRoot);
  const center = box.getCenter(new Vector3());
  modelRoot.position.x -= center.x;
  modelRoot.position.z -= center.z;
  modelRoot.position.y -= box.min.y;
  modelRoot.updateMatrixWorld(true);

  const placed = computeVisibleBox(modelRoot);
  const size = placed.getSize(new Vector3());
  const radius = placed.getBoundingSphere(new Sphere()).radius;
  const span = Math.max(size.x, size.z, 1);

  const minDistance = Math.max(0.2, radius * 0.35);
  // Far enough to frame the whole sofa with the longest lens.
  const maxDistance = (radius / Math.sin(MathUtils.degToRad(fovFromLens(LENS_LIMITS[1])) / 2)) * 1.3;

  framing = {
    height: size.y,
    halfX: size.x / 2,
    halfZ: size.z / 2,
    radius,
    minDistance,
    maxDistance,
  };
  controls.minDistance = minDistance;
  controls.maxDistance = maxDistance;

  // The studio backdrop sits behind the sofa and turns to stay opposite the
  // camera, so every angle — including the back — gets a seamless background.
  // Its wall is far enough out that it never cuts through the sofa.
  const wallDistance = Math.hypot(size.x, size.z) / 2 + span * 0.35;
  const backdrop = new Backdrop({
    width: maxDistance * 6,
    depth: wallDistance + maxDistance * 1.2,
    curve: span * 1.2,
    height: Math.max(size.y * 4, span * 4),
  });
  backdrop.position.set(0, -0.001, -wallDistance);
  backdropPivot = new Group();
  backdropPivot.name = 'BackdropPivot';
  backdropPivot.add(backdrop);
  scene.add(backdropPivot);

  // Distance slider limits
  for (const el of [orbitInputs.distance.range, orbitInputs.distance.num]) {
    el.min = minDistance.toFixed(2);
    el.max = maxDistance.toFixed(2);
  }
}

// ---------------------------------------------------------------------------
// Background sets (studio backdrop or a room)
// ---------------------------------------------------------------------------

function loadRoom(key) {
  if (!roomCache.has(key)) {
    const promise = gltfLoader.loadAsync(BACKGROUNDS[key].url, (e) => {
      if (e.total) {
        const mb = (n) => (n / 1048576).toFixed(1);
        setStatus(`Loading room… ${mb(e.loaded)} of ${mb(e.total)} MB`, e.loaded / e.total);
      }
    }).then((gltf) => {
      const config = BACKGROUNDS[key];
      const set = new Group();
      set.name = `Room:${key}`;

      // Move the room so the sofa spot lands on the world origin.
      const room = gltf.scene;
      const [x, y, z] = config.sofaSpot;
      room.position.set(-x, -y, -z);
      set.add(room);

      for (const spec of config.lights || []) {
        const light = new RectAreaLight(0xffffff, spec.intensity, spec.width, spec.height);
        light.position.set(...spec.position);
        light.lookAt(new Vector3(...spec.target));
        light.visibleToCameraRays = false; // a softbox outside the frame
        set.add(light);
      }

      set.updateMatrixWorld(true);
      return set;
    });
    // A failed download can be retried later.
    promise.catch(() => roomCache.delete(key));
    roomCache.set(key, promise);
  }
  return roomCache.get(key);
}

// Swaps the studio backdrop and room models in the scene. The caller
// re-captures the scene for the path tracer afterwards.
async function setBackgroundSet(key) {
  const config = BACKGROUNDS[key];
  const room = config.url ? await loadRoom(key) : null;

  if (activeRoom) {
    scene.remove(activeRoom.root);
    activeRoom = null;
  }
  if (room) {
    scene.remove(backdropPivot);
    scene.add(room);
    const [sx, sy, sz] = config.sofaSpot;
    const { min, max } = config.bounds;
    activeRoom = {
      key,
      root: room,
      bounds: new Box3(
        new Vector3(min[0] - sx, min[1] - sy, min[2] - sz),
        new Vector3(max[0] - sx, max[1] - sy, max[2] - sz)
      ),
    };
  } else if (!backdropPivot.parent) {
    scene.add(backdropPivot);
  }

  state.background = key;
  syncPressed('background-buttons', 'data-background', key);
  backgroundCaption.textContent = config.caption;
  updatePresetAvailability();
}

function isViewBlocked(key) {
  return !!activeRoom && (BACKGROUNDS[activeRoom.key].blockedViews || []).includes(key);
}

function updatePresetAvailability() {
  for (const btn of $('preset-buttons').querySelectorAll('button[data-view]')) {
    const blocked = isViewBlocked(btn.dataset.view);
    btn.disabled = !sceneReady || blocked;
    btn.title = blocked ? 'Not available in this room — that side of the room is open' : '';
  }
}

async function changeBackground(key) {
  if (key === state.background) return;
  const previous = state.background;
  syncPressed('background-buttons', 'data-background', key);
  setStatus(BACKGROUNDS[key].url ? 'Loading room…' : 'Switching background…', 0);
  try {
    await setBackgroundSet(key);
  } catch (err) {
    console.error(err);
    syncPressed('background-buttons', 'data-background', previous);
    setStatus('The room couldn’t load — check your connection and try again', 0);
    return;
  }

  // Keep the camera usable in the new set.
  if (state.view && isViewBlocked(state.view)) {
    applyView(DEFAULT_VIEW, { autoLens: true });
  } else if (state.view) {
    applyView(state.view, { autoLens: true });
  } else {
    setCameraPosition(camera.position.clone(), controls.target.clone());
  }

  setStatus('Preparing the scene…', 0);
  await pathTracer.setScene(scene, camera);
  afterCameraMoved();
}

// ---------------------------------------------------------------------------
// Camera
// ---------------------------------------------------------------------------

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function fovFromLens(lens) {
  return MathUtils.radToDeg(2 * Math.atan(SENSOR_HEIGHT / (2 * lens)));
}

// Wraps an angle in degrees to -180…180.
function wrapDegrees(deg) {
  return ((((deg + 180) % 360) + 360) % 360) - 180;
}

// Camera position for an orbit around `target`.
function positionFromOrbit(target, rotate, height, distance) {
  const az = MathUtils.degToRad(rotate);
  const el = MathUtils.degToRad(height);
  return new Vector3(
    target.x + distance * Math.cos(el) * Math.sin(az),
    target.y + distance * Math.sin(el),
    target.z + distance * Math.cos(el) * Math.cos(az)
  );
}

// Orbit angles of the current camera around the current look-at point.
function currentOrbit() {
  const offset = camera.position.clone().sub(controls.target);
  const distance = Math.max(offset.length(), 1e-6);
  return {
    rotate: wrapDegrees(MathUtils.radToDeg(Math.atan2(offset.x, offset.z))),
    height: MathUtils.radToDeg(Math.asin(clamp(offset.y / distance, -1, 1))),
    distance,
  };
}

// Keeps the look-at point on or around the sofa.
function constrainTarget(target) {
  const r = framing.radius;
  const result = new Vector3(
    clamp(target.x, -(framing.halfX + r), framing.halfX + r),
    clamp(target.y, 0, framing.height + r * 0.5),
    clamp(target.z, -(framing.halfZ + r), framing.halfZ + r)
  );
  if (activeRoom) activeRoom.bounds.clampPoint(result, result);
  return result;
}

// In a room, slides the camera toward the look-at point until it is inside
// the room (same angle, shorter distance), so it never ends up behind a
// wall or above the ceiling. Returns how far along it had to stop (1 = not moved).
function pullInsideRoom(target, position) {
  if (!activeRoom) return 1;
  const { min, max } = activeRoom.bounds;
  const dir = position.clone().sub(target);
  let t = 1;
  for (const axis of ['x', 'y', 'z']) {
    const d = dir[axis];
    if (d > 1e-9) t = Math.min(t, (max[axis] - target[axis]) / d);
    else if (d < -1e-9) t = Math.min(t, (min[axis] - target[axis]) / d);
  }
  t = clamp(t, 0.05, 1);
  position.copy(target).addScaledVector(dir, t);
  return t;
}

// Applies slider limits, then lifts the camera if it would end up under the floor.
function constrainOrbit(target, rotate, height, distance) {
  distance = clamp(distance, framing.minDistance, framing.maxDistance);
  height = clamp(height, ...HEIGHT_LIMITS);
  const y = target.y + distance * Math.sin(MathUtils.degToRad(height));
  if (y < MIN_CAMERA_Y) {
    height = MathUtils.radToDeg(Math.asin(clamp((MIN_CAMERA_Y - target.y) / distance, -1, 1)));
  }
  return { rotate: wrapDegrees(rotate), height, distance };
}

// Distance at which the whole sofa fills the frame for the current lens and aspect.
function fitDistance() {
  const vFov = MathUtils.degToRad(camera.fov);
  const hFov = 2 * Math.atan(Math.tan(vFov / 2) * camera.aspect);
  return (framing.radius / Math.sin(Math.min(vFov, hFov) / 2)) * 0.92;
}

// The one place the code moves the camera.
function setCameraOrbit(target, rotate, height, distance) {
  const safeTarget = constrainTarget(target);
  const orbit = constrainOrbit(safeTarget, rotate, height, distance);
  const position = positionFromOrbit(safeTarget, orbit.rotate, orbit.height, orbit.distance);
  pullInsideRoom(safeTarget, position);
  camera.position.copy(position);
  controls.target.copy(safeTarget);

  movingCameraInCode = true;
  controls.update();
  movingCameraInCode = false;

  afterCameraMoved();
}

function setCameraPosition(position, target) {
  const safeTarget = constrainTarget(target);
  const offset = position.clone().sub(safeTarget);
  const distance = Math.max(offset.length(), 1e-6);
  setCameraOrbit(
    safeTarget,
    MathUtils.radToDeg(Math.atan2(offset.x, offset.z)),
    MathUtils.radToDeg(Math.asin(clamp(offset.y / distance, -1, 1))),
    distance
  );
}

function setLens(lens) {
  state.lens = clamp(Math.round(lens), ...LENS_LIMITS);
  camera.fov = fovFromLens(state.lens);
  camera.updateProjectionMatrix();
  if (state.view) {
    // A preset keeps its framing: the camera moves in or out with the lens.
    applyView(state.view);
  } else {
    afterCameraMoved();
  }
}

// autoLens: in a room the walls can stop the camera before it is far
// enough back; the lens is then widened so the whole sofa still fits.
function applyView(key, { autoLens = false } = {}) {
  const view = VIEWS[key];
  if (!view || !framing) return;
  if (isViewBlocked(key)) key = DEFAULT_VIEW;
  state.view = key;
  syncPressed('preset-buttons', 'data-view', key);

  const preset = VIEWS[key];
  const target = constrainTarget(new Vector3(0, framing.height * preset.lookAt, 0));

  if (autoLens && activeRoom) {
    // Start from the default lens and widen it only if the room is too small.
    setFov(fovFromLens(DEFAULT_LENS));
    const wanted = fitDistance();
    const orbit = constrainOrbit(target, preset.rotate, preset.height, wanted);
    const position = positionFromOrbit(target, orbit.rotate, orbit.height, orbit.distance);
    const reach = pullInsideRoom(target, position) * orbit.distance;
    if (reach < wanted * 0.999) {
      const fitFov = 2 * Math.asin(clamp((framing.radius * 0.92) / reach, 0, 1));
      const vFov = camera.aspect >= 1 ? fitFov : 2 * Math.atan(Math.tan(fitFov / 2) / camera.aspect);
      const lens = SENSOR_HEIGHT / (2 * Math.tan(vFov / 2));
      setFov(fovFromLens(clamp(Math.floor(lens), ...LENS_LIMITS)));
    }
  }

  setCameraOrbit(target, preset.rotate, preset.height, fitDistance());
}

function setFov(fov) {
  camera.fov = fov;
  camera.updateProjectionMatrix();
  // Keep the panel's lens value in step (rounded to whole millimetres).
  state.lens = Math.round(SENSOR_HEIGHT / (2 * Math.tan(MathUtils.degToRad(fov) / 2)));
}

function setCustomView() {
  if (state.view === null) return;
  state.view = null;
  syncPressed('preset-buttons', 'data-view', null);
}

function applyInitialCamera() {
  if (URL_CAMERA.position && URL_CAMERA.target) {
    setCustomView();
    setCameraPosition(URL_CAMERA.position, URL_CAMERA.target);
  } else {
    applyView(URL_CAMERA.view || DEFAULT_VIEW, { autoLens: URL_CAMERA.lens === null });
  }
}

// OrbitControls "change" — the user dragged or zoomed.
function onUserMovedCamera() {
  if (movingCameraInCode) return;

  // Keep the camera above the floor, and inside the room walls, while orbiting.
  const outsideRoom = activeRoom && !activeRoom.bounds.containsPoint(camera.position);
  if (camera.position.y < MIN_CAMERA_Y || outsideRoom) {
    const { rotate, height, distance } = currentOrbit();
    const orbit = constrainOrbit(controls.target, rotate, height, distance);
    const position = positionFromOrbit(controls.target, orbit.rotate, orbit.height, orbit.distance);
    pullInsideRoom(controls.target, position);
    camera.position.copy(position);
    movingCameraInCode = true;
    controls.update();
    movingCameraInCode = false;
  }

  setCustomView();
  afterCameraMoved();
}

function afterCameraMoved() {
  if (backdropPivot && backdropPivot.parent) {
    // Turn the backdrop so its wall stays directly behind the sofa.
    const angle = Math.atan2(camera.position.x, camera.position.z);
    const delta = Math.abs(wrapDegrees(MathUtils.radToDeg(angle - backdropPivot.rotation.y)));
    if (delta > 0.05) {
      backdropPivot.rotation.y = angle;
      backdropPivot.updateMatrixWorld(true);
      if (sceneReady) pathTracer.updateTransforms();
    }
  }
  if (sceneReady) pathTracer.updateCamera();
  scheduleUiSync();
}

// ---------------------------------------------------------------------------
// Camera panel
// ---------------------------------------------------------------------------

function formatNumber(value, decimals) {
  const fixed = value.toFixed(decimals);
  return fixed === `-${(0).toFixed(decimals)}` ? (0).toFixed(decimals) : fixed;
}

function scheduleUiSync() {
  if (uiSyncPending) return;
  uiSyncPending = true;
  requestAnimationFrame(() => {
    uiSyncPending = false;
    syncCameraUi();
  });
}

// Writes the live camera values into the panel. A field the user is
// typing in is left alone.
function syncCameraUi() {
  if (!camera || !framing) return;
  const orbit = currentOrbit();
  const values = {
    rotate: orbit.rotate,
    height: orbit.height,
    distance: orbit.distance,
    lens: state.lens,
  };
  for (const [key, { range, num, decimals }] of Object.entries(orbitInputs)) {
    const text = formatNumber(values[key], decimals);
    if (document.activeElement !== range) range.value = text;
    if (document.activeElement !== num) num.value = text;
  }

  const write = (inputs, vector) => {
    inputs.forEach((input, i) => {
      if (document.activeElement !== input) input.value = formatNumber(vector.getComponent(i), 2);
    });
  };
  write(coordInputs.camera, camera.position);
  write(coordInputs.target, controls.target);
}

function setCameraUiEnabled(enabled) {
  const elements = [
    ...$('preset-buttons').querySelectorAll('button'),
    ...$('background-buttons').querySelectorAll('button'),
    ...Object.values(orbitInputs).flatMap(({ range, num }) => [range, num]),
    ...coordInputs.camera,
    ...coordInputs.target,
    copyCoordsBtn,
    copyLinkBtn,
  ];
  for (const el of elements) el.disabled = !enabled;
  if (enabled) updatePresetAvailability();
}

function readNumber(input, fallback) {
  const value = parseFloat(input.value);
  return Number.isFinite(value) ? value : fallback;
}

function onOrbitInput(key, value) {
  if (!sceneReady) return;
  if (key === 'lens') {
    setLens(value);
    return;
  }
  setCustomView();
  const orbit = currentOrbit();
  orbit[key] = value;
  setCameraOrbit(controls.target.clone(), orbit.rotate, orbit.height, orbit.distance);
}

function onCoordinateInput() {
  if (!sceneReady) return;
  const read = (inputs, current) =>
    new Vector3(...inputs.map((input, i) => readNumber(input, current.getComponent(i))));
  const position = read(coordInputs.camera, camera.position);
  const target = read(coordInputs.target, controls.target);
  setCustomView();
  setCameraPosition(position, target);
  scheduleUiSync(); // show the values after limits were applied
}

function describeCamera() {
  const p = camera.position;
  const t = controls.target;
  const o = currentOrbit();
  const v = (vec) => `x=${formatNumber(vec.x, 2)}, y=${formatNumber(vec.y, 2)}, z=${formatNumber(vec.z, 2)}`;
  return [
    `Product: ${PRODUCT_NAME}`,
    `View: ${state.view ? VIEWS[state.view].label : 'Custom'}`,
    `Camera (m): ${v(p)}`,
    `Look at (m): ${v(t)}`,
    `Lens: ${state.lens} mm`,
    `Rotate: ${formatNumber(o.rotate, 1)}°  Height: ${formatNumber(o.height, 1)}°  Distance: ${formatNumber(o.distance, 2)} m`,
  ].join('\n');
}

function currentViewLink() {
  const url = new URL(window.location.href);
  const p = url.searchParams;
  for (const key of ['view', 'cam', 'look', 'lens', 'bg']) p.delete(key);
  p.set('bg', state.background);
  if (state.color) p.set('texture', state.color);
  if (poseController) p.set('pose', state.pose);
  if (state.view) {
    p.set('view', state.view); // presets re-fit to any screen or image size
  } else {
    const v = (vec) => [vec.x, vec.y, vec.z].map((n) => formatNumber(n, 3)).join(',');
    p.set('cam', v(camera.position));
    p.set('look', v(controls.target));
  }
  p.set('lens', String(state.lens));
  return url.toString();
}

async function copyText(text, button) {
  const original = button.textContent;
  let ok = false;
  try {
    await navigator.clipboard.writeText(text);
    ok = true;
  } catch {
    // Fallback for browsers without the async clipboard API
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    try {
      ok = document.execCommand('copy');
    } catch {
      ok = false;
    }
    area.remove();
  }
  button.textContent = ok ? 'Copied ✓' : 'Copy failed';
  setTimeout(() => {
    button.textContent = original;
  }, 1600);
}

// ---------------------------------------------------------------------------
// Output size
// ---------------------------------------------------------------------------

function applyOutputSize() {
  if (!renderer || !camera) return;
  const rect = stage.getBoundingClientRect();
  const fixed = SIZES[state.size];
  const canvas = renderer.domElement;

  if (!fixed) {
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(rect.width, rect.height); // also sets the CSS size
    camera.aspect = rect.width / rect.height;
  } else {
    const [w, h] = fixed;
    renderer.setPixelRatio(1);
    renderer.setSize(w, h, false);
    const fit = Math.min((rect.width - 32) / w, (rect.height - 32) / h);
    canvas.style.width = `${Math.floor(w * fit)}px`;
    canvas.style.height = `${Math.floor(h * fit)}px`;
    camera.aspect = w / h;
  }

  camera.updateProjectionMatrix();
  sizeCaption.textContent = `Output: ${canvas.width} × ${canvas.height} px`;

  if (!framing) return;
  if (state.view) {
    applyView(state.view); // re-fit the preset to the new shape
  } else if (sceneReady) {
    pathTracer.updateCamera();
  }
}

// ---------------------------------------------------------------------------
// Progress + status
// ---------------------------------------------------------------------------

function onTracerProgress({ stage: phase, progress, samples }) {
  if (phase === 'building') {
    setOverlay('Preparing the scene…', 'Building acceleration structures', progress ?? 0);
    setStatus('Preparing…', progress ?? 0);
  } else if (phase === 'compiling') {
    setOverlay(
      'Compiling shaders…',
      'The first render on a device can take up to a minute. Later renders start much faster.',
      progress ?? 0
    );
    setStatus('Compiling shaders…', progress ?? 0);
  } else if (phase === 'rendering') {
    hideOverlay();
    state.complete = false;
    statusBox.classList.remove('done');
    if (samples) {
      const target = pathTracer.maxSamples;
      const avg = Math.min(samples.avg, target);
      setStatus(`Rendering · ${Math.floor(avg)} / ${target} samples`, avg / target);
      statusTime.textContent = formatSeconds(samples.renderTime);
    } else {
      setStatus('Rendering…', 0);
    }
  } else if (phase === 'denoising') {
    setStatus('Denoising…', 1);
  }
}

function onTracerComplete() {
  state.complete = true;
  statusBox.classList.add('done');
  setStatus('Render complete ✓', 1);
  statusTime.textContent = formatSeconds(pathTracer.getRenderTime());
}

function setStatus(text, fraction) {
  statusText.textContent = text;
  progressFill.style.width = `${Math.round(Math.max(0, Math.min(1, fraction)) * 100)}%`;
}

function formatSeconds(ms) {
  if (!Number.isFinite(ms)) return '';
  const s = ms / 1000;
  return s < 60 ? `${s.toFixed(1)} s` : `${Math.floor(s / 60)} m ${Math.round(s % 60)} s`;
}

function setOverlay(title, detail, fraction) {
  overlay.classList.remove('hidden', 'error');
  overlayTitle.textContent = title;
  overlayDetail.textContent = detail;
  overlayBarFill.style.width = `${Math.round(Math.max(0, Math.min(1, fraction)) * 100)}%`;
}

function hideOverlay() {
  overlay.classList.add('hidden');
}

function showError(title, detail) {
  overlay.classList.remove('hidden');
  overlay.classList.add('error');
  overlayTitle.textContent = title;
  overlayDetail.textContent = detail;
  setStatus('Unavailable', 0);
}

// ---------------------------------------------------------------------------
// Panel
// ---------------------------------------------------------------------------

function buildPanel() {
  // Fabric swatches
  if (state.color) {
    $('fabric-section').hidden = false;
    const wrap = $('swatches');
    for (const [key, { label, hex }] of Object.entries(COLORS)) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'swatch';
      btn.dataset.color = key;
      btn.setAttribute('aria-pressed', String(key === state.color));
      btn.innerHTML = '<span class="dot"></span>';
      btn.querySelector('.dot').style.backgroundColor = hex;
      btn.append(label);
      btn.addEventListener('click', () => {
        if (!pathTracer || key === state.color) return;
        state.color = key;
        syncPressed('swatches', 'data-color', key);
        queueEdit(async () => {
          setStatus('Applying fabric…', 0);
          await applyFabric(key);
          pathTracer.updateMaterials();
        });
      });
      wrap.appendChild(btn);
    }
  }

  // Footrest pose
  $('pose-buttons').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-pose]');
    if (!btn || !pathTracer || !poseController) return;
    const pose = btn.dataset.pose;
    if (pose === state.pose) return;
    state.pose = pose;
    syncPressed('pose-buttons', 'data-pose', pose);
    queueEdit(async () => {
      setStatus('Updating pose…', 0);
      poseController.apply(pose);
      // Parts were shown/hidden, so the scene is re-captured. Geometry
      // BVHs are cached on the meshes, so this is quick after the first time.
      await pathTracer.setScene(scene, camera);
    });
  });

  // Camera angle presets
  $('preset-buttons').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-view]');
    if (!btn || btn.disabled || !sceneReady) return;
    applyView(btn.dataset.view, { autoLens: true });
  });

  // Background set
  backgroundCaption.textContent = BACKGROUNDS[state.background].caption;
  syncPressed('background-buttons', 'data-background', state.background);
  $('background-buttons').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-background]');
    if (!btn || !sceneReady) return;
    const key = btn.dataset.background;
    queueEdit(() => changeBackground(key));
  });

  // Orbit sliders: the slider moves the camera live, the number box on Enter / blur
  for (const [key, { range, num }] of Object.entries(orbitInputs)) {
    range.addEventListener('input', () => onOrbitInput(key, parseFloat(range.value)));
    num.addEventListener('change', () => {
      const value = parseFloat(num.value);
      if (Number.isFinite(value)) onOrbitInput(key, value);
      else scheduleUiSync();
    });
    num.addEventListener('blur', scheduleUiSync);
  }

  // X / Y / Z coordinates
  for (const input of [...coordInputs.camera, ...coordInputs.target]) {
    input.addEventListener('change', onCoordinateInput);
    input.addEventListener('blur', scheduleUiSync);
  }

  copyCoordsBtn.addEventListener('click', () => copyText(describeCamera(), copyCoordsBtn));
  copyLinkBtn.addEventListener('click', () => copyText(currentViewLink(), copyLinkBtn));

  // Quality
  qualityCaption.textContent = QUALITY[state.quality].caption;
  $('quality-buttons').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-quality]');
    if (!btn) return;
    state.quality = btn.dataset.quality;
    syncPressed('quality-buttons', 'data-quality', state.quality);
    qualityCaption.textContent = QUALITY[state.quality].caption;
    if (pathTracer) {
      // Raising the target continues the current render; lowering it
      // finishes immediately at the new target.
      pathTracer.maxSamples = QUALITY[state.quality].samples;
      statusBox.classList.remove('done');
    }
  });

  // Image size (a custom camera keeps its exact position; a preset re-fits)
  sizeSelect.addEventListener('change', () => {
    state.size = sizeSelect.value;
    applyOutputSize();
  });

  // Brightness (tone-mapping exposure — no re-render needed)
  exposureInput.addEventListener('input', () => {
    state.exposure = parseFloat(exposureInput.value);
    exposureValue.textContent = state.exposure.toFixed(2);
    if (renderer) renderer.toneMappingExposure = state.exposure;
  });
  exposureValue.textContent = state.exposure.toFixed(2);

  // Denoise
  denoiseToggle.addEventListener('change', () => {
    state.denoise = denoiseToggle.checked;
    if (pathTracer) pathTracer.setDenoiser(state.denoise ? denoiser : null);
  });

  resetViewBtn.addEventListener('click', () => {
    if (!sceneReady) return;
    setFov(fovFromLens(DEFAULT_LENS));
    applyView(DEFAULT_VIEW, { autoLens: true });
  });

  downloadBtn.addEventListener('click', () => {
    downloadRequested = true;
  });
}

function syncPressed(containerId, attr, value) {
  for (const el of $(containerId).querySelectorAll(`[${attr}]`)) {
    el.setAttribute('aria-pressed', String(el.getAttribute(attr) === value));
  }
}

function saveCanvasAsPng() {
  const canvas = renderer.domElement;
  const slug = PRODUCT_NAME.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'sofa';
  const parts = [
    slug,
    state.color,
    poseController ? state.pose : null,
    state.background,
    state.view || 'custom',
    `${canvas.width}x${canvas.height}`,
  ];
  const filename = `${parts.filter(Boolean).join('-')}.png`;

  canvas.toBlob((blob) => {
    if (!blob) {
      setStatus('Couldn’t export the image — try again', state.complete ? 1 : 0);
      return;
    }
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }, 'image/png');
}
