import { readFile } from 'node:fs/promises';
import { exportAtlas } from './atlas.mjs';

const atlasDir = new URL('../../client/public/sprites/jack/', import.meta.url);
const manifestFile = new URL('../../client/src/entities/jackFrames.json', import.meta.url);
const manifest = JSON.parse(await readFile(manifestFile, 'utf8'));
for (const variant of Object.keys(manifest.variants)) {
  await exportAtlas(atlasDir, variant);
}
