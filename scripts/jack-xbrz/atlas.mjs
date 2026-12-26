import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { xbrzColorFormat, xbrzScale } from 'xbrz-js';

const scale = 4;
const channels = 4;

export async function exportAtlas(atlasDir, variant) {
  const outputDir = new URL('xbrz/', atlasDir);
  await mkdir(outputDir, { recursive: true });
  const atlas = JSON.parse(await readFile(new URL(`${variant}.json`, atlasDir), 'utf8'));
  const { data: source, info } = await sharp(fileURLToPath(new URL(`${variant}.png`, atlasDir)))
    .ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  // Hammer sheets are long strips. Pack them into rows before upscaling.
  const repack = info.width * scale > 4096;
  const width = repack ? 4096 : info.width * scale;
  let height = info.height * scale;
  const positions = new Map();
  if (repack) {
    let left = 0;
    let top = 0;
    let rowHeight = 0;
    for (const { frame } of Object.values(atlas.frames)) {
      if (left + frame.w > width / scale) {
        left = 0;
        top += rowHeight;
        rowHeight = 0;
      }
      positions.set(frame, { x: left, y: top });
      left += frame.w + 1;
      rowHeight = Math.max(rowHeight, frame.h + 1);
    }
    height = (top + rowHeight) * scale;
  }
  if (Math.max(width, height) > 4096) throw new Error(`The ${variant} atlas exceeds 4096 pixels per side`);
  const output = Buffer.alloc(width * height * channels);

  // Scale each frame in isolation so adjacent sprites cannot affect its edges.
  for (const frameData of Object.values(atlas.frames)) {
    const { frame } = frameData;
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

    const target = positions.get(frame) || frame;
    Object.assign(frame, { x: target.x * scale, y: target.y * scale, w: w * scale, h: h * scale });
    if (frameData.ax !== undefined) {
      frameData.ax *= scale;
      frameData.ay *= scale;
    }
    if (frameData.sourceSize) {
      frameData.sourceSize = { w: frame.w, h: frame.h };
      frameData.spriteSourceSize = { x: 0, y: 0, w: frame.w, h: frame.h };
    }
    const rowBytes = frame.w * channels;
    for (let row = 0; row < frame.h; row += 1) {
      const start = ((frame.y + row) * width + frame.x) * channels;
      scaledBytes.copy(output, start, row * rowBytes, (row + 1) * rowBytes);
    }
  }

  atlas.meta = { ...atlas.meta, image: `${variant}.webp`, size: { w: width, h: height } };
  await sharp(output, { raw: { width, height, channels } }).webp({ lossless: true, effort: 5 })
    .toFile(fileURLToPath(new URL(`${variant}.webp`, outputDir)));
  await writeFile(new URL(`${variant}.json`, outputDir), JSON.stringify(atlas) + '\n');
  console.log(`${variant}: ${Object.keys(atlas.frames).length} frames, ${width}×${height}`);
}
