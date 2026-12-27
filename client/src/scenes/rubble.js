import Phaser from 'phaser';
import { playWorldSfx, SFX, LAND_BY_MATERIAL } from '../audio/sfx';

/**
 * What a destroyed block becomes, and the hoover that clears it.
 *
 * The game does not remove a smashed block: `remove_object_data` (VA
 * 0x68724) keeps it as rubble, drawn see-through — its draw routine
 * switches to one that blends every pixel with what is behind it through a
 * 256x256 table (VA 0x34ed8, table 0xbd4e4) — the level's `.STP`, which
 * gives for two colours the one nearest their *sum*: light, added. In state 0x60f60 it is given a
 * random push, falls at 5000 a tick *through* everything to the bottom of
 * the level, bounces a quarter back, and lies there for 2000 ticks, on the
 * list the hoover reads; then it sinks into the floor a pixel a tick
 * (0x61205). The hoover (0x61472) catches what is in its box and draws it
 * in (0x61518): an eighth of the way across and a quarter down each tick,
 * squashing it a quarter a tick, height first, then width, until it is
 * gone. See docs/re/logic/destroyed-block.md and docs/re/jack/hoover.md.
 *
 * All in the game's units, px and px/tick, at its 60 Hz.
 */
const HZ = 60;
const FX = 65536;
const GRAVITY = 5000 / FX;          // px/tick², VA 0x60f86
const LIFT = 0x4e29 / FX;           // the push up every piece gets
const STILL = 0x9c40 / FX;          // a bounce slower than this stops it (0xffff63c0)
const REST_TICKS = 2000;            // +0x60 at destruction
const GONE = 4;                     // px a sucked piece shrinks to before it goes
const DEPTH = -0.5;                 // above the wall, behind blocks and Jack at depth 0
const PULL = 20000 / FX;            // the column's pull toward its point, a tick
const PULL_HARD = 0x9c400 / FX;     // …and the hard one, from the wrong side
const COLUMN_LIFT = 8000 / FX;      // rising: up this much a tick
const COLUMN_TOP = 600;             // …until this far above the bottom
const MAX_PIECES = 250;             // a guard; the game keeps every one

/** A random whole number below 2^31, the game's shift-register draw. */
const rand = () => Math.floor(Math.random() * 0x7fffffff);

export default class Rubble {
  /**
   * @param {Phaser.Scene} scene
   * @param {number} floorY the bottom of the level, where rubble ends up
   */
  constructor(scene, floorY) {
    this._scene = scene;
    this._floorY = floorY;
    this._pieces = [];
    this._acc = 0;
  }

  /**
   * A block has gone: its artwork, at its place, becomes rubble.
   * @param {Phaser.GameObjects.Image|Phaser.GameObjects.Rectangle} src
   * @param {number} mask the blow's debris mask (hammer record +0x34 / +0x38,
   *   or the blast's 0x3ffff)
   * @param {number} [mat] the block's material, which its bounce sounds of
   * @param {number|null} [column] set while the dragon brings the bottom row
   *   down (`rubble_mode` 1): the x the debris is flung about and pulled back
   *   to, then shot up as a column (docs/re/logic/destroyed-block.md)
   */
  add(src, mask, mat = 0, column = null, id = null) {
    if (this._pieces.length >= MAX_PIECES) {
      const oldest = this._pieces.shift();
      if (oldest.img.active) oldest.img.destroy();
    }
    const b = src.getBounds();
    const img = src.texture && src.frame && src.texture.key !== '__DEFAULT'
      ? this._scene.add.image(b.x, b.y, src.texture.key, src.frame.name)
      : this._scene.add.rectangle(b.x, b.y, b.width, b.height, 0x8a6a4a);
    img.setOrigin(0, 0).setDisplaySize(b.width, b.height)
      .setBlendMode(Phaser.BlendModes.ADD).setDepth(DEPTH);
    // A block gets the same impulse on each client, independent of the
    // order in which the other effects use the random number generator.
    let seed = 0;
    for (const char of String(id)) seed = (Math.imul(seed, 31) + char.charCodeAt(0)) >>> 0;
    const draw = () => {
      if (id === null) return rand();
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed;
    };
    const vx = (draw() & mask) / FX;
    if (column !== null) {
      // remove_object_data, rubble_mode 1: vx up to ±16 px/tick, no vy
      const side = (draw() & 0xfffff) / FX;
      this._pieces.push({
        id, img, x: b.x, y: b.y, w0: b.width, h0: b.height, w: b.width, h: b.height,
        vx: draw() & 1 ? side : -side, vy: 0, resting: false, rest: REST_TICKS,
        sucked: false, mat, column: { at: column, mode: 'fly' },
      });
      return;
    }
    this._pieces.push({
      id, img,
      x: b.x,
      y: b.y,
      w0: b.width,
      h0: b.height,
      w: b.width,
      h: b.height,
      vx: draw() & 1 ? vx : -vx,
      vy: -(((draw() & mask) / FX) + LIFT),
      resting: false,
      rest: REST_TICKS,
      sucked: false,
      mat,
    });
  }

