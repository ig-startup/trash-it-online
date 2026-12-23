import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { xbrzColorFormat, xbrzScale } from 'xbrz-js';

const atlasDir = new URL('../../client/public/sprites/jack/', import.meta.url);
const outputDir = new URL('xbrz/', atlasDir);
const manifestFile = new URL('../../client/src/entities/jackFrames.json', import.meta.url);
const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
const scale = 4;
const channels = 4;

await mkdir(outputDir, { recursive: true });

for (const variant of Object.keys(manifest.variants)) {
  const atlas = JSON.parse(await readFile(new URL(`${variant}.json`, atlasDir), 'utf8'));
  const { data: source, info } = await sharp(fileURLToPath(new URL(`${variant}.png`, atlasDir)))
    .ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const width = info.width * scale;
  const height = info.height * scale;
  if (Math.max(width, height) > 4096) throw new Error(`The ${variant} atlas exceeds 4096 pixels per side`);
  const output = Buffer.alloc(width * height * channels);

  // Scale each frame in isolation so adjacent sprites cannot affect its edges.
  for (const { frame } of Object.values(atlas.frames)) {
    const { x, y, w, h } = frame;
    const sourceFrame = new Uint32Array(w * h);
    const sourceBytes = Buffer.from(sourceFrame.buffer);
    for (let row = 0; row < h; row += 1) {
      const start = ((y + row) * info.width + x) * channels;
      source.copy(sourceBytes, row * w * channels, start, start + w * channels);
    }

    const scaledFrame = new Uint32Array(w * h * scale ** 2);
    xbrzScale(scale, sourceFrame, scaledFrame, w, h, xbrzColorFormat.argb);
    const scaledBytes = Buffer.from(scaledFrame.buffer);

    Object.assign(frame, { x: x * scale, y: y * scale, w: w * scale, h: h * scale });
    const rowBytes = frame.w * channels;
    for (let row = 0; row < frame.h; row += 1) {
      const start = ((frame.y + row) * width + frame.x) * channels;
      scaledBytes.copy(output, start, row * rowBytes, (row + 1) * rowBytes);
    }
  }

  atlas.meta.image = `${variant}.webp`;
  atlas.meta.size = { w: width, h: height };
  await sharp(output, { raw: { width, height, channels } }).webp({ lossless: true, effort: 5 })
    .toFile(fileURLToPath(new URL(`${variant}.webp`, outputDir)));
  await writeFile(new URL(`${variant}.json`, outputDir), JSON.stringify(atlas) + '\n');
  console.log(`${variant}: ${Object.keys(atlas.frames).length} frames, ${width}×${height}`);
}
