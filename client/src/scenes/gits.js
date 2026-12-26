import Phaser from 'phaser';
import { PROP_ANIMS, applyPropFrame, addProp, propInfo, setPropScale } from '../entities/props';
import { COL, floorUnder } from './blockKinds';
import { playWorldSfx, SFX } from '../audio/sfx';

/**
 * The gits — timmies, king timmies and the spike gits. See "The gits" in
 * docs/re/objects/gits.md; the routines are named in
 * scripts/ghidra/symbols.d/git.txt.
 *
 * A placed timmy sits locked to the block under it (VA 0x2ff6b) until that
 * block dies, then springs free with a random kick (VA 0x3053f). A free git
 * walks the way it faces, its frame taken from its x; a wall turns it, an
 * edge drops it, and the block it walks onto may carry a marker (`.COL`
 * word 2) that turns it — 1 left, 2 right. At the level's bottom it hops
 * now and then. The hoover takes free timmies (category 0x200, VA 0x2fc5b)
 * and they count; a king timmy it cannot take. A spike git walks the same
 * at half speed, and the overhead blow finishes it (VA 0x32b15).
 *
 * What hurts Jack (docs/re/jack/hurt.md "What hurts Jack"): a walking spike git's touch
 * (his event outcome 11), and the needles it throws when it bristles —
 * every 1024, 512 or 64 ticks by its record, eight in a fan (VA 0x32cfb,
 * outcome 12). A bomb git hurts no one by touch: touched on the ground it
 * chases whoever did it (VA 0x33a1f), and once it has caught up and
 * stays put it lights (0x32550) and blows (0x327c8) — a blast that
 * pushes Jack and breaks blocks with the level's own force.
 *
 * Timmies can be hurt too (docs/re/objects/gits.md "A timmy knocked, and its end"). The
 * overhead blow knocks one on the ground flat (VA 0x31504); it lies there,
 * shakes itself (0x3172b) and walks on. Hit once more — or caught by a
 * blast a second time, or turned about too often — it dies: it floats up
 * out of the level, swaying, and cannot be taken (0x3193e, 0x32164).
 * A falling block over a timmy (git_tick 0x30069, probe_crusher 0x60a00)
 * turns a rise into a fall in the air, or adds half its speed; on the
 * ground it squashes it with the block (timmy_crushed 0x31bd8) — pressed
 * more than 20 px, or the block gone, it dies the same way.
 *
 * The bonus git (.OB class 33) walks with them: from the start, or out of
 * a shell (the bell's sprite) once its block dies. The overhead blow sends
 * it up (0x3333c); landed, it swells and bursts (0x33559) into its prize,
 * which `world.prize` hands on (bonuses.js).
 *
 * Tommy is a timmy whose `.OB` flags are 2 (spawn_timmy 0x3053f, TOMMY.SPR).
 * On marker 28 with a block ahead it brakes (git_brake_to_strike 0x31f52)
 * and swings at the block (git_strike_block 0x31d4b): the tenth count hits
 * the cell with the level's `tommyStrike` (git_strikes_cell 0x207d4). See
 * docs/re/objects/gits.md "Marker 28".
 *
 * Units are the game's: px and px/tick, stepped at 60 Hz.
 */
