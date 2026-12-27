import Story from './Story';
import { musicSetting, setMusicSetting } from '../audio/music';
import { HAMMERS } from '../entities/hammers';

// docs/re/front/savegame.md: game_save 0x19252, game_load 0x190a3.
// Six independent browser slots. The current menu supplies the players.
const key = (slot) => `trashit.story.v1.${slot}`;
const fields = ['world', 'node', 'stage', 'hammer', 'lives', 'score', 'timmies'];
const validNumber = (n) => Number.isSafeInteger(n) && n >= 0;

export function saveStory(slot, story) {
  const data = Object.fromEntries(fields.map((field) => [field, story[field]]));
  localStorage.setItem(key(slot), JSON.stringify({
    ...data, music: musicSetting(), name: story.map.name, trashed: [...story.trashed],
    paid: story.paid, gotLives: story.gotLives,
  }));
}

export function loadStory(maps, data) {
  if (!data || !fields.every((field) => validNumber(data[field]))) return null;
  const map = maps.worlds[data.world];
  if (!map?.points[data.node] || !map.nodes[data.node] || !HAMMERS[data.hammer]) return null;
  const validNode = (id) => validNumber(id) && !!map.nodes[id];
  if (!Array.isArray(data.trashed) || !data.trashed.every(validNode)) return null;
  for (const counts of [data.paid, data.gotLives]) {
    if (!counts || Array.isArray(counts) || typeof counts !== 'object'
        || !Object.entries(counts).every(([id, n]) => validNode(Number(id)) && validNumber(n))) return null;
  }
  const story = new Story(maps, data);
  fields.forEach((field) => { story[field] = data[field]; });
  story.trashed = new Set(data.trashed);
  story.paid = data.paid;
  story.gotLives = data.gotLives;
  if ([0, 1, 2, 3].includes(data.music)) {
    try {
      setMusicSetting(data.music);
    } catch {
      // The story can still be played with the current music setting.
    }
  }
  return story;
}

export function readSlot(slot) {
  const raw = localStorage.getItem(key(slot));
  if (raw === null) return null;
  try {
    const data = JSON.parse(raw);
    if (typeof data?.name === 'string' && validNumber(data.timmies)) return data;
  } catch {
    // A broken slot should not prevent access to the others.
  }
  return { name: 'Повреждённое сохранение', invalid: true };
}
