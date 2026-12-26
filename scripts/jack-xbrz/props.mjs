import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { xbrzColorFormat, xbrzScale } from 'xbrz-js';

const root = new URL('../../client/public/', import.meta.url);
const manifest = JSON.parse(await readFile(new URL('../../client/src/entities/propFrames.json', import.meta.url)));
const ui = new Set(['pause', 'countdown', 'panel'].flatMap(sheet => manifest.anims[sheet]));
const sprites = Object.entries(manifest.frames).filter(([name]) => !ui.has(name));
sprites.sort(([, a], [, b]) => b.h - a.h);

// Keep a transparent gutter between frames and fit the sheet on 4096px GPUs.
const width = 4096;
const frames = {};
let x = 0;
let y = 0;
let rowHeight = 0;
for (const [name, info] of sprites) {
  const w = info.w * 4;
  const h = info.h * 4;
  if (x + w > width) {
    x = 0;
    y += rowHeight;
    rowHeight = 0;
  }
  frames['prop_' + name] = { frame: { x, y, w, h } };
  x += w + 4;
  rowHeight = Math.max(rowHeight, h + 4);
}
const height = y + rowHeight;
if (height > 4096) throw new Error('Prop atlas exceeds 4096px');
const output = new Uint32Array(width * height);
for (const [name, info] of sprites) {
  const { data, info: source } = await sharp(fileURLToPath(new URL(info.file, root)))
    .ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  if (source.width !== info.w || source.height !== info.h) throw new Error('Size mismatch: ' + name);
  const pixels = new Uint32Array(data.buffer, data.byteOffset, info.w * info.h);
  const frame = frames['prop_' + name].frame;
  const scaled = new Uint32Array(frame.w * frame.h);
  xbrzScale(4, pixels, scaled, info.w, info.h, xbrzColorFormat.argb);
  for (let row = 0; row < frame.h; row++) {
    output.set(scaled.subarray(row * frame.w, (row + 1) * frame.w), (frame.y + row) * width + frame.x);
  }
}
const path = new URL('sprites/props/xbrz.', root);
await sharp(Buffer.from(output.buffer), { raw: { width, height, channels: 4 } })
  .webp({ lossless: true, effort: 5 }).toFile(fileURLToPath(path) + 'webp');
await writeFile(fileURLToPath(path) + 'json', JSON.stringify({ frames }) + '\n');
console.log(sprites.length, 'frames', width, height);