const HZ = 60;
const GRAVITY = 0x4800 / 65536;
const TERMINAL = 24;                    // vy clamped to ±0x180000 (VA 0x30069)
/** Animation profile 0 (VA 0x30462 → 0xa406a): top speed, acceleration. */
const WALK_MAX = 0x45730 / 65536;
const WALK_ACC = 0x1ee0 / 65536;
/** Profile 1, the turning slots 6 and 7: the skid's rate. */
const TURN_RATE = 0x6000 / 65536;
const AIR_DRAG = 2000 / 65536;          // git_fall: |vx| over 9999 loses 2000 a tick
const HOP_VY = -0x48000 / 65536;        // git_hop: vy -4.5
const HOP_CHANCE = 20 / 4096;           // a tick, at the level's bottom
const EDGE = 20;                        // past the level's edge it turns back
const KICK = 2;                         // up to random_value >> 14 each way (VA 0x3053f)
const HALF_W = 6;
/** Frame lists (VA 0xa40be). The walk is indexed by x, the rest by time. */
const WALK = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16];
const FALL = [6, 7, 8, 9];
const HOP = [3, 4, 5, 6, 7, 8, 9];
const TURN = [17, 18, 19, 20, 21, 22, 23, 22, 21, 24, 25];
const SHEET = { timmy: 'timmy', king: 'ktimmy', spike: 'spk', bomb: 'bom', bonus: 'bon' };
/** Marker 28: strike the block (action 15, flag bit 1 gits only). */
const STRIKE_MARKER = 28;
const STRIKE_LOOK = 5;                  // cells ahead git_wander_speed looks
const STRIKE_BRAKE = 20000 / 65536;     // slot 15: |vx| over 0xffff loses this a tick
const BRAKE = [17, 18, 19, 20, 21, 22, 23, 24, 25];
/** Slot 14, indexed by the count that steps every 4th tick. */
const STRIKE = [26, 27, 28, 29, 30, 31, 31, 31, 31, 32, 33, 33, 33, 33, 34];
const STRIKE_HIT = 10;                  // the count that hits the cell
const STRIKE_DONE = 16;                 // past it, it walks on
const STRUCK_TICKS = 8;
/** Slot 19: the spike bristling, the bomb's fuse — the list's index steps. */
const BRISTLE = [26, 27, 28, 29, 30, 31, 32, 33, 34];
/** How often a spike bristles: its age masked by 0x93af8[period] is 0. */
const BRISTLE_MASK = [0x7fffffff, 0x3ff, 0x1ff, 0x3f];
const BRISTLE_FIRE = 50;                // at tick 50 the needles go (VA 0x32efd)
const BRISTLE_DONE = 100;               // after 100 it settles back (0x32f39)
/** The needles (VA 0x12711, table 0x93898): from 12 px up, in a fan. */
const NEEDLES = [
  [1.8477, -1.2346], [2, -2], [1.8477, -2.7654], [0.7654, -3.8477],
  [-0.7654, -3.8477], [-1.8477, -2.7654], [-2, -2], [-1.8477, -1.2346],
];
const NEEDLE_GRAVITY = 0x2400 / 65536;  // spk_tick_127e1
const NEEDLE_FRAME = 35;                // 0x23, stepping to 42 on the way down
const NEEDLE_JITTER = 0.25;
/** The chase (git_33a1f): given up past 300 px across or 120 up or down. */
const CHASE_X = 300;
const CHASE_Y = 120;
const CHASE_MAX = 8;
const CHASE_SETTLE = 0x11fff / 65536;   // slower than this …
const CHASE_LIGHT = 21;                 // … for 21 ticks, and it lights
const BLOW_AT = 30;                     // ticks after the fuse (0x329e0)
/** How many knocks a timmy takes before the next one is its end (0xa3e38). */
const KNOCK_LIMIT = 1;
const KNOCKED = [18, 19];               // slot 8: flat, then stirring
const SHAKEN = [20, 21, 22, 23, 22, 21]; // slot 9
const ANGEL = [24, 25];                 // slot 10, every 4 ticks
const GROUND_DRAG = 8000 / 65536;       // |vx| over 9999 loses 8000 a tick
const RISE = 0x900 / 65536;             // the dead one's lift, a tick
/** Squashed more than this, it dies (timmy_crushed: +0x52 < -0x14). */
const CRUSH_LIMIT = 20;
/** Thrown up dying out of the squash: -(0x38000 + rand >> 13). */
const CRUSH_DIE_VY = -0x38000 / 65536;
const BONUS_STRUCK = 17;                // BON's frame while it flies (slot 0x19)
const BONUS_POP = -6;                   // out of its shell (0x1b2a9)
const BONUS_HOP = -4;                   // struck (0x3333c)
const BONUS_BURST = 50;                 // swelling past this it bursts (0x33559)
/** Blast push by distance (table 0x98c6c): 11 px/tick under 16, 6 at 50, 0 from 76. */
const blastPush = (d) => {
  const a = Math.abs(d);
  const v = a < 16 ? 11 : a < 50 ? 11 - ((a - 16) / 34) * 5 : a < 76 ? 6 - ((a - 50) / 26) * 6 : 0;
  return Math.sign(d) * v;
};

export default class Gits {
  /**
   * @param {Phaser.Scene} scene
   * @param {object} level  its `timmies` and `spikes`
   * @param {object} world
   * @param {(x: number, y: number) => any} world.blockAt
   * @param {(x: number, y: number) => (number|null)} world.blockIdAt
   * @param {(id: number) => boolean} world.blockAlive
   * @param {(x: number, y: number) => number} world.markerAt
   * @param {number} world.groundY
   * @param {number} world.width
   * @param {import('./looseObjects').default} world.loose
   * @param {() => void} world.shake
   * @param {() => any[]} world.jacks  the Jacks the gits can touch
   * @param {(x: number, y: number) => void} world.bombBlast
   * @param {(x: number, y: number, worth: number) => void} [world.got] GOT
   * @param {(left: number, right: number, top: number, feet: number) =>
   *   ({id: number, bottom: number, vy: number}|null)} [world.crusher] a
   *   falling block over that box (collapse.js `over`)
   * @param {(kind: number, count: number, x: number, y: number, left: boolean) => void} world.prize
   * @param {(x: number, y: number, vy: number) => boolean} [world.bin]  a timmy
   *   bin takes one coming down there (timmyBins.js)
   * @param {(x: number, y: number) => void} [world.strike]  a Tommy's blow on
   *   the cell there (git_strikes_cell 0x207d4)
   */
  constructor(scene, level, world) {
    this._scene = scene;
    this._w = world;
    this._acc = 0;
    this.all = [];
    this.collected = 0;
    /**
     * Each player's own count (player struct +0x68 timmies, +0x70 kings):
     * F.EXE takes player 1's into the story (print_level_counters 0x10a62).
     */
    this.collectedBy = new Map();
    (level.timmies || []).forEach((t) => {
      const kind = t.king ? 'king' : 'timmy';
      const g = this._make(kind, t.x, t.y, t.flags || 0);
      if (t.locked) {
        g.state = 'locked';
        g.block = world.blockIdAt(t.x, t.y);
        if (g.block === null) this._free(g, 0, 0);
      } else {
        this._free(g, 0, 0);
      }
    });
    this.needles = [];
    (level.spikes || []).forEach((s) => {
      const g = this._make('spike', s.x, s.y, 0);
      g.period = s.period || 0;
      g.age = 500 + Math.floor(Math.random() * 1024);
      if (s.locked) {
        g.state = 'locked';
        g.block = world.blockIdAt(s.x, s.y);
        if (g.block === null) this._free(g, 0, 0);
      } else {
        this._free(g, 0, 0);
      }
    });
    (level.bonuses || []).forEach((b) => {
      const g = this._make('bonus', b.x, b.y, 0);
      g.prize = b.prize;
      g.count = b.count;
      if (b.locked) {
        // a shell, the bell's sprite, until its block dies (0x1b568)
        g.state = 'locked';
        g.block = world.blockIdAt(b.x, b.y);
        g.shell = true;
        applyPropFrame(g.sprite, PROP_ANIMS.bell[0]);
        if (g.block === null) this._free(g, 0, BONUS_POP);
      } else {
        this._free(g, 0, 0);
      }
    });
    (level.bombs || []).forEach((b) => {
      const g = this._make('bomb', b.x, b.y, 0);
      if (b.locked) {
        g.state = 'locked';
        g.block = world.blockIdAt(b.x, b.y);
        if (g.block === null) this._free(g, 0, 0);
      } else {
        this._free(g, 0, 0);
      }
    });
  }

