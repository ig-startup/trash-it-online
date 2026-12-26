import { exportAtlas } from './atlas.mjs';

for (const level of process.argv.slice(2)) {
  if (!/^[0-9A-Z]{2}$/.test(level)) throw new Error('Expected a level name such as 0J');
  const dir = new URL(`../../client/public/sprites/levels/${level}/`, import.meta.url);
  await exportAtlas(dir, 'shapes');
}
