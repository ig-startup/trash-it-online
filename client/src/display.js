// Layout and input use 800×600 units. Cameras render those units into
// a denser canvas so distant sprites retain detail on high-DPI screens.
export const WIDTH = 800;
export const HEIGHT = 600;
const STORAGE_KEY = 'trashit.quality';
const STEP = 0.25;
const MIN_DENSITY = 1;
const MAX_DENSITY = 3;
export const QUALITY_LEVELS = Array.from(
  { length: (MAX_DENSITY - MIN_DENSITY) / STEP + 1 },
  (_, index) => MIN_DENSITY + index * STEP,
);

function screenDensity() {
  const scale = Math.min(window.innerWidth / WIDTH, window.innerHeight / HEIGHT);
  const pixels = scale * window.devicePixelRatio;
  return Math.min(MAX_DENSITY, Math.max(MIN_DENSITY, Math.ceil(pixels / STEP) * STEP));
}

function readQuality() {
  try {
    const saved = Number(localStorage.getItem(STORAGE_KEY));
    if (QUALITY_LEVELS.includes(saved)) return saved;
  } catch {
    // Storage may be disabled in private browsing.
  }
  return 'auto';
}

export let quality = readQuality();
export let DENSITY = quality === 'auto' ? screenDensity() : quality;

export function resizeCanvas(game, density) {
  if (density === DENSITY) return;
  DENSITY = density;
  game.scale.resize(WIDTH * density, HEIGHT * density);
}

export function setQuality(game, value) {
  quality = value === 'auto' ? value : Number(value);
  resizeCanvas(game, quality === 'auto' ? screenDensity() : quality);
  try {
    localStorage.setItem(STORAGE_KEY, quality);
  } catch {
    // The setting still applies for this session.
  }
}

// Each level gets a new ceiling. A failed trial must not cycle between
// two resolutions for the rest of the match.
export class AdaptiveResolution {
  constructor() {
    this.ceiling = screenDensity();
    this.trial = false;
    this.reset();
  }

  reset() {
    this.elapsed = 0;
    this.frames = 0;
    this.slow = 0;
    this.fast = 0;
  }

  sample(ms) {
    if (ms <= 0 || ms > 500 || document.hidden) {
      this.reset();
      return DENSITY;
    }
    if (DENSITY > this.ceiling) return this.ceiling;
    this.elapsed += ms;
    this.frames++;
    if (this.elapsed < 1000) return DENSITY;

    const fps = this.frames * 1000 / this.elapsed;
    this.slow = fps < 50 ? this.slow + this.elapsed : 0;
    this.fast = fps >= 58 ? this.fast + this.elapsed : 0;
    this.elapsed = 0;
    this.frames = 0;

    if (this.slow >= 2000 && DENSITY > MIN_DENSITY) {
      const lower = DENSITY - STEP;
      if (this.trial) this.ceiling = lower;
      this.trial = false;
      this.reset();
      return lower;
    }
    if (this.fast >= 5000) {
      this.trial = DENSITY < this.ceiling;
      this.reset();
      return this.trial ? DENSITY + STEP : DENSITY;
    }
    return DENSITY;
  }
}

export function layoutCamera(camera) {
  return camera.setZoom(DENSITY).centerOn(WIDTH / 2, HEIGHT / 2);
}