  _make(kind, x, y, flags) {
    const tommy = kind === 'timmy' && flags === 2 && !!PROP_ANIMS.tommy;
    const frames = tommy ? PROP_ANIMS.tommy : PROP_ANIMS[SHEET[kind]];
    const sprite = addProp(this._scene, x, y, frames[0]).setDepth(2);
    applyPropFrame(sprite, frames[0]);
    const g = {
      kind, sprite, frames, x, y, vx: 0, vy: 0, flags, state: 'locked', t: 0,
      left: Math.random() < 0.5, marker: -1, handle: null, block: null, frame: 0, tommy,
    };
    this.all.push(g);
    return g;
  }

  /** Sprung free (VA 0x3053f): a random kick, then it falls. */
  _free(g, vx, vy) {
    g.shell = false;
    g.state = 'fall';
    g.t = 0;
    g.vx = vx;
    g.vy = vy;
    g.marker = -1;
    if ((g.kind === 'timmy' || g.kind === 'king') && !g.handle) {
      // free timmies and kings can be carried (category bit 0)
      g.handle = this._w.loose.add(g.sprite, 'timmy', true);
    }
  }

  /** A timmy given back from somewhere — a UFO's haul. */
  spawnFree(x, y, vx, vy) {
    const g = this._make('timmy', x, y, 0);
    this._free(g, vx, vy);
    return g;
  }

  /** A timmy a bin has swallowed: gone (timbin_swallow kills it, VA 0x2f7ea). */
  binned(sprite) {
    const g = this.all.find((k) => k.sprite === sprite);
    if (g) this._drop(g);
    sprite.destroy();
  }

  /** The timmy sprites, for whoever wants to find one (a UFO). */
  timmies() {
    return this.all.filter((g) => g.kind === 'timmy' && g.state !== 'hoovered' && g.state !== 'dying')
      .map((g) => g.sprite);
  }

  /**
   * The overhead blow. A spike or bomb git it reaches is done for (VA
   * 0x32b15); a timmy or king on its feet is knocked (git_tick, VA 0x30069).
   * `only` limits it to those kinds (the ground pound reaches timmies alone).
   */
  hit(reach, only = null) {
    this.all.forEach((g) => {
      if (only && !only.includes(g.kind)) return;
      if (g.kind === 'timmy' || g.kind === 'king') {
        if (!['walk', 'turn', 'shaken', 'brake', 'strike'].includes(g.state)) return;
        if (g.handle && (g.handle.carried || g.handle.flying)) return;
        if (Phaser.Geom.Intersects.RectangleToRectangle(reach, g.sprite.getBounds())) this._knock(g);
        return;
      }
      if (g.kind === 'bonus') {
        if (!['walk', 'turn', 'fall'].includes(g.state)) return;
        if (!Phaser.Geom.Intersects.RectangleToRectangle(reach, g.sprite.getBounds())) return;
        // up it goes, sparkling (0x3333c)
        g.state = 'bstruck';
        g.t = 0;
        playWorldSfx(SFX.BONUS_STRUCK, this._scene.cameras.main, g.x, g.y);   // bonus_struck
        g.vy = BONUS_HOP;
        g.y -= 7;
        g.vx /= 2;
        g.air = true;
        return;
      }
      if (g.kind !== 'spike' && g.kind !== 'bomb') return;
      if (g.state === 'struck' || g.state === 'locked' || g.state === 'blow') return;
      if (!Phaser.Geom.Intersects.RectangleToRectangle(reach, g.sprite.getBounds())) return;
      g.state = 'struck';
      g.t = 0;
      g.vx = 0;
    });
  }

