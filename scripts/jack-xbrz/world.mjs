import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { xbrzColorFormat, xbrzScale } from 'xbrz-js';
import { exportAtlas } from './atlas.mjs';

const root = new URL('../../client/public/', import.meta.url);
const hammers = JSON.parse(await readFile(new URL('../../shared/hammers.json', import.meta.url)));
const tiles = {};
const output = new URL('sprites/streets/xbrz/', root);
await mkdir(output, { recursive: true });

for (const { sprite } of hammers) {
  await exportAtlas(new URL('sprites/hammers/', root), sprite);
}

// Wrap the edges so the filter sees the next repeat of the street tile.
async function exportTile(path, name) {
  const { data, info } = await sharp(fileURLToPath(new URL(path, root)))
    .ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const { width, height } = info;
  const pixels = new Uint32Array(data.buffer, data.byteOffset, width * height);
  const stride = width + 4;
  const wrapped = new Uint32Array(stride * (height + 4));
  for (let y = 0; y < height + 4; y++) {
    for (let x = 0; x < stride; x++) {
      wrapped[y * stride + x] = pixels[((y + height - 2) % height) * width + (x + width - 2) % width];
    }
  }
  const scaled = new Uint32Array(wrapped.length * 16);
  xbrzScale(4, wrapped, scaled, stride, height + 4, xbrzColorFormat.argb);
  await sharp(Buffer.from(scaled.buffer), { raw: { width: stride * 4, height: (height + 4) * 4, channels: 4 } })
    .extract({ left: 8, top: 8, width: width * 4, height: height * 4 })
    .webp({ lossless: true, effort: 4 }).toFile(fileURLToPath(new URL(name, output)));
}

const generated = new Set();
for (const file of (await readdir(new URL('levels/', root))).sort()) {
  if (!file.endsWith('.json')) continue;
  const level = JSON.parse(await readFile(new URL('levels/' + file, root)));
  for (const path of [level.background, level.floor]) {
    if (!path) continue;
    const bytes = await readFile(new URL(path, root));
    const name = createHash('sha256').update(bytes).digest('hex').slice(0, 16) + '.webp';
    tiles[path] = 'sprites/streets/xbrz/' + name;
    if (generated.has(name)) continue;
    await exportTile(path, name);
    generated.add(name);
  }
}
await writeFile(new URL('../src/entities/streetTiles.json', root), JSON.stringify(tiles, null, 2) + '\n');