  /**
   * Steps everything a tick at a time, and returns how much the hoover took
   * this frame — the game counts a piece as its area / 16 (VA 0x61327).
   * @param {number} delta ms
   * @param {{box: Phaser.Geom.Rectangle, nozzle: {x: number, y: number}, who: any}[]} hoovers
   *   every hoover that is on: its box, where it draws things to, whose it is
   * @returns {Map<any, number>} what each hoover's owner took
   */
  update(delta, hoovers = []) {
    const taken = new Map();
    this._acc = Math.min(this._acc + delta, 100);
    const tick = 1000 / HZ;
    while (this._acc >= tick) {
      this._acc -= tick;
      for (let i = this._pieces.length - 1; i >= 0; i -= 1) {
        const p = this._pieces[i];
        if (!p.img.active) { this._pieces.splice(i, 1); continue; }
        if (!p.sucked && p.resting) {
          const by = hoovers.find(({ box }) => box.x < p.x + p.w && p.x < box.right
            && box.y < p.y + p.h && p.y < box.bottom);
          if (by) {
            this._scene.claimRubble(p.id);
            p.sucked = true;
            p.into = by.who;
            playWorldSfx(SFX.HOOVER_SUCK, this._scene.cameras.main, p.x, p.y);   // hoover_suck_box
          }
        }
        if (p.sucked) {
          const h = hoovers.find((k) => k.who === p.into);
          if (h) p.nozzle = h.nozzle;
        }
        const done = p.sucked ? this._suck(p, p.nozzle) : this._fall(p);
        if (done) {
          if (p.sucked) {
            taken.set(p.into, (taken.get(p.into) || 0) + Math.floor((p.w0 * p.h0) / 16));
          }
          p.img.destroy();
          this._pieces.splice(i, 1);
        }
      }
    }
    this._pieces.forEach((p) => this._draw(p));
    return taken;
  }

  clear(id) {
    const piece = this._pieces.find((p) => p.id === id);
    if (piece) piece.img.destroy();
  }

  /** The flight, the bounce, the wait and the sinking. True once gone. */
  _fall(p) {
    if (p.column) {
      this._columnStep(p);
      return false;
    }
    if (!p.resting) {
      p.x += p.vx;
      p.vy += GRAVITY;
      p.y += p.vy;
      if (p.y + p.h >= this._floorY) {
        p.y = this._floorY - p.h;
        p.vy = -(p.vy / 4);
        if (-p.vy < STILL) {
          p.vy = 0;
          p.vx = 0;
          p.resting = true;
        } else {
          // a bounce that goes on sounds of what it was (VA 0x61036)
          playWorldSfx(LAND_BY_MATERIAL[p.mat] || LAND_BY_MATERIAL[0], this._scene.cameras.main, p.x, p.y);
        }
      }
      return false;
    }
    if (p.rest > 0) {
      p.rest -= 1;
      return false;
    }
    p.y += 1;
    p.h -= 1;
    return p.h <= 1;
  }

  /**
   * The dragon's column, one tick (rubble_fly_to_point 0x6109e,
   * rubble_column_rise 0x610f0, rubble_column_fall 0x6118d). Flung sideways
   * it is pulled back toward the point by 20000 a tick while it heads away;
   * once it is heading in it rises, 8000 a tick, held to the point (a hard
   * 0x9c400 a tick from the wrong side) until it is 600 px above the
   * bottom, then falls back swaying across the point, and below that line
   * is ordinary rubble again.
   */
  _columnStep(p) {
    const c = p.column;
    const at = c.at;
    const line = this._floorY - COLUMN_TOP;
    const left = Math.floor(p.x) < at;
    const right = Math.floor(p.x) > at;
    if (c.mode === 'fly') {
      p.x += p.vx;
      const lx = Math.floor(p.x);
      if (lx < at) {
        if (p.vx < 0) p.vx += PULL; else c.mode = 'rise';
      } else if (lx > at) {
        if (p.vx >= 1) p.vx -= PULL; else c.mode = 'rise';
      }
      return;
    }
    if (c.mode === 'rise') {
      if (line < Math.floor(p.y)) p.vy -= COLUMN_LIFT;
      else {
        c.mode = 'fall';
        p.vx = Math.floor((p.vx * FX) / 4) / FX;
      }
      if (left) p.vx += p.vx < 1 ? PULL_HARD : PULL;
      else if (right) p.vx -= p.vx < 0 ? PULL : PULL_HARD;
      p.y += p.vy;
      p.x += p.vx;
      return;
    }
    // falling back
    if (left) p.vx += PULL;
    else if (right) p.vx -= PULL;
    p.vy += GRAVITY;
    p.x += p.vx;
    p.y += p.vy;
    if (line < Math.floor(p.y)) p.column = null;
  }

  /** Drawn in by the hoover, and squashed. True once gone. */
  _suck(p, nozzle) {
    p.x -= (p.x - nozzle.x) / 8;
    p.y -= (p.y - nozzle.y) / 4;
    if (p.h > GONE) {
      const cut = p.h / 4;
      p.y += cut;
      p.h -= cut;
      return false;
    }
    if (p.w > GONE) {
      p.w -= p.w / 4;
      return false;
    }
    return true;
  }

  _draw(p) {
    p.img.setPosition(p.x, p.y);
    if (p.sucked) {
      p.img.setDisplaySize(Math.max(1, p.w), Math.max(1, p.h));
    } else if (p.h < p.h0 && p.img.setCrop) {
      // Crop in texture pixels, even when the atlas is larger than the block.
      p.img.setCrop(0, 0, p.img.width, p.h / p.img.scaleY);
    }
  }

  destroy() {
    this._pieces.forEach((p) => p.img.active && p.img.destroy());
    this._pieces = [];
  }
}