  /**
   * @param {number} delta ms
   * @param {{box: Phaser.Geom.Rectangle, nozzle: {x: number, y: number}, who: any}[]} hoovers
   *   every hoover that is on, and whose it is
   * @returns {number} timmies taken this frame
   */
  update(delta, hoovers = []) {
    let taken = 0;
    const nozzleOf = (g) => {
      const h = hoovers.find((k) => k.who === g.into);
      if (h) g.nozzle = h.nozzle;
      return g.nozzle;
    };
    this._acc = Math.min(this._acc + delta, 100);
    const tick = 1000 / HZ;
    while (this._acc >= tick) {
      this._acc -= tick;
      this._spikeVoiced = false;
      for (const g of [...this.all]) {
        if (!g.sprite.active) { this._drop(g); continue; }
        if (g.state === 'hoovered') {
          if (this._suck(g, nozzleOf(g))) {
            // "+1", "+2", "+20" where it went in (spawn_got_popup 0x11a92)
            if (this._w.got) this._w.got(g.sprite.x, g.sprite.y, g.worth);
            taken += g.worth;
            this.collectedBy.set(g.into, (this.collectedBy.get(g.into) || 0) + g.worth);
            this._drop(g);
            g.sprite.destroy();
          }
          continue;
        }
        if (this._crushCheck(g)) continue;
        if (g.state === 'locked') {
          if (g.block !== null && !this._w.blockAlive(g.block)) {
            if (g.shell) this._free(g, 0, BONUS_POP);
            else this._free(g, (Math.random() * 2 - 1) * KICK, (Math.random() * 2 - 1) * KICK);
          }
          continue;
        }
        // held, thrown, or beamed up: someone else moves it
        if (g.sprite.getData('beamed')) continue;
        if (g.handle && (g.handle.carried || g.handle.flying)) {
          g.wasLoose = true;
          continue;
        }
        if (g.state === 'crushed') {
          this._crushedStep(g);
          g.t += 1;
          continue;
        }
        if (g.wasLoose) {
          g.wasLoose = false;
          g.handle.anchored = true;
          g.x = g.sprite.x;
          g.y = g.sprite.y;
          g.vx = 0;
          g.vy = 0;
          g.state = 'walk';
        }
        const by = (g.kind === 'timmy' || g.hooverable)
          && g.state !== 'struck' && g.state !== 'dying'
          && hoovers.find((h) => h.box.contains(g.x, g.y - 6));
        if (by) {
          // what it scores (git_hoovered 0x322c5: 1; one knocked flat or
          // shaking it off, git_hoovered_8/_9 0x31b6e: 2, a king 20)
          const knocked = g.state === 'knocked' || g.state === 'shaken';
          g.worth = knocked ? (g.kind === 'king' ? 20 : 2) : 1;
          g.state = 'hoovered';
          g.into = by.who;
          g.nozzle = by.nozzle;
          g.t = 0;
          continue;
        }
        this._step(g);
        if ((g.kind === 'timmy' || g.kind === 'king') && g.state !== 'dying'
          && this._w.bin && this._w.bin(g.x, g.y, g.vy)) {
          this.binned(g.sprite);
          continue;
        }
        g.t += 1;
        if (g.kind === 'spike') this._spikeTick(g);
        if (g.sprite.active) this._touchJack(g);
      }
      this._needlesTick();
    }
    this.all.forEach((g) => {
      if (!g.sprite.active || g.state === 'hoovered' || g.sprite.getData('beamed')) return;
      if (g.handle && (g.handle.carried || g.handle.flying)) return;
      g.sprite.setPosition(g.x + (g.jitter || 0), g.y);
      g.sprite.setFlipX(g.left);
      if (g.shell) return;
      applyPropFrame(g.sprite, g.frames[Math.min(g.frame, g.frames.length - 1)]);
      // the squash (+0x50 wider, +0x52 lower), drawn as a stretch
      if (g.kind === 'timmy' || g.kind === 'king') {
        const { w, h } = propInfo(g.sprite);
        setPropScale(g.sprite, (w + (g.squashW || 0)) / w, Math.max(1, h + (g.squashH || 0)) / h);
      }
    });
    this.collected += taken;
    return taken;
  }

  /**
   * git_tick (0x30069): a TIMMY, KTIMMY or TOMMY sprite not already under
   * one looks for a falling block over it. In the air it turns a rise into
   * a fall or takes half the block's speed; standing — or locked to its
   * block — it is caught (timmy_crushed 0x31bd8). @returns {boolean} caught
   */
  _crushCheck(g) {
    if (!this._w.crusher || (g.kind !== 'timmy' && g.kind !== 'king')) return false;
    // what is squashed eases back, a pixel a tick (git_tick; the game
    // eases only what is below 0 — the clone the width too)
    const ease = (v) => (v < 0 ? Math.min(0, v + 1) : Math.max(0, v - 1));
    if (g.squashH) g.squashH = ease(g.squashH);
    if (g.squashW) g.squashW = ease(g.squashW);
    if (['hoovered', 'dying', 'crushed'].includes(g.state)) return false;
    const h = propInfo(g.sprite).h;
    const c = this._w.crusher(g.x - HALF_W, g.x + HALF_W, g.y - h, g.y);
    if (!c) return false;
    const air = g.state === 'fall' || g.state === 'hop'
      || ((g.state === 'knocked' || g.state === 'shaken') && g.air);
    if (air) {
      g.vy = g.vy < 0 ? -g.vy : g.vy + c.vy / 2;
      return false;
    }
    if (g.state === 'locked') g.block = null;
    g.state = 'crushed';
    g.t = 0;
    g.vx = 0;
    g.vy = 0;
    g.crush = { id: c.id, contact: c.bottom };
    // nothing may carry, strike or hoover it now (+0xc &= 0xfdfa)
    g.hooverable = false;
    if (g.handle) g.handle.noPick = true;
    return true;
  }

  /**
   * timmy_crushed (0x31bd8): pressed as far as the block has come down
   * since it touched — its height down by that, its width up by half; the
   * block gone or another one, the floor gone, or pressed more than 20 px,
   * and it dies, thrown up at -3.5 px/tick.
   */
  _crushedStep(g) {
    const h = propInfo(g.sprite).h;
    const c = this._w.crusher(g.x - HALF_W, g.x + HALF_W, g.y - h - CRUSH_LIMIT, g.y);
    let dead = !c || c.id !== g.crush.id;
    if (!dead) {
      const pressed = g.crush.contact - c.bottom;
      g.squashH = pressed;
      g.squashW = -(pressed >> 1);
      if (pressed < -CRUSH_LIMIT) dead = true;
    }
    if (this._floor(g.x, g.y - 1, g.y + 1) === null) dead = true;
    if (!dead) return;
    this._enter(g, 'dying');
    g.vx = 0;
    g.vy = CRUSH_DIE_VY - Math.random() * (8 / 65536);
  }

  /**
   * spike_tick (VA 0x332ef): when its age masked by its period comes to 0,
   * a walking spike stops and bristles.
   */
  _spikeTick(g) {
    g.age += 1;
    if (g.state === 'bristle' || g.state === 'unbristle' || g.state === 'struck') return;
    // git_tick (VA 0x302a2): a walking spike in view mutters every 16
    // ticks — one spike a tick (0x3f208a)
    if ((g.age & 15) === 0 && !this._spikeVoiced && this._seen(g)) {
      this._spikeVoiced = true;
      playWorldSfx(SFX.SPIKE_MUTTER, this._scene.cameras.main, g.x, g.y);
    }
    if ((g.age & BRISTLE_MASK[g.period]) !== 0) return;
    g.state = 'bristle';
    g.t = 0;
    g.index = 0;
    if (this._seen(g)) playWorldSfx(SFX.SPIKE_BRISTLE, this._scene.cameras.main, g.x, g.y);   // spike_tick, in view
  }

