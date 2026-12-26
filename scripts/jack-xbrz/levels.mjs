import { readdir, readFile, writeFile } from 'node:fs/promises';
import { exportAtlas } from './atlas.mjs';

const root = new URL('../../client/public/', import.meta.url);
const args = process.argv.slice(2);
const levels = args[0] === '--all'
  ? (await readdir(new URL('levels/', root))).sort()
    .map(file => /^level_([0-9A-Z]{2})\.json$/.exec(file)?.[1]).filter(Boolean)
  : args;

for (const level of levels) {
  if (!/^[0-9A-Z]{2}$/.test(level)) throw new Error('Expected a level name such as 0J');
  const file = new URL(`levels/level_${level}.json`, root);
  const data = JSON.parse(await readFile(file, 'utf8'));
  const prefix = `sprites/levels/${level}/`;
  await exportAtlas(new URL(prefix, root), 'shapes');
  data.shapeAtlas.xbrz = {
    image: `${prefix}xbrz/shapes.webp`,
    data: `${prefix}xbrz/shapes.json`,
  };
  await writeFile(file, JSON.stringify(data) + '\n');
}
