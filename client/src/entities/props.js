/**
 * Props lifted from the original game's sprite files — the bell Jack has to
 * reach, the gits, the cannons and the rest (see scripts/export_props.py).
 * The hammers have sheets of their own (entities/hammers.js).
 *
 * Like Jack's own frames these carry the sheet's anchor point.
 */
import manifest from './propFrames.json';
import { useEnhancedArtwork } from './jackSprites';

const key = (name) => `prop_${name}`;
const atlasKey = 'props_xbrz';
const uiFrames = new Set(['pause', 'countdown', 'panel'].flatMap(sheet => manifest.anims[sheet]));

/** pose name → ordered texture keys */
export const PROP_ANIMS = Object.fromEntries(
  Object.entries(manifest.anims).map(([n, names]) => [n, names.map(key)]),
);

/** texture key → { w, h, ax, ay } */
export const PROP_FRAME_INFO = Object.fromEntries(
  Object.entries(manifest.frames).map(([n, info]) => [key(n), info]),
);

/**
 * For each of Jack's animation slots, the hammer frame (an index into his
 * hammer's sheet — every hammer numbers its 61 frames alike) to show at each of
 * his frames — the game's list at VA 0x9ff88, with its top two bits
 * (0x4000 hide, 0x8000 show) left on. Missing slots carry none.
 */
export const HAMMER_BY_SLOT = manifest.hammerBySlot || {};

/**
 * The same for the hoover, VAC.SPR (the game's list at VA 0xa47c4): slots
 * 70 and 71 bring it out of the hat and put it back, 28 and 29 hold it.
 */
export const HOOVER_BY_SLOT = manifest.hooverBySlot || {};

/** @param {Phaser.Scene} scene */
export function preloadProps(scene) {
  const enhanced = useEnhancedArtwork(scene);
  if (enhanced && !scene.textures.exists(atlasKey)) {
    scene.load.atlas(atlasKey, 'sprites/props/xbrz.webp', 'sprites/props/xbrz.json');
  }
  Object.entries(manifest.frames).forEach(([name, info]) => {
    if (enhanced && !uiFrames.has(name)) return;
    if (!scene.textures.exists(key(name))) scene.load.image(key(name), info.file);
  });
}

/** @param {Phaser.Scene} scene */
export function hasProps(scene) {
  return scene.textures.exists(atlasKey) || scene.textures.exists(PROP_ANIMS.bell[0]);
}

export function propKey(obj) {
  return obj.texture.key === atlasKey ? obj.frame.name : obj.texture.key;
}

// Physics and animation offsets always use the source sprite's pixel units.
export function propInfo(obj) {
  return PROP_FRAME_INFO[propKey(obj)];
}

export function setPropScale(obj, x, y = x) {
  const factor = obj.texture.key === atlasKey ? 0.25 : 1;
  return obj.setScale(x * factor, y * factor);
}

export function addProp(scene, x, y, textureKey) {
  if (scene.textures.exists(atlasKey) && scene.textures.get(atlasKey).has(textureKey)) {
    return scene.add.image(x, y, atlasKey, textureKey).setScale(0.25);
  }
  return scene.add.image(x, y, textureKey);
}

export function setPropFrame(obj, textureKey) {
  if (propKey(obj) === textureKey) return;
  if (obj.texture.key === atlasKey) obj.setFrame(textureKey);
  else obj.setTexture(textureKey);
}

/**
 * Places a prop frame so its own anchor lands on (x, y).
 * @param {Phaser.GameObjects.Image} obj
 * @param {string} textureKey
 */
export function applyPropFrame(obj, textureKey) {
  setPropFrame(obj, textureKey);
  const info = PROP_FRAME_INFO[textureKey];
  if (info) obj.setOrigin(info.ax / info.w, info.ay / info.h);
}