  /** On screen — link_flags 0x80 (+0x41), which these sounds test. */
  _seen(g) {
    return this._scene.cameras.main.worldView.contains(g.x, g.y);
  }

  /**
   * Knocked by the hammer: up at -1.5, its speed quartered and jittered
   * (up to 4 px/tick either way); flat on the first knock, dead on the next.
   */
  _knock(g) {
    playWorldSfx(SFX.GIT_KNOCKED, this._scene.cameras.main, g.x, g.y);   // git_tick, the hit flag (VA 0x301b4)
    const n = g.knocks || 0;
    g.knocks = n + 1;
    g.vy = -1.5;
    g.vx = g.vx / 4 + (Math.random() * 2 - 1) * 4;
    this._enter(g, n < KNOCK_LIMIT ? 'knocked' : 'dying');
  }

  /**
   * A blast's shock (VA 0x32413), every free timmy within 70 px of it:
   * pushed by distance — up, if it stood — then shaken on the first, dead
   * on the next.
   */
  blasted(x, y, box) {
    this.all.forEach((g) => {
      if (g.kind !== 'timmy' && g.kind !== 'king') return;
      if (['locked', 'hoovered', 'dying'].includes(g.state)) return;
      if (g.handle && (g.handle.carried || g.handle.flying)) return;
      if (!Phaser.Geom.Intersects.RectangleToRectangle(box, g.sprite.getBounds())) return;
      g.left = !(g.x < x);
      const py = blastPush(g.y - y);
      const standing = g.state === 'walk' || g.state === 'turn' || g.state === 'shaken';
      g.vy = standing ? g.vy - Math.abs(py) - Math.random() * 2 : g.vy + py;
      g.vy = Math.max(-12, g.vy);
      g.y -= 0.5;
      g.vx += blastPush(g.x - x) / 2;
      const n = g.knocks || 0;
      g.knocks = n + 1;
      this._enter(g, n < KNOCK_LIMIT ? 'shaken' : 'dying');
    });
  }

  /** Into one of the knocked states, with what each allows. */
  _enter(g, state) {
    g.state = state;
    g.t = 0;
    g.air = true;
    if (g.handle) g.handle.noPick = state === 'knocked' || state === 'dying';
    // a knocked king gains the hooverable bit (0x31504 sets +0xd bit 1)
    if (g.kind === 'king' && state !== 'dying') g.hooverable = true;
    if (state === 'dying') {
      g.anchor = g.x;
      g.drift = (Math.random() < 0.5 ? -1 : 1) * Math.random() * 2;
      g.vx = (Math.random() < 0.5 ? -1 : 1) * Math.random() * 4;
    }
  }

  /**
   * Knocked flat (0x31504) or shaking it off (0x3172b): it falls and slides
   * to a stop; flat, from tick 160 it stirs and at 164 shakes; shaking, a
   * frame every 4 ticks, after 100 on its feet it walks the way it faces.
   */
  _knockedStep(g) {
    g.vx = Math.abs(g.vx) > 9999 / 65536 ? g.vx - Math.sign(g.vx) * GROUND_DRAG : 0;
    if (this._moveX(g)) g.vx = 0;
    if (g.air) {
      g.vy = Math.min(TERMINAL, g.vy + GRAVITY);
      const floor = g.vy > 0 ? this._floor(g.x, g.y, g.y + g.vy) : null;
      if (floor !== null) {
        g.y = floor;
        g.vy = 0;
        g.air = false;
      } else {
        g.y += g.vy;
        if (g.y > this._w.groundY + 200) { g.sprite.destroy(); return; }
      }
    } else if (this._floor(g.x, g.y - 1, g.y + 1) === null) {
      g.air = true;
    }
    if (g.state === 'knocked') {
      g.frame = KNOCKED[!g.air && g.t > 160 ? 1 : 0];
      if (!g.air && g.t > 164) this._enter(g, 'shaken');
      return;
    }
    g.frame = SHAKEN[(g.t >> 2) % SHAKEN.length];
    if (g.t > 100 && !g.air) {
      g.state = 'walk';
      g.t = 0;
      g.marker = -1;
    }
  }

  /**
   * The end (0x3193e, 0x32164): out of reach of everything, it stops
   * rising for 10 ticks, then lifts at 0x900 a tick while it sways after a
   * point that drifts away; gone once it has left the level above.
   */
  _dyingStep(g) {
    if (g.t < 10) {
      g.vy = Math.min(0, g.vy + GRAVITY);
      g.anchor = g.x;
    } else {
      g.anchor += g.drift;
      g.vy -= RISE;
      g.vx += (g.anchor - g.x) / 64;
    }
    g.x += g.vx;
    g.y += g.vy;
    g.frame = ANGEL[(g.t >> 2) & 1];
    if (g.y < -64) g.sprite.destroy();
  }

