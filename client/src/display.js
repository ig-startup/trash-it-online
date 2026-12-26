// Layout and input use 800×600 units. Cameras render those units into
// a denser canvas so distant sprites retain detail on high-DPI screens.
export const WIDTH = 800;
export const HEIGHT = 600;
// Match the largest 4:3 area that fits the window, capped at 2400×1800.
const screenScale = Math.min(window.innerWidth / WIDTH, window.innerHeight / HEIGHT);
export const DENSITY = Math.min(3, Math.max(1, Math.ceil(screenScale * window.devicePixelRatio)));

export function layoutCamera(camera) {
  return camera.setZoom(DENSITY).centerOn(WIDTH / 2, HEIGHT / 2);
}
