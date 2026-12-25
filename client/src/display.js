// Layout and input use 800×600 units. Cameras render those units into
// a denser canvas so distant sprites retain detail on high-DPI screens.
export const WIDTH = 800;
export const HEIGHT = 600;
export const DENSITY = 3;

export function layoutCamera(camera) {
  return camera.setZoom(DENSITY).centerOn(WIDTH / 2, HEIGHT / 2);
}