  /**
   * A struck bonus (0x3333c → 0x33559): it flies and bounces at half its
   * speed until it lands under 1.5 px/tick; then it swells, 1 << (t / 2),
   * and past 50 bursts into its prize.
   */
  _bonusStep(g) {
    if (g.state === 'swell') {
      const d = 1 << (g.t >> 1);
      setPropScale(g.sprite, 1 + d / 32);
      if (d > BONUS_BURST) {
        this._w.shake();
        playWorldSfx(SFX.BONUS_BURST, this._scene.cameras.main, g.x, g.y);    // bonus_swell
        this._w.prize(g.prize, g.count, g.x, g.y, g.left);
        g.sprite.destroy();
      }
      return;
    }
    g.frame = BONUS_STRUCK;
    g.vx = Math.abs(g.vx) > 9999 / 65536 ? g.vx - Math.sign(g.vx) * GROUND_DRAG : 0;
    if (this._moveX(g)) g.vx = 0;
    g.vy = Math.min(TERMINAL, g.vy + GRAVITY);
    const floor = g.vy > 0 ? this._floor(g.x, g.y, g.y + g.vy) : null;
    if (floor === null) {
      g.y += g.vy;
      if (g.y > this._w.groundY + 200) g.sprite.destroy();
      return;
    }
    g.y = floor;
    if (g.vy < 1.5) {
      g.vy = 0;
      g.state = 'swell';
      g.t = 0;
    } else {
      g.vy = -g.vy / 2;
    }
  }

  /**
   * Dizziness (git_tick): every about-turn adds 10, every tick takes 1.
   * Over 30 a turn makes it hop 5 px; at 500 a timmy dies of it, a spike
   * is done for and a bomb lights.
   */
  _turned(g) {
    g.dizzy = (g.dizzy || 0) + 10;
    if (g.dizzy <= 30) return;
    if (g.dizzy < 500) { g.y -= 5; return; }
    if (g.kind === 'spike') { g.state = 'struck'; g.t = 0; g.vx = 0; return; }
    if (g.kind === 'bomb') { g.state = 'fuse'; g.t = 0; g.index = 0; return; }
    if (g.kind === 'bonus') return;
    this._enter(g, 'dying');
  }

  /** What Jack's box overlapping a git does — by its kind (his event list). */
  _touchJack(g) {
    (this._w.jacks ? this._w.jacks() : []).forEach((jack) => {
      if (g.sprite.active) this._touchOne(g, jack);
    });
  }

  _touchOne(g, jack) {
    if (!jack || !jack.active || !jack.body || !jack.body.enable) return;
    if (g.state === 'struck' || g.state === 'locked') return;
    if (!Phaser.Geom.Intersects.RectangleToRectangle(jack.getBounds(), g.sprite.getBounds())) return;
    if (g.kind === 'spike') {
      // outcome 11: hurt — and, unless bristling, the spike turns about
      const left = jack.hurt({ x: g.x, y: g.y, vx: g.vx, vy: g.vy });
      if (left && g.state === 'walk') {
        g.vx = 0;
        g.left = !g.left;
        g.marker = -1;
      }
    } else if (g.kind === 'bomb' && g.state === 'walk') {
      // outcome 10: on the ground it goes after whoever touched it
      g.state = 'chase';
      g.t = 0;
      g.still = 0;
      g.target = jack;
    }
  }

  /** The needles: falling, turning as they go, gone below the level. */
  _needlesTick() {
    const jacks = (this._w.jacks ? this._w.jacks() : [])
      .filter((j) => j && j.active && j.body && j.body.enable);
    for (let i = this.needles.length - 1; i >= 0; i -= 1) {
      const n = this.needles[i];
      n.vy += NEEDLE_GRAVITY;
      n.x += n.vx;
      n.y += n.vy;
      n.vx = Math.abs(n.vx) > 9999 / 65536 ? n.vx - Math.sign(n.vx) * AIR_DRAG : 0;
      n.t += 1;
      if (n.vy > -1 && (n.t & 3) === 0 && n.frame < 42) n.frame += 1;
      n.sprite.setPosition(n.x, n.y);
      applyPropFrame(n.sprite, this._spkFrames[n.frame]);
      jacks.forEach((jack) => {
        if (Phaser.Geom.Intersects.RectangleToRectangle(jack.getBounds(), n.sprite.getBounds())) {
          jack.hurt({ x: n.x, y: n.y, vx: n.vx, vy: n.vy });   // outcome 12
        }
      });
      if (n.y > this._w.groundY) {
        n.sprite.destroy();
        this.needles.splice(i, 1);
      }
    }
  }

  /** Eight needles in a fan from 12 px over the spike (VA 0x12711). */
  _fireNeedles(g) {
    this._spkFrames = PROP_ANIMS.spk;
    NEEDLES.forEach(([vx, vy]) => {
      const sprite = addProp(this._scene, g.x, g.y - 12, this._spkFrames[NEEDLE_FRAME]).setDepth(3);
      applyPropFrame(sprite, this._spkFrames[NEEDLE_FRAME]);
      const jitter = () => (Math.random() * 2 - 1) * NEEDLE_JITTER;
      sprite.setFlipX(vx < 0);
      this.needles.push({
        sprite, x: g.x, y: g.y - 12, vx: vx + jitter(), vy: vy + jitter(), frame: NEEDLE_FRAME, t: 0,
      });
    });
  }

  _drop(g) {
    const i = this.all.indexOf(g);
    if (i >= 0) this.all.splice(i, 1);
  }

