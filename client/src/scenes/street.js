import Phaser from 'phaser';

// docs/re/formats/scn.md: backdrop_far_plane 0x1c895 and
// backdrop_near_plane 0x18f74. The original distance table is absent.
// Use a pinhole projection with the playable ground as the seam.
const fragment = `
precision highp float;
varying vec2 outTexCoord;
uniform sampler2D iChannel0;
uniform sampler2D iChannel1;
uniform vec3 camera;
uniform vec3 wall;
uniform vec3 paving;
uniform vec3 fill;

void main() {
  vec2 screen = vec2(outTexCoord.x - 0.5, 0.5 - outTexCoord.y);
  vec2 world = camera.xy + screen * camera.z;
  if (world.y < 0.0) {
    vec2 uv = vec2(world.x / wall.x, world.y / wall.y);
    if (wall.z == 0.0 && uv.y < -1.0) {
      gl_FragColor = vec4(fill, 1.0);
    } else {
      gl_FragColor = texture2D(iChannel0, fract(uv));
    }
  } else {
    float depth = 1.0 + world.y / max(1.0, -camera.y);
    vec2 ground = vec2(camera.x + screen.x * camera.z / depth, world.y / depth);
    gl_FragColor = texture2D(iChannel1, fract(ground / paving.z + paving.xy));
  }
}
`;

const vector = (x, y, z) => ({ type: '3f', value: { x, y, z } });

export function createStreet(scene, level, wallKey, floorKey) {
  const { backdrop = {}, ground } = level;
  const { distance, shift, scale, scrollX = 0, scrollY = 0, toTop, fill = 0 } = backdrop;
  const color = Phaser.Display.Color.IntegerToColor(fill);
  const textureSize = 256;
  const wallScale = distance ? distance / (320 * 2 ** shift) : 1;
  const floorSize = textureSize * 2 ** (scale ?? 0);
  const uniforms = {
    camera: vector(0, 0, 320),
    wall: vector(textureSize * (distance ? 1 + 320 / distance : 1 / 0.65),
      textureSize * wallScale, toTop ? 1 : 0),
    paving: vector(0, 0, floorSize),
    fill: vector(color.red / 255, color.green / 255, color.blue / 255),
  };
  const shader = new Phaser.Display.BaseShader('street', fragment, undefined, uniforms);
  const surface = scene.add.shader(shader, 0, 0, 320, 200, [wallKey, floorKey]).setDepth(-10);
  return (x, y, width) => {
    surface.setPosition(x, y).setScale(width / 320);
    surface.setUniform('camera.value', { x, y: y - ground.y, z: width });
    if (scrollX || scrollY) {
      const ticks = scene.time.now * 60 / 1000;
      surface.setUniform('paving.value', {
        x: ticks * scrollX / (16 * textureSize),
        y: ticks * scrollY / (16 * textureSize),
        z: floorSize,
      });
    }
  };
}