  /** One tick of a free git. */
  _step(g) {
    const max = g.kind === 'spike' ? WALK_MAX / 2 : WALK_MAX;
    const acc = g.kind === 'spike' ? WALK_ACC / 2 : WALK_ACC;
    if (g.state === 'struck') {
      // it stops and swells, then is gone with a shake
      setPropScale(g.sprite, 1 + g.t / STRUCK_TICKS / 2);
      if (g.t >= STRUCK_TICKS) {
        this._w.shake();
        playWorldSfx(SFX.GIT_STRUCK, this._scene.cameras.main, g.x, g.y);   // git_struck_puff: the BLAM
        g.sprite.destroy();
      }
      return;
    }
    if (g.dizzy) g.dizzy -= 1;
    if (g.state === 'knocked' || g.state === 'shaken') {
      this._knockedStep(g);
      return;
    }
    if (g.state === 'dying') {
      this._dyingStep(g);
      return;
    }
    if (g.state === 'bstruck' || g.state === 'swell') {
      this._bonusStep(g);
      return;
    }
    if (g.state === 'bristle' || g.state === 'unbristle') {
      this._bristleStep(g);
      return;
    }
    if (g.state === 'chase') {
      this._chaseStep(g);
      return;
    }
    if (g.state === 'fuse' || g.state === 'blow') {
      this._fuseStep(g);
      return;
    }
    if (g.state === 'brake' || g.state === 'strike') {
      this._strikeStep(g);
      return;
    }
    if (g.state === 'fall' || g.state === 'hop') {
      if (Math.abs(g.vx) > 9999 / 65536) g.vx -= Math.sign(g.vx) * AIR_DRAG;
      this._moveX(g);
      g.vy = Math.min(TERMINAL, g.vy + GRAVITY);
      if (g.vy > 0) {
        const floor = this._floor(g.x, g.y, g.y + g.vy);
        if (floor !== null) {
          g.y = floor;
          g.vy = 0;
          g.state = 'walk';
          g.t = 0;
          return;
        }
      }
      g.y += g.vy;
      const list = g.state === 'hop' ? HOP : FALL;
      g.frame = list[Math.min(list.length - 1, g.t >> 3)];
      if (g.y > this._w.groundY + 200) g.sprite.destroy();
      return;
    }
    if (g.state === 'turn') {
      // the skid (git_turn_to_*, VA 0x31299): until the speed changes sign
      g.vx += g.left ? TURN_RATE : -TURN_RATE;
      if (g.left ? g.vx >= 0 : g.vx <= 0) {
        g.left = !g.left;
        g.state = 'walk';
        this._turned(g);
      }
      this._moveX(g);
      g.frame = TURN[Math.min(TURN.length - 1, g.t >> 2)];
      if (this._floor(g.x, g.y - 1, g.y + 1) === null) { g.state = 'fall'; g.t = 0; }
      return;
    }
    // walking (VA 0x30a35 / 0x30be6)
    const dir = g.left ? -1 : 1;
    if (g.vx * dir < max) g.vx += acc * dir;
    else g.vx -= (g.vx - max * dir) / 32;
    if (this._moveX(g)) {
      g.vx = 0;
      g.left = !g.left;           // a wall turns it at once (VA 0x3000d)
      g.marker = -1;
      this._turned(g);
    }
    g.frame = WALK[(Math.floor(g.x) >> 2) & 15];
    if (this._floor(g.x, g.y - 1, g.y + 1) === null) {
      g.state = 'fall';
      g.t = 0;
      return;
    }
    if (g.x > this._w.width + EDGE && !g.left) this._turn(g);
    else if (g.x < -EDGE && g.left) this._turn(g);
    // the marker on the block underfoot (VA 0x306de)
    const m = this._w.markerAt(g.x, g.y);
    if (m !== g.marker) {
      g.marker = m;
      const goLeft = m === 1 || (m === 29 && g.flags & 2);
      const goRight = m === 2 || (m === 30 && g.flags & 2);
      if (goLeft && !g.left) this._turn(g);
      if (goRight && g.left) this._turn(g);
      if (m === STRIKE_MARKER && g.flags & 2 && this._w.strike && this._blockAhead(g)) {
        g.state = 'brake';
        g.t = 0;
        return;
      }
    }
    // a hop now and then at the bottom
    if ((g.kind === 'timmy' || g.kind === 'king')
      && Math.abs(g.y - this._w.groundY) < 1 && Math.random() < HOP_CHANCE) {
      g.state = 'hop';
      g.t = 0;
      g.vy = HOP_VY;
    }
  }

  /**
   * Bristling (spike_bristle, VA 0x32cfb): it slows to a stop and its
   * spines come out a frame every 4 ticks; it shivers from tick 30, at 50
   * the needles fly, and after 100 the spines go back in (0x32f39) and it
   * walks on the way it faces.
   */
  _bristleStep(g) {
    g.vx = Math.abs(g.vx) > 9999 / 65536 ? g.vx - Math.sign(g.vx) * (8000 / 65536) : 0;
    if (this._moveX(g)) g.vx = 0;
    if (g.state === 'bristle') {
      if ((g.t & 3) === 0 && g.index < 7) g.index += 1;
      if (g.t > 30 && g.t < BRISTLE_FIRE) g.jitter = (g.t & 1) ? 1 : 0;
      else g.jitter = 0;
      if (g.t === BRISTLE_FIRE) {
        g.index = 8;
        this._fireNeedles(g);
      }
      if (g.t > BRISTLE_DONE) {
        g.state = 'unbristle';
        g.t = 0;
      }
    } else if ((g.t & 3) === 0) {
      g.index -= 1;
      if (g.index <= 0) {
        g.state = 'walk';
        g.t = 0;
        g.marker = -1;
      }
    }
    g.frame = BRISTLE[Math.max(0, Math.min(8, g.index))];
  }

  /**
   * After its Jack (git_33a1f): his distance across, a 32nd of it a tick
   * (a 64th late in each 256), less an eighth of its speed, to 8 px/tick
   * at most. Too far and it walks again; a wall throws it back at a
   * quarter; standing all but still 21 ticks, it lights.
   */
  _chaseStep(g) {
    const jack = g.target;
    if (!jack || !jack.active) { g.state = 'walk'; return; }
    const dx = jack.x - g.x;
    if (Math.abs(dx) > CHASE_X || Math.abs(jack.y - g.y) > CHASE_Y) {
      g.state = 'walk';
      g.t = 0;
      return;
    }
    g.age = (g.age || 0) + 1;
    g.vx += (g.age & 0xff) < 0xd3 ? dx / 32 : dx / 64;
    g.left = g.vx < 0;
    g.vx -= g.vx / 8;
    g.vx = Phaser.Math.Clamp(g.vx, -CHASE_MAX, CHASE_MAX);
    const i = (Math.floor(g.x) >> 2) & 15;
    g.frame = WALK[g.left ? 15 - i : i];
    if (this._floor(g.x, g.y - 1, g.y + 1) === null) {
      g.state = 'fall';
      g.t = 0;
      return;
    }
    if (this._moveX(g)) g.vx = -g.vx / 4;
    if (Math.abs(g.vx) > CHASE_SETTLE) {
      g.still = 0;
    } else if ((g.still += 1) >= CHASE_LIGHT) {
      g.state = 'fuse';
      g.t = 0;
      g.index = 0;
    }
  }

  /**
   * The bomb's fuse (0x32550): it slows, the fuse runs a frame every 4
   * ticks, and then (0x327c8) it flickers, and at tick 30 goes off.
   */
  _fuseStep(g) {
    g.vx = Math.abs(g.vx) > 9999 / 65536 ? g.vx - Math.sign(g.vx) * (8000 / 65536) : 0;
    if (this._moveX(g)) g.vx = 0;
    if (g.state === 'fuse') {
      if ((g.t & 3) === 0 && ++g.index > 7) {
        g.index = 7;
        g.state = 'blow';
        g.t = 0;
      }
      g.frame = BRISTLE[g.index];
      return;
    }
    g.frame = 33;
    g.jitter = g.t & 1;
    if (g.t === BLOW_AT) {
      g.sprite.destroy();
      playWorldSfx(SFX.GIT_STRUCK, this._scene.cameras.main, g.x, g.y);     // bomb_blow, the two BLAMs
      this._w.bombBlast(g.x, g.y);
    }
  }

  /**
   * git_wander_speed (0x3392b): a block cell within five ahead of it, 12 px
   * up for a Tommy, 22 for the rest.
   */
  _blockAhead(g) {
    const dir = g.left ? -1 : 1;
    const y = g.y - (g.tommy ? 12 : 22);
    for (let i = 0; i < STRIKE_LOOK; i += 1) {
      if (this._w.blockAt(g.x + dir * 8 * i, y)) return true;
    }
    return false;
  }

  /**
   * Braking (git_brake_to_strike 0x31f52): 20000 a tick until it stands;
   * then a cell ahead — x ± 6, y − 12 for TIMMY, x ± 12, y − 22 for the
   * rest — and it swings, else it walks on. The swing (git_strike_block
   * 0x31d4b): a count every 4th tick, at 10 the cell ahead — x ± 6, y − 12
   * for a Tommy, x ± 12, y − 22 for the rest (the two disagree, as in the
   * game) — is struck with the level's force; past 16 it walks on.
   * The clone's own: when that cell is empty it strikes the one the brake
   * saw, or on 0I a Tommy stopped 10 px short of its pillar swings at air.
   */
  _strikeStep(g) {
    const dir = g.left ? -1 : 1;
    const small = g.state === 'brake' ? !g.tommy : g.tommy;
    const cx = g.x + dir * (small ? 6 : 12);
    const cy = g.y - (small ? 12 : 22);
    if (this._floor(g.x, g.y - 1, g.y + 1) === null) {
      g.state = 'fall';
      g.t = 0;
      return;
    }
    if (g.state === 'brake') {
      g.vx = Math.abs(g.vx) > 0xffff / 65536 ? g.vx - Math.sign(g.vx) * STRIKE_BRAKE : 0;
      if (this._moveX(g)) g.vx = 0;
      g.frame = BRAKE[Math.min(BRAKE.length - 1, g.t >> 2)];
      if (g.vx !== 0) return;
      g.t = 0;
      g.count = 0;
      g.aim = { x: cx, y: cy };
      g.state = this._w.blockAt(cx, cy) ? 'strike' : 'walk';
      return;
    }
    g.vx = 0;
    if ((g.t & 3) === 0) {
      g.count += 1;
      if (g.count === STRIKE_HIT) {
        const at = this._w.blockAt(cx, cy) || !g.aim ? { x: cx, y: cy } : g.aim;
        this._w.strike(at.x, at.y);
      }
      // the marker underfoot is kept: the same block does not start it again
      if (g.count > STRIKE_DONE) {
        g.state = 'walk';
        g.t = 0;
      }
    }
    g.frame = STRIKE[Math.min(STRIKE.length - 1, g.count)];
  }

  _turn(g) {
    g.state = 'turn';
    g.t = 0;
  }

  /** Moves along x; true when a solid block stopped it. */
  _moveX(g) {
    if (!g.vx) return false;
    const nx = g.x + g.vx;
    const ahead = nx + Math.sign(g.vx) * HALF_W;
    const b = this._w.blockAt(ahead, g.y - 8);
    if (b && b.col === COL.SOLID) return true;
    g.x = nx;
    return false;
  }

  /** The top of what is under x between from and to, the ground included. */
  _floor(x, from, to) {
    const top = floorUnder(this._w.blockAt, x, from, to);
    if (top !== null) return top;
    return to >= this._w.groundY && from <= this._w.groundY ? this._w.groundY : null;
  }

  /** Into the hoover: it trails to the nozzle and shrinks. True once in. */
  _suck(g, nozzle) {
    g.t += 1;
    const s = g.sprite;
    s.x += (nozzle.x - s.x) / 4;
    s.y += (nozzle.y - s.y) / 4;
    setPropScale(s, Math.max(0.1, 1 - g.t / 16));
    return g.t >= 16;
  }

  destroy() {
    this.all = [];
    this.needles = [];
  }
}
