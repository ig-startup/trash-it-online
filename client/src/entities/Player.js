import Phaser from 'phaser';
import {
  ensureJackTextures, applyJackFrame, PLAYER_WIDTH, BODY_WIDTH, FULL_HEIGHT,
} from './drawJack';
import {
  PROP_ANIMS, PROP_FRAME_INFO, HAMMER_BY_SLOT, HOOVER_BY_SLOT, hasProps, addProp, setPropFrame, setPropScale, propKey,
} from './props';
import { JACK_FRAME_INFO, JACK_SCALE } from './jackSprites';
import { playSfx, startLoop, SFX } from '../audio/sfx';
import { MAX_CHARGE } from '../../../shared/constants.mjs';
import {
  hammerAt, hammerKey, hammerFrameInfo, hammerScale, FIRST_HAMMER,
} from './hammers';

/**
 * The original's physics, in its own units: pixels per frame, and pixels
 * per frame squared, at its own tick rate. Our levels are its pixels 1:1,
 * so the only conversion needed is that rate.
 *
 * `ORIGINAL_HZ` is the game's tick: one logic frame per vertical retrace
 * (main loop VA 0x2c654 → 0x2cb6e), and both of its video set-ups are
 * 480-line modes that retrace at 60Hz. It only falls back on a 13ms
 * catch-up step when the machine cannot keep up. See "Movement and
 * gravity" in docs/re/jack/movement.md.
 */
const ORIGINAL_HZ = 60;
const GRAVITY = 0.28125 * ORIGINAL_HZ * ORIGINAL_HZ;  // VA 0x22d31: vy += 0x4800
const TERMINAL = 24 * ORIGINAL_HZ;                    // clamped at 0x180000
const JUMP = -4.5 * ORIGINAL_HZ;                      // VA 0x22bc5, out of the walk
/**
 * Holding the jump key lifts him further (state 0x22b91): from the eighth
 * tick on, while the key stays down and he is still rising, `vy -= boost`,
 * the boost starting at 0x5400 and shrinking by 0x6f0 a tick until it is
 * spent — about twelve ticks. A tap is the bare 36 px hop; a held jump
 * goes roughly half as high again.
 */
const JUMP_BOOST = 0x5400;
const JUMP_BOOST_DECAY = 0x6f0;
const JUMP_BOOST_AFTER = 7;      // ticks
/**
 * The hop nearly every state in the game can do: -2.0 px/frame, which
 * lifts him seven pixels. Not a jump — a stumble over a kerb. Kept here
 * because it turns up in almost every one of the 46 states and is the
 * only other upward impulse in the game, so it is worth not
 * rediscovering. Nothing uses it yet.
 */
// eslint-disable-next-line no-unused-vars
const STEP_UP = -2.0 * ORIGINAL_HZ;

/** 16.16 per tick → px/s, and per tick² → px/s². */
const perS = (v) => (v / 65536) * ORIGINAL_HZ;
const perS2 = (v) => (v / 65536) * ORIGINAL_HZ * ORIGINAL_HZ;
const TICK_MS = 1000 / ORIGINAL_HZ;

/**
 * Top speed and acceleration belong to the animation being played, not to
 * Jack: `play_anim` copies them in from a table of eight (VA 0xa10d4 →
 * 0xa1172). These are the two the clone's states use.
 */
const PROFILES = {
  // profile 1 — the run, standing, the skid
  run: { top: perS(350000), accel: perS2(12000), turn: perS2(12000) },
  // profile 0 — the windups and strikes, the hat, the hoover
  slow: { top: perS(100000), accel: perS2(4000), turn: perS2(8000) },
  // profile 2 — slot 74, the ground pound (and hitting the ground)
  pound: { top: perS(200000), accel: perS2(10000), turn: perS2(10000) },
  // profile 4 — pushing
  push: { top: perS(200000), accel: perS2(8000), turn: perS2(10000) },
};
const EASE_INTO_TOP = 1 / 32;      // the original's `>> 5` above the cap
const FRICTION = perS2(2000);      // every tick, keys or not (VA 0x22d31)
const AT_REST = perS(399);         // below this the shared step stops him
const SKID_BRAKE = perS2(5000);    // the skid brakes on its own (VA 0x2266d)
const SKID_STOP = perS(10000);     // …and hands over to standing below this
const PUT_AWAY_BRAKE = perS2(4000); // putting the hoover away slides less (VA 0x25468)
const WINDUP_NUDGE = perS(0x8000); // a tap of a direction while winding up
/**
 * The roll (VA 0x29072, 0x2930c, 0x29589). A run counts its ticks in
 * `+0x5a` while the arrow agrees with the way he is going, back to 0 when
 * it is let go or turned; past 50, Down with the arrow rolls. A frame
 * every 4 ticks over his hands and on them, every 3 in the somersault.
 */
const ROLL = {
  after: 0x32,              // ticks of running first
  ready: 7,                 // over his hands: past this frame he may go on
  onHands: 12,              // …and from this one, the arrow held, cartwheel
  brake: perS2(5000),       // no arrow: off vx a tick
  stop: perS(10000),        // …and below this he stands
  flipKick: perS(-0x58000), // the somersault: -5.5 px/tick up
  flipGain: 2 + 1 / 8,      // …and vx doubled plus an eighth of that
};
const MAX_STEP_MS = 50;         // ignore hitches longer than this
const FALL_VELOCITY = 80;       // downward speed at which rising becomes falling
const ANIM_CATCHUP_LIMIT = 8;   // frames one tick may make up after a hitch

/**
 * Jack's states, and the animation each one shows.
 *
 * The game keeps 46 of these, one function apiece, and switching is a
 * single call; `scripts/formats/states.py` lifts the whole graph out of
 * `G.EXE` and `scripts/formats/anims.py` gives each state's animation.
 * The ones below are the states the clone has mechanics for, named after
 * the game's own and using its animation slots — the addresses are the
 * state functions they correspond to.
 *
 * Writing this as flags and timers instead is what made the skid play
 * twice, the strikes look wrong, and the hard hat need a key held down.
 *
 * `loop` keeps the animation running; without it the state ends when the
 * animation does and hands over to `next`, unless `hold` keeps it on its
 * last frame for the logic to end. `locks` means input is ignored until
 * then. `profile` is the movement profile the game's animation carries.
 * `slot` is the game's own animation slot, which also picks the hammer's
 * frames (a strike's is `slotFrom` + its charge).
 *
 * The slot numbers are `play_anim`'s own. Until 2026-10-06 these comments
 * used a table read eight bytes early, and named every state after the
 * animation two slots along — see scripts/formats/anims.py.
 */
/** Slot 70 / 71 as (pose, frame) pairs: hatReach is sheet frames 71-90, hooverOut 113-122. */
const range = (pose, from, to) => {
  const out = [];
  for (let i = from; from <= to ? i <= to : i >= to; i += from <= to ? 1 : -1) out.push([pose, i]);
  return out;
};
const SHEET_STRIP_DRAW = [...range('hatReach', 0, 10), ['hatReach', 10], ...range('hooverOut', 9, 0)];
const SHEET_STRIP_STOW = [...range('hooverOut', 0, 9), ['hatReach', 10], ['hatReach', 10],
  ...range('hatReach', 9, 0)];
// Slot 9: the hoover back into the hat (113-122) and the empty hand down
// from it (81-90) — BUT1 without UP (0x25468).
const SHEET_STRIP_PUT_AWAY = [...range('hooverOut', 0, 9), ...range('hatReach', 10, 19)];
// Slots 11 and 10: the hammer out of the hat (sheet 90-81, 81, 80-71) and
// back in (71-90). Their hammer lists carry the show / hide flags.
const HAMMER_STRIP_DRAW = [...range('hatReach', 19, 10), ['hatReach', 10], ...range('hatReach', 9, 0)];
const HAMMER_STRIP_STOW = range('hatReach', 0, 19);


/**
 * The sound a state starts with — the play_sound calls in Jack's state
 * routines (sound ids, see audio/sfx.js): the jump and the landing
 * (jack_jump, jack_land), the wind-ups, the hammer or hoover in and out of
 * the hat (jack_hammer_to_hat), taking hold, letting a throw go (jack_aim),
 * the hat, being flattened and flying home.
 */
const ENTER_SOUND = {
  rise: SFX.JUMP,
  land: SFX.JUMP,
  hardLand: SFX.HARD_LANDING,
  pound: SFX.POUND,
  windupSide: SFX.WINDUP_SIDE,
  windupOver: SFX.WINDUP_OVER,
  hatIn: SFX.HAT_REACH,       // jack_stand / jack_skid on Down, jack_toss_hoover
  hammerDraw: SFX.HAT_REACH,
  hammerStow: SFX.HAT_REACH,
  hooverDraw: SFX.HAT_REACH,
  hooverStow: SFX.HAT_REACH,
  hooverPutAway: SFX.HAT_REACH,
  pickUp: SFX.PICK_UP,
  throwRelease: SFX.THROW,
  hatOut: SFX.HAT_UP,
  hatJump: SFX.HAT_HOP,
  stung: SFX.STUNG,
  flattened: SFX.FLATTENED,
  flyHome: SFX.FLY_HOME,
};

const STATES = {
  // 0x22892, slot 1 — standing, the hub nearly everything returns to
  stand: { slot: 1, anim: 'idle', ms: 400, loop: true, profile: 'run' },
  // 0x22275, slot 0 — the run, empty-handed
  walk: { slot: 0, anim: 'run', ms: 70, loop: true, profile: 'run' },

  // The hammer is a mode. 0x22fa5 takes it out of the hard hat (slot 11)
  // and 0x2320a puts it back (slot 10); with it Jack stands in 0x23499
  // (slot 4, sheet frame 34) and walks the slower cycle of 0x236b9 (slot 3).
  hammerDraw: { slot: 11, strip: HAMMER_STRIP_DRAW, ms: 35, next: 'hammerStand', locks: true, brakes: true },
  hammerStow: { slot: 10, strip: HAMMER_STRIP_STOW, ms: 35, next: 'stand', locks: true, brakes: true },
  hammerStand: { slot: 4, anim: 'standHammer', ms: 400, loop: true, armed: true, profile: 'slow' },
  hammerWalk: { slot: 3, anim: 'walkHammer', ms: 70, loop: true, armed: true, profile: 'slow' },
  // 0x2266d, slot 2 — a frame every fourth tick, held on the last until
  // the braking has stopped him
  skid: { slot: 2, anim: 'skid', ms: 4 * TICK_MS, hold: true, profile: 'run' },
  // 0x23a27, slot 6 — the sideways windup. Its frames step with the charge,
  // not with a clock, so `ms` is unused.
  windupSide: { slot: 6, anim: 'hammerSide', ms: Infinity, hold: true, profile: 'slow' },
  // 0x23cef, slots 15-21 — the strike, one frame a tick; which of the two
  // frame lists depends on the charge (see SIDE_STRIKES)
  strikeSide: { slotFrom: 15, anim: 'hammerSide', ms: TICK_MS, next: 'hammerStand', locks: true, brakes: true },
  // 0x23f0f, slot 7 — the overhead windup
  windupOver: { slot: 7, anim: 'hammerOver', ms: Infinity, hold: true, profile: 'slow' },
  // 0x24174, slots 24-27 — the overhead swing, padded longer the more it
  // was charged (see OVER_STRIKES)
  strikeOver: { slotFrom: 24, anim: 'hammerOver', ms: TICK_MS, next: 'hammerStand', locks: true, brakes: true },
  // 0x2a4d8, slot 66 — the sledge hammer v3's trick: the overhead swing's
  // frames for 28 ticks, one a tick (see SLEDGE_TRICK_SEQ), sliding to a stop
  sledgeTrick: { slot: 66, anim: 'hammerOver', ms: TICK_MS, next: 'stand', locks: true, brakes: true },
  // 0x25813, slot 31 — in the air
  fall: { slot: 31, anim: 'fall', ms: 80, loop: true, profile: 'slow' },
  // 0x2b3ac, slot 74 — the ground pound: Down + BUT2 in the air (docs/re/jack/keyboard.md)
  pound: { slot: 74, anim: 'pound', ms: Infinity, hold: true, pound: true, profile: 'pound' },
  // jack_hard_landing 0x29828: use the available landing and recovery
  // frames until the slot 58 strip (JACKS.SPR 301–316) is exported.
  hardLand: {
    slot: 58, ms: 3 * TICK_MS, next: 'stand', locks: true,
    strip: [['land', 2], ['land', 3], ...Array.from({ length: 14 }, (_, i) => ['getUp', i])],
  },
  // 0x25a3e, slot 32 — hitting the ground
  land: { slot: 32, anim: 'land', ms: 45, next: 'stand' },
  // 0x22b91, slot 5 — the jump: frames 6-12 of the sheet, which sit inside
  // the run pose, a frame every fourth tick and held on the last
  rise: { slot: 5, anim: 'run', frames: [5, 6, 7, 8, 9, 10, 11], ms: 4 * TICK_MS, hold: true, profile: 'run' },
  // The hard hat: 0x24346 (slot 12) to duck in, 0x24727 / 0x2498a (slots
  // 22, 23) still and moving, 0x244c0 (slot 13) to come back out. The
  // states loop among themselves until he does, so Down toggles it.
  hatIn: { slot: 12, anim: 'helmetIn', ms: 45, next: 'hat', locks: true },
  hat: { slot: 22, anim: 'helmetMove', frames: [0], ms: Infinity, hold: true, profile: 'slow' },
  hatWalk: { slot: 23, anim: 'helmetMove', ms: 60, loop: true, profile: 'slow' },
  hatOut: { slot: 13, anim: 'helmetIn', ms: 45, next: 'stand', locks: true, reverse: true },

  // The hoover. 0x2a88c draws it in one strip, slot 70: Jack reaches into
  // his hard hat (sheet frames 71-81) and pulls the hoover out (122-113);
  // the hammer goes into the hat on the way. Then he carries it — 0x24e55
  // standing (slot 28), 0x250d9 walking (slot 29), profile 0, so it slows
  // him to a walk — until 0x2ab7a puts it away, slot 71, the same strip
  // backwards. Both are frames of two of the client's poses, hence `strip`.
  hooverDraw: {
    slot: 70, strip: SHEET_STRIP_DRAW, ms: 35, next: 'hooverIdle', locks: true,
  },
  hooverIdle: { slot: 28, anim: 'hooverIdle', ms: 400, loop: true, hoover: true, profile: 'slow' },
  hooverWalk: { slot: 29, anim: 'hooverWalk', ms: 70, loop: true, hoover: true, profile: 'slow' },
  hooverStow: {
    // …and the strip brings the hammer back out of the hat (its list sets
    // the show flag), so he ends up holding it.
    slot: 71, strip: SHEET_STRIP_STOW, ms: 35, next: 'hammerStand', locks: true,
  },
  // BUT1 alone puts it away and leaves his hands empty: 0x25468, slot 9, a
  // frame every two ticks, then standing (0x22892). He slides to a stop
  // meanwhile, 4000 off his speed a tick.
  hooverPutAway: {
    slot: 9, strip: SHEET_STRIP_PUT_AWAY, ms: 2 * TICK_MS, next: 'stand', locks: true,
    brakes: PUT_AWAY_BRAKE,
  },

  // Carrying. 0x267e3 / 0x26971 bend down and search while Down is held
  // (slots 44, 50 — frames 223-224), then lift (45, the whole 223-230);
  // 0x26fe0 stands holding it overhead (slot 40), 0x270e1 walks with it
  // (37), 0x27a94 is in the air with it (48). From standing, Down puts it
  // down (0x27356, slot 45) and Up takes aim (0x2767d, slot 47); a button
  // lets fly (0x27954, slot 41). No hammer list belongs to any of these
  // slots: his hands are full.
  pickBend: { slot: 44, anim: 'pickUp', frames: [0, 1], ms: 2 * TICK_MS, hold: true, brakes: true },
  pickUp: { slot: 45, anim: 'pickUp', ms: 2 * TICK_MS, next: 'carryIdle', locks: true, brakes: true },
  carryIdle: { slot: 40, anim: 'carryIdle', ms: 400, loop: true, carry: true, profile: 'slow' },
  carryWalk: { slot: 37, anim: 'carryWalk', ms: 70, loop: true, carry: true, profile: 'slow' },
  carryFall: { slot: 48, anim: 'carryWalk', ms: 70, loop: true, carry: true, profile: 'slow' },
  putDown: { slot: 45, anim: 'pickUp', ms: 2 * TICK_MS, next: 'stand', locks: true, brakes: true, reverse: true },
  // The aim's frames step with its own schedule (see THROW), so `ms` is unused.
  throwAim: { slot: 47, anim: 'throwAim', ms: Infinity, hold: true, carry: true },
  throwRelease: { slot: 41, anim: 'throwRelease', ms: 4 * TICK_MS, next: 'stand', locks: true, brakes: true },

  // A falling block on him (VA 0x21aef). Pinned under it: 0x29c92 (slot
  // 62, the standing frame, squashed) or, in the hard hat, 0x29e16 (slot
  // 68, the hat). Then flattened, 0x29f7a (slot 65), down like a leaf to
  // the level's bottom, and home to his flag, 0x2a2fe (slot 64) — or out
  // of the hat with a wobble, 0x2a199.
  pinned: { slot: 62, anim: 'idle', ms: Infinity, hold: true, crushed: true },
  pinnedHat: { slot: 68, anim: 'helmetMove', frames: [0], ms: Infinity, hold: true, crushed: true },
  flattened: { slot: 65, anim: 'flat', ms: Infinity, hold: true, crushed: true },
  hatPop: { slot: 69, anim: 'helmetMove', frames: [0], ms: Infinity, hold: true, crushed: true },
  flyHome: { slot: 64, anim: 'tumble', ms: 3 * TICK_MS, loop: true, crushed: true },
  // Down with the arrow after a run of 50 ticks (0x22275 → VA 0x2265c):
  // 0x29072, slot 55, over his hands; 0x2930c, slot 56, cartwheeling on
  // while the arrow is held; 0x29589, slot 57, the somersault BUT2 turns
  // either into. Their frames are stepped by _rollTick, not the clock.
  roll: { slot: 55, anim: 'airRoll', ms: Infinity, hold: true, rolling: true, profile: 'run' },
  handRoll: { slot: 56, anim: 'handRoll', ms: Infinity, hold: true, rolling: true, profile: 'run' },
  flip: { slot: 57, anim: 'tumble', ms: Infinity, hold: true, rolling: true, profile: 'run' },

  // Hurt — a spike git, its needles, a bomb's or a stick's blast, a UFO's
  // bolt (see "What hurts Jack" in docs/re/jack/hurt.md). Out of the hat he is sent
  // flying through 0x2b152 (slot 73, its four frames a step every four
  // ticks); in it the hat is, through 0x26539 (slot 43, the hat frame).
  stung: { slot: 73, anim: 'land', ms: 4 * TICK_MS, hold: true, hurt: true },
  hatJump: { slot: 43, anim: 'helmetMove', frames: [0], ms: Infinity, hold: true, hurt: true },

  // Ladders. 0x25bda climbs (slot 33), its frame picked by his height, not
  // a clock; 0x299b6 tops out onto the platform (slot 60) and 0x29b15 steps
  // off a top onto the ladder (slot 61, the same list backwards). Their
  // frames are set by the ladder logic, so `ms` is unused.
  climb: { slot: 33, anim: 'climb', ms: Infinity, hold: true, ladder: true },
  topOut: { slot: 60, anim: 'topOut', ms: Infinity, hold: true, ladder: true },
  stepOn: { slot: 61, anim: 'topOut', ms: Infinity, hold: true, ladder: true },

  // Pushing. Up held on the run goes into 0x2820b (slot 38): arms out,
  // leaning in, his frame picked by his x; slowing to a stop there, or Up
  // held standing, is 0x28691 (slot 52), the same stance still. Both take
  // hold of what can be pushed — see `pushing`.
  push: { slot: 38, anim: 'push', ms: Infinity, hold: true, push: true, profile: 'push' },
  pushStand: { slot: 52, anim: 'pushStand', ms: 400, loop: true, push: true, profile: 'push' },

  // Caught on a sucker's cup (VA 0x194d6 sets his `+0x40 |= 0x400020` and
  // holds him there) until it throws him. Which frame he shows there is
  // not traced; the fall's is ours.
  caught: { slot: 31, anim: 'fall', ms: Infinity, hold: true, caught: true },
  // At the wheel of a forklift (jack_driving 0x2b7e4, slot 77 — whose
  // pose is the standing frame); the scene sits him in the seat each tick.
  driving: { slot: 77, anim: 'idle', ms: Infinity, hold: true, caught: true },
};

/**
 * Pushing (0x2820b): pushing back the other way faster than this skids
 * him (0x2bf20, 2.75 px/tick); with no direction he brakes by the skid's
 * 5000 a tick until under 10000, then stands in the stance (0x283da).
 */
const PUSH_SKID = perS(0x2bf20);

/**
 * Ladders (see "Ladders" in docs/re/objects/ladders.md). He climbs at 2
 * px/tick either way. Topping out and stepping off a top each run twelve
 * frames two ticks apart, lifting him by half a frame's entry in the table
 * at VA 0xa130e a tick — 25 px in all — before he is set on the top. Off a
 * ladder by any way but the top, he cannot catch hold of one in the air
 * for 15 ticks (`+0x15c`). From a run or in the air he catches one only
 * slower than 5 px/tick.
 */
const LADDER_TOP = 5;   // the ladder probe's answer at a ladder's top
const LADDER = {
  climb: 2,
  stepTicks: 2,
  lift: [0, -2, -3, 0, 0, -1, -3, -3, -3, -3, -2, -5],
  frames: 12,
  stepDown: 9,          // 0x29b15 drops him this far onto the ladder at once
  belowTop: 31,         // …and leaves him this far under the top's edge
  regrab: 15,
  topOutRise: 25,       // what the strip lifts him, should there be no top
  probeUp: 30,          // the ladder probe's row, over his feet (box 0xa0264)
  grabSpeed: perS(0x50000),
};

/**
 * Under a falling block (see "A falling block on Jack" in the formats
 * README). Squash is the block's descent since it touched him; past 32 px
 * he shoots out. Flattened he lies 150 ticks, flapping ±0x3000 a tick with
 * 0x1500 of friction; out of the hat he falls at half gravity while his
 * width and height spring back (kicked 0x28000 / -0x20000, each pulled
 * back by half its offset a tick).
 */
const CRUSH = {
  squashOut: 32,
  popOut: -6,          // px/tick, without the hat
  popHat: -4,          // px/tick, in it
  flatTicks: 150,
  flatGravity: 0x4800 / 65536,
  flap: 0x3000 / 65536,
  flapFriction: 0x1500 / 65536,
  flatFriction: 4000 / 65536,
  /** Home to the flag (VA 0x2a2fe): v += d / 64, v -= v / 8, |v| ≤ 16. */
  homeMax: 16,
  homeStill: 0x1000 / 65536,
  homeNear: 0x400 / 65536,
  wobbleW: 0x28000 / 65536,
  wobbleH: -0x20000 / 65536,
};

/**
 * The level's option word, its hammer and hoover bits (0x98224, set from
 * the rules record — docs/re/levels/level-options.md). Only 8K forbids the
 * hoover in the story; every bonus round starts with the hammer out, keeps
 * the hoover in the hat, and 3T (a show) forbids both.
 */
const HAND = {
  noHammer: 0x01,    // BUT1 never takes the hammer out (jack_stand 0x22892, jack_run 0x22275)
  keepHammer: 0x02,  // BUT1 with it out does nothing (jack_stand_hammer 0x23499, jack_walk 0x236b9)
  noHoover: 0x04,    // UP+BUT1 never takes the hoover out
  keepHoover: 0x08,  // BUT1 with it out does nothing (jack_hoover_held 0x24e55, jack_hoover_walk 0x250d9)
  startHammer: 0x10, // load_level 0x1074b: every Jack draws the hammer, unless noHammer
  startHoover: 0x20, // … or the hoover, unless noHoover
};

/**
 * BUT2 in the hard hat (0x24727 → 0x26539): the hat hops, up at 2 px/tick
 * and, with an arrow held, across at 0x1f000 — px/tick.
 */
const HAT_HOP = { vy: -2, vx: 0x1f000 / 65536 };

/**
 * Down with the hoover out (0x28035 → 0x28129): a copy of it (state
 * 0x617dc) leaves his hands with his speed and 2 px/tick up, falls at
 * 0x4800 a tick through everything, loses 2000 a tick across, and is gone
 * once off the screen. px/tick, px/tick².
 */
const HOOVER_TOSS = { vy: -2, gravity: 0x4800 / 65536, friction: 2000 / 65536, rest: 9999 / 65536 };

/** States in which the hoover is out and sucking. */
const HOOVER_STATES = new Set(['hooverIdle', 'hooverWalk']);

/**
 * Picking up (VA 0x26971 → 0x21d51): the game searches the sprites whose
 * template category has bit 0 — dynamite of the hammer kind, `LEAD`, the
 * saws, timmies — and takes the first that Jack's frame overlaps and whose
 * frame holds his grab point, 11 px ahead of his feet and 5 up (VA 0xa0288).
 *
 * Throwing (0x2767d, then 0x27954): while he aims, the throw's frame steps
 * 3, 8, 13 ticks apart up to the last, and only then is the arc drawn
 * (VA 0x15bcb). A direction ahead or back moves the reach index (0..31,
 * from 16), Up and Down the lift index (0..7, from 4), one a tick; the
 * object leaves at `vx = ±reach[i]`, `vy = -lift[j]` px/tick, from 10 px
 * ahead of him and 41 up. Tables at VA 0x93eb0 and 0x93f30.
 */
export const THROW = {
  reach: Array.from({ length: 32 }, (_, i) => 0.5 + (2.5 * i) / 31),
  lift: [0.5, 1, 1.5, 2, 2.5, 3, 3.5, 4],
  reachStart: 16,
  liftStart: 4,
  frameSteps: [3, 8, 13],   // ticks into the aim at which its frame steps
  fromAhead: 10,
  fromUp: 41,
};
const GRAB_AHEAD = 11;
const GRAB_UP = 5;
/** Where a carried object sits: on his head. Ours — the game's is not traced. */
export const CARRY_UP = 41;

/**
 * Holding the hammer key winds up; letting go strikes. The frame index of
 * the windup *is* the charge: it steps when the frame timer reaches a
 * threshold that grows with every step (VA 0x23a66, 0x23f4d).
 */
const WINDUPS = {
  // sideways: steps 1, 2, 3 … ticks apart, full (6) after 21 ticks
  windupSide: { first: 1, grow: 1, max: MAX_CHARGE, strike: 'strikeSide' },
  // overhead: 5, 10, 15 ticks apart, full (3) after 30
  windupOver: { first: 5, grow: 5, max: 3, strike: 'strikeOver' },
};

/**
 * The strikes' frame lists, as indices into the client's pose, and the
 * frames on which the blow lands. Sideways: slots 15-18 share the short
 * list and 19-21 the long one, so charge picks one (VA 0x23cef plays slot
 * 15 + charge); the blow lands on the first frame 54. Overhead: slot
 * 24 + charge, and the blow lands on every frame the list flags (0x8000).
 * All read out of the animation table by scripts/formats/anims.py.
 */
const SIDE_SHORT = [10, 12, 14, 17, 17, 17, 17, 14, 12];
const SIDE_LONG = [10, 12, 14, 16, 17, 17, 17, 17, 17, 16, 15, 14, 13, 12, 11, 10, 9];
const SIDE_STRIKES = (charge) => (charge <= 3
  ? { seq: SIDE_SHORT, impacts: [3] }
  : { seq: SIDE_LONG, impacts: [4] });
const OVER_FAST = [4, 5, 6, 7, 7, 8, 9, 10, 11, 12, 13, 14, 15];
const OVER_STRIKES = [
  { seq: OVER_FAST, impacts: [2, 3] },
  { seq: OVER_FAST, impacts: [2, 3] },
  { seq: [4, 4, 5, 6, 7, 7, 7, 7, 7, 8, 8, 9, 10, 11, 12, 13, 14, 15, 15], impacts: [3, 4] },
  {
    seq: [4, 4, 4, 5, 5, 6, 7, 7, 7, 7, 7, 7, 7, 7, 8, 8, 8, 8, 9, 9, 10, 10, 11, 12, 13,
      14, 14, 15, 15, 15, 15],
    impacts: [5, 6],
  },
];

/**
 * Slot 66's first 28 frames (sheet 59-70 → the hammerOver pose from 55), the
 * ticks sledge_v3_trick (VA 0x2a4d8) plays; the slam is on the 8th.
 * See docs/re/jack/sledge-trick.md.
 */
const SLEDGE_TRICK_SEQ = [59, 59, 59, 59, 60, 60, 61, 62, 62, 62, 62, 62, 62, 62, 62, 62, 62, 63, 63,
  63, 63, 63, 64, 64, 64, 65, 65, 66].map((f) => f - 55);
const SLEDGE_TRICK_SLAM_FRAME = 8;
/** touching_own_flag (VA 0x1f602): |dx| and |dy - 21| under 50 px of his flag. */
const FLAG_NEAR = { r: 50, up: 21 };

// A hammer-list word: the frame of his hammer's sheet, and two sticky switches.
const HAMMER_FRAME = 0x3fff;
const HAMMER_HIDE = 0x4000;
const HAMMER_SHOW = 0x8000;

const HITBOX_TEXTURE = 'jack_hitbox';

/**
 * A blank texture the exact size of Jack's body. The player object itself
 * wears it and stays invisible: its only job is physics and hit tests, so
 * its size never changes. The visible frames live on a separate image (see
 * `art` below), because the real sheet frames differ in size from pose to
 * pose and would otherwise drag the physics body around with them.
 */
function ensureHitboxTexture(scene) {
  if (scene.textures.exists(HITBOX_TEXTURE)) return;
  const gfx = scene.make.graphics({ x: 0, y: 0, add: false });
  gfx.generateTexture(HITBOX_TEXTURE, PLAYER_WIDTH, FULL_HEIGHT);
  gfx.destroy();
}

/**
 * Player — local player entity, "Jack" the construction worker.
 *
 * Drawn with the real frames decoded from the original 1997 sprite sheet
 * (see jackSprites.js), recoloured per player; falls back to the hand-drawn
 * frame set in drawJack.js if those aren't loaded.
 */
export default class Player extends Phaser.Physics.Arcade.Image {
  /**
   * @param {Phaser.Scene} scene
   * @param {number} x
   * @param {number} y
   * @param {string} color  hex color, e.g. '#ff4444' — the overalls colour
   * @param {string} playerId
   * @param {boolean} isLocal
   * @param {{hammer?: number, hand?: number}} [opts] which of the 37 hammers he
   *   swings; the level's hammer and hoover bits (HAND)
   */
  constructor(scene, x, y, color, playerId, isLocal = true, opts = {}) {
    ensureHitboxTexture(scene);
    super(scene, x, y, HITBOX_TEXTURE);

    /** @type {Record<string, string[]>} pose name → texture keys */
    this._frames = ensureJackTextures(scene, playerId, color);
    this.playerId = playerId;
    this.playerColor = color;
    this.isLocal = isLocal;
    /** His hammer's record (shared/hammers.json): its blow and its look. */
    this.hammerStats = hammerAt(opts.hammer ?? FIRST_HAMMER);
    /** The level's hammer and hoover rules, bits of HAND. */
    this._hand = opts.hand || 0;

    /** Current state — a key of STATES, named after the game's own. */
    this.state = 'stand';

    this._bellHit = false; // prevent repeated bell events
    this._animTimer = 0;
    this._animFrame = 0;
    this._facingLeft = false;
    this._seq = null;          // a strike's own frame list, while it plays
    this._impacts = null;      // …and the frames its blow lands on
    this._strikeCharge = 0;
    this._charge = 0;          // the windup's charge, which is its frame
    this._chargeTicks = 0;
    this._chargeStep = 0;
    this._skidVx = 0;          // the skid's speed last tick, for the bounce
    this._runTicks = 0;        // +0x5a: ticks run with the arrow agreeing
    this._fallStart = y;
    this._roll = null;         // the roll's frame clock and readiness
    this._jumpBoost = 0;       // what is left of a held jump's extra lift
    this._hammerHidden = true;  // in the hat, per the game's list flags
    this._hammerOut = false;    // the hammer mode: out of the hat, in hand
    /**
     * Key combinations (docs/re/jack/combos.md): `trickArmed` is player
     * +0xb0 + hammer*2, set for one tick by the scene's ComboWatcher and
     * spent by the hat, the overhead windup or the sideways one;
     * `hammerAway` is +0x9a — his hammer is loose in the level (the sledge
     * v3's trick, the apocalypse).
     */
    this.trickArmed = false;
    this.hammerAway = false;
    /** Set by the scene: whether his loose hammer is where he could take it back. */
    this.canRetrieveHammer = null;
    this._jumpTicks = 0;
    this._invuln = 0;          // +0x7c: ticks he cannot be hurt, blinking (VA 0x2b9fd)
    this._noEvents = 0;        // player +0x15a: ticks nothing touches him
    this._hurtVy = 0;          // vy while hurt and airborne, for the bounce
    this._hurtAir = false;     // …and whether he has left the floor since
    this._hurtTicks = 0;
    this._tossed = [];         // hoovers thrown away, falling off the screen

    /** What he holds overhead — an opaque handle the scene owns — or null. */
    this.carried = null;
    /**
     * Set by the scene: given the grab point, the thing there that can be
     * picked up, or null.
     * @type {null | ((x: number, y: number) => any)}
     */
    this.findPickup = null;
    /**
     * Set by the scene: the falling block over his head, if any, as
     * `{ id, bottom, vy }` — vy in px/tick (VA 0x60a00 reads the map the
     * falling groups are stamped into).
     * @type {null | (() => ({id: any, bottom: number, vy: number} | null))}
     */
    this.findCrusher = null;
    this._crush = null;        // the pin: which block, and where it touched
    this._squashX = 1;         // art scale on top of the frame's own
    this._squashY = 1;
    this._reach = THROW.reachStart;
    this._lift = THROW.liftStart;
    this._aimTicks = 0;
    /**
     * Set by the scene: the probes his ladder states make of the tile map —
     * `at(x, feet)` the ladder probe (0, 4 or 5), `topUnder(x, feet)` a
     * ladder's top under him, `topAt(x, y)` the top of the block at a point,
     * `floor(x, from, to)` what stops him climbing down.
     */
    this.ladder = null;
    this._regrab = 0;          // ticks before he may catch a ladder in the air
    this._ladderTicks = 0;     // into a top-out or a step-off
    this._ladderTarget = 0;    // the y it ends on

    scene.add.existing(this);
    scene.physics.add.existing(this);

    // The sprite is his touch box (PLAYER_WIDTH); the body, what walls and
    // floors stop, is the original's x ± 4, centred under him.
    this.body.setSize(BODY_WIDTH, FULL_HEIGHT, false);
    // The game clamps falling at 24 px/frame (0x180000 in 16.16).
    this.body.setMaxVelocityY(TERMINAL);
    if (scene.physics.world.gravity.y !== GRAVITY) {
      scene.physics.world.gravity.y = GRAVITY;
    }
    this.body.setOffset((PLAYER_WIDTH - BODY_WIDTH) / 2, 0);
    this.setOrigin(0.5, 1); // feet at y
    this.setVisible(false); // the body is a hit box; `art` is what you see

    this.art = scene.add.image(x, y, this._frames.idle[0]);
    applyJackFrame(this.art, this._frames.idle[0], true);

    // The hammer is its own sprite, as in the game: Jack's frames do not
    // include it. It stands on his position and shows the frame the game's
    // list for the current animation names (see HAMMER_BY_SLOT).
    this.hammer = null;
    this._hammerKey = null;
    if (scene.textures.exists(hammerKey(this.hammerStats))) {
      this.hammer = scene.add.image(x, y, hammerKey(this.hammerStats), '0').setScale(hammerScale(scene));
      this.hammer.setVisible(false);
    }
    // So is the hoover (VAC.SPR, VA 0x615ca): it follows him and shows the
    // frame its own list names, hidden until the list switches it on.
    this.vac = null;
    this._vacKey = null;
    this._vacHidden = true;
    this._vacFrame = -1;
    if (hasProps(scene) && PROP_ANIMS.vac) {
      this.vac = setPropScale(addProp(scene, x, y, PROP_ANIMS.vac[0]), JACK_SCALE);
      this.vac.setVisible(false);
    }

    // Follow the body only after physics has moved it, so the art never
    // trails the camera by a frame.
    this._syncArt = this._syncArt.bind(this);
    scene.events.on(Phaser.Scenes.Events.POST_UPDATE, this._syncArt);
    // The scene restarts on every new level; take the art and the hook with us.
    scene.events.once(Phaser.Scenes.Events.SHUTDOWN, () => this.destroy());
  }

  /**
   * Keeps the visible frames on top of the physics body.
   *
   * Both images are mirrored about their anchor, Jack's feet, as the game
   * draws them. Phaser's own flip mirrors a frame about its middle instead,
   * which shifts it by `w - 2 * anchor` — up to 20 px on a strike frame,
   * and far more on a hammer frame whose anchor lies outside it.
   */
  /** A local victory pose after the bell has taken Jack out of play. */
  victoryFlip() {
    const frames = this._frames.tumble;
    this.art.setVisible(true);
    this.scene.tweens.addCounter({
      from: 0, to: frames.length, duration: frames.length * 3 * TICK_MS,
      onUpdate: (tween) => {
        const progress = tween.getValue() / frames.length;
        applyJackFrame(this.art, frames[Math.min(frames.length - 1, Math.floor(tween.getValue()))]);
        this._victoryLift = 64 * Math.sin(Math.PI * progress);
      },
      onComplete: () => {
        this._victoryLift = 0;
        this.art.setVisible(false);
      },
    });
  }

  _syncArt() {
    if (!this.art || !this.art.active) return;
    const flip = this._facingLeft;
    this.art.setPosition(this.x, this.y - (this._victoryLift || 0));
    this.art.setFlipX(flip);
    const info = JACK_FRAME_INFO[`${this.art.texture.key}|${this.art.frame.name}`];
    Player._anchor(this.art, info, flip);
    const textureScale = info ? this.art.frame.width / info.w : 1;
    this.art.setScale(JACK_SCALE * this._squashX / textureScale, JACK_SCALE * this._squashY / textureScale);
    // Hurt, he blinks while he cannot be hurt again — fast, then for the
    // last 100 ticks slower (VA 0x2ba0f).
    const clock = Math.floor(this.scene.time.now / TICK_MS);
    const off = this._invuln > 0
      && (this._invuln > 100 ? (clock & 7) > 3 : (clock & 15) > 11);
    this.art.setAlpha(off ? 0.25 : 1);

    if (this.vac && this.vac.visible) {
      this.vac.setPosition(this.x, this.y);
      this.vac.setFlipX(flip);
      Player._anchor(this.vac, PROP_FRAME_INFO[this._vacKey], flip);
    }

    if (!this.hammer || !this.hammer.visible) return;
    this.hammer.setPosition(this.x, this.y);
    this.hammer.setFlipX(flip);
    Player._anchor(this.hammer, hammerFrameInfo(this.scene, this.hammerStats, this._hammerKey), flip);
  }

  /** Puts a frame's anchor on the object's position, mirrored if `flip`. */
  static _anchor(obj, info, flip) {
    if (!info) return;
    obj.setOrigin((flip ? info.w - info.ax : info.ax) / info.w, info.ay / info.h);
  }

  /**
   * The frame of his hammer's sheet shown now, or null where the game's
   * animation carries no hammer list (the hoover's).
   */
  _hammerFrame(spec) {
    const slot = spec.slotFrom !== undefined ? spec.slotFrom + this._strikeCharge : spec.slot;
    const list = HAMMER_BY_SLOT[slot];
    if (!list || !list.length) return null;
    return list[Math.min(this._animFrame, list.length - 1)];
  }

  /** True while the hoover is out and able to suck. */
  get hooverOut() {
    return HOOVER_STATES.has(this.state);
  }

  /**
   * Where the hoover sucks, or null when it is not working: from VAC
   * frame 10 on (the frames it is held in), a 32 px box 40 px ahead of his
   * feet and 8 up (VA 0x61769 → 0x61472). Its height is the same 32 the
   * game passes for the width — read as such, not traced further.
   */
  get hooverBox() {
    if (this._vacFrame < 10) return null;
    const x = this._facingLeft ? this.x - 72 : this.x + 40;
    return new Phaser.Geom.Rectangle(x, this.y - 8, 32, 32);
  }

  /** Where the nozzle is — what sucked things are drawn towards (VA 0x6151c, ±0x28). */
  get nozzle() {
    return { x: this.x + (this._facingLeft ? -40 : 40), y: this.y };
  }

  /** Where the carried object sits now: on his head, or at his feet while he bends for it. */
  get carryPoint() {
    const dir = this._facingLeft ? -1 : 1;
    const bending = (this.state === 'pickUp' && this._animFrame < 4)
      || (this.state === 'putDown' && this._animFrame >= 4);
    if (bending) return this._feetAhead();
    if (this.state === 'throwAim') return { x: this.x + dir * THROW.fromAhead, y: this.y - THROW.fromUp };
    return { x: this.x, y: this.y - CARRY_UP };
  }

  /**
   * The throw as aimed, in px/tick from the throw's own start point, or
   * null until the aim has wound up far enough for the game to draw its arc.
   */
  get aim() {
    if (this.state !== 'throwAim' || this._aimTicks < THROW.frameSteps[2]) return null;
    return this._throwVelocity();
  }

  /** His grab point's column, at his feet. */
  _feetAhead() {
    return { x: this.x + (this._facingLeft ? -1 : 1) * GRAB_AHEAD, y: this.y };
  }

  _throwVelocity() {
    const dir = this._facingLeft ? -1 : 1;
    return {
      x: this.x + dir * THROW.fromAhead,
      y: this.y - THROW.fromUp,
      vx: dir * THROW.reach[this._reach],
      vy: -THROW.lift[this._lift],
    };
  }

  /** Lets go of what he holds without throwing it — it went off, or was taken. */
  dropCarried() {
    if (!this.carried) return;
    this.carried = null;
    if (STATES[this.state] && STATES[this.state].carry) this._enter('stand', this.scene.time.now);
  }

  /**
   * One tick while he holds something: walking with it, putting it down,
   * taking aim and letting fly. Returns true when it has handled the tick.
   */
  _carryTick(cursors, body, dt, now, onGround, buttonDown) {
    if (this.state === 'throwAim') {
      body.setVelocityX(this._brake(body.velocity.x, dt));
      this._aimTicks += dt * ORIGINAL_HZ;
      this._animFrame = THROW.frameSteps.filter((t) => this._aimTicks >= t).length;
      this._showFrame(STATES.throwAim);
      // A direction ahead throws further, back nearer; Up and Down lift.
      const ahead = this._facingLeft ? cursors.left.isDown : cursors.right.isDown;
      const back = this._facingLeft ? cursors.right.isDown : cursors.left.isDown;
      if (ahead) this._reach = Math.min(THROW.reach.length - 1, this._reach + 1);
      else if (back) this._reach = Math.max(0, this._reach - 1);
      if (cursors.up.isDown) this._lift = Math.min(THROW.lift.length - 1, this._lift + 1);
      else if (cursors.down.isDown) this._lift = Math.max(0, this._lift - 1);
      if (buttonDown) {
        const shot = this._throwVelocity();
        const handle = this.carried;
        this.carried = null;
        this._enter('throwRelease', now);
        this.emit('throw', { handle, ...shot });
      }
      return true;
    }

    if (!onGround) {
      this._steer(cursors, body, dt, PROFILES.slow);
      this._enter('carryFall', now);
      return true;
    }
    if (Phaser.Input.Keyboard.JustDown(cursors.down)) {
      body.setVelocityX(0);
      this._enter('putDown', now);
      return true;
    }
    if (Phaser.Input.Keyboard.JustDown(cursors.up)) {
      this._reach = THROW.reachStart;
      this._lift = THROW.liftStart;
      this._aimTicks = 0;
      this._enter('throwAim', now);
      return true;
    }
    const moved = this._steer(cursors, body, dt, PROFILES.slow);
    this._enter(moved ? 'carryWalk' : 'carryIdle', now);
    return true;
  }

  /** True when Jack is facing left. */
  get facingLeft() {
    return this._facingLeft;
  }

  /**
   * One tick of Jack, on the game's keyboard layout (mode 2): six keys,
   * LEFT RIGHT UP DOWN BUT1 BUT2, and every action a combination of them.
   * See "The keyboard layout, state by state" in docs/re/jack/keyboard.md.
   *
   * @param {Phaser.Types.Input.Keyboard.CursorKeys} cursors
   * @param {{but1: boolean, but2: boolean, but2Pressed: boolean}} keys
   *   BUT1 pressed this tick; BUT2 held, and pressed this tick (the scene
   *   latches taps shorter than a frame)
   * @param {number} delta  ms since the last tick
   */
  update(cursors, keys = {}, delta = 1000 / 60) {
    const { but1 = false, but2 = false, but2Pressed = false } = keys;
    const body = this.body;
    const onGround = body.blocked.down;
    const now = this.scene.time.now;
    const ms = Math.min(delta, MAX_STEP_MS);
    const dt = ms / 1000;
    const across = cursors.left.isDown || cursors.right.isDown;
    // UP / DOWN as the input word has them (4, 8): an aimed hammer reads
    // them when its blow lands (VA 0x1fcd3).
    this.heldAim = (cursors.up.isDown ? 4 : 0) | (cursors.down.isDown ? 8 : 0);
    // Down and nothing else — the game's `held == 8` (VA 0x2356f, 0x24f1a)
    const downOnly = cursors.down.isDown && !across && !cursors.up.isDown && !but2;

    this._advanceAnim(now);
    const drop = this.y - this._fallStart;
    const airborne = ['rise', 'fall', 'flip'].includes(this.state);
    if (onGround || body.velocity.y < 0 || (!airborne && this.state !== 'pound')) {
      this._fallStart = this.y;
    }
    const spec = STATES[this.state] || STATES.stand;
    const ticks = dt * ORIGINAL_HZ;
    this._invuln = Math.max(0, this._invuln - ticks);
    this._noEvents = Math.max(0, this._noEvents - ticks);
    if (this._tossed.length) this._tossTick(ticks);

    // ── Hurt: flying, or the hat bouncing ─────────────────────────────────
    if (spec.hurt) {
      this._hurtTick(cursors, body, dt, now, onGround);
      return;
    }

    // ── Under a falling block ─────────────────────────────────────────────
    if (spec.crushed) {
      this._crushTick(body, dt, now, onGround);
      return;
    }
    if (spec.caught) {
      body.setVelocity(0, 0);
      return;
    }
    if (spec.pound) {
      this._poundTick(cursors, body, dt, now, onGround, drop);
      return;
    }
    if (this._checkCrusher(body, now, onGround)) return;
    this._regrab = Math.max(0, this._regrab - dt * ORIGINAL_HZ);

    // ── On a ladder ───────────────────────────────────────────────────────
    if (spec.ladder) {
      this._ladderTick(cursors, body, dt, now, but2Pressed);
      return;
    }

    // ── States that own the player until their animation is done ──────────
    if (spec.locks) {
      if (this._quickSecondBlow(cursors, but2Pressed, now)) return;
      // The game's `pressed` lasts one tick; an Up from before the duck
      // (UP + BUT1 for the hoover) must not bring him straight back out.
      if (this.state === 'hatIn') Phaser.Input.Keyboard.JustDown(cursors.up);
      const rate = spec.brakes === true ? SKID_BRAKE : spec.brakes;
      body.setVelocityX(spec.brakes ? this._brake(body.velocity.x, dt, rate) : 0);
      return;
    }

    // ── Winding up: BUT2 held charges, letting go strikes ─────────────────
    const windup = WINDUPS[this.state];
    if (windup) {
      this._windup(windup, cursors, body, ms, but2, now);
      return;
    }

    // ── Carrying: his hands are full until he puts it down or throws it ──
    if (spec.carry) {
      if (!this.carried) {
        this._enter('stand', now);
      } else {
        this._carryTick(cursors, body, dt, now, onGround, but1 || but2Pressed);
        return;
      }
    }

    // ── Bent down for something: searches while Down alone is held ───────
    if (this.state === 'pickBend') {
      body.setVelocityX(this._brake(body.velocity.x, dt));
      const alone = cursors.down.isDown && !across && !cursors.up.isDown;
      if (!alone) {
        this._enter('stand', now);
        return;
      }
      const dir = this._facingLeft ? -1 : 1;
      const found = this.findPickup && this.findPickup(this.x + dir * GRAB_AHEAD, this.y - GRAB_UP);
      if (found) {
        // The press that bent him down is spent: putting it down again
        // takes a fresh one (ours — the game tests Down held, VA 0x20f1d).
        Phaser.Input.Keyboard.JustDown(cursors.down);
        this.carried = found;
        this._enter('pickUp', now);
        this.emit('pickup', found);
      }
      return;
    }

    // ── The hard hat: Down went in, Up comes out (0x244c0) ────────────────
    if (this.state === 'hat' || this.state === 'hatWalk') {
      // jack_in_hat (0x24727) → hat_trick_armed (0x211d2): the armed flag, not
      // at his own flag, sends him home to it (only standing still in the hat)
      if (this.state === 'hat' && this.trickArmed && !this.atOwnFlag()) {
        this.trickArmed = false;
        this._hatToFlag(body, now);
        return;
      }
      if (Phaser.Input.Keyboard.JustDown(cursors.up)) {
        body.setVelocityX(0);
        this._enter('hatOut', now);
        return;
      }
      if (but2Pressed) {
        this._hatHop(cursors, body, now);
        return;
      }
      // still (0x24727, slot 22) or on the move (0x2498a, slot 23)
      const moved = this._steer(cursors, body, dt, PROFILES.slow);
      this._enter(moved ? 'hatWalk' : 'hat', now);
      return;
    }

    // ── The hoover: BUT1 puts it away (0x24e55, 0x250d9) ──────────────────
    // Alone, into the hat with nothing in hand (0x25468); with UP, swapped
    // for the hammer (0x2ab7a) — not where there is none.
    if (HOOVER_STATES.has(this.state)) {
      const swap = cursors.up.isDown;
      if (but1 && !(this._hand & HAND.keepHoover) && !(swap && (this._hand & HAND.noHammer))) {
        if (swap) body.setVelocityX(0);
        this._enter(swap ? 'hooverStow' : 'hooverPutAway', now);
        return;
      }
      // Down alone: the hoover is thrown up and away, and he ducks into
      // the hat (0x28035); a fresh one comes out of it next time. Not
      // where the level keeps it in hand.
      if (downOnly && !(this._hand & HAND.keepHoover)) {
        Phaser.Input.Keyboard.JustDown(cursors.down);  // spent: not a duck again once out
        this._tossHoover(body);
        body.setVelocityX(0);
        this._enter('hatIn', now);
        return;
      }
      const moved = this._steer(cursors, body, dt, PROFILES.slow);
      this._enter(moved ? 'hooverWalk' : 'hooverIdle', now);
      return;
    }

    // ── BUT1: the hammer in and out of the hat; with UP, the hoover ───────
    // The level may forbid either, or keep the hammer in hand once out.
    const hoover = cursors.up.isDown;
    const allowed = this._armed
      ? !(this._hand & HAND.keepHammer) && !(hoover && (this._hand & HAND.noHoover))
      : !(this._hand & (hoover ? HAND.noHoover : HAND.noHammer));
    // A hammer that is loose in the level is drawn only over it (0x22029)
    const mayDraw = !this.hammerAway || hoover
      || !!(this.canRetrieveHammer && this.canRetrieveHammer());
    if (but1 && onGround && allowed && mayDraw) {
      body.setVelocityX(0);
      if (this.hammerAway && !hoover) {
        this.hammerAway = false;
        this.emit('hammer_retrieved');
      }
      if (hoover) this._enter('hooverDraw', now);
      else this._enter(this._armed ? 'hammerStow' : 'hammerDraw', now);
      return;
    }

    // Shared air tail 0x22d31, including the somersault (keyboard.md).
    if (!onGround && airborne
        && cursors.down.isDown && but2Pressed) {
      this._roll = null;
      this._startPound(body, now);
      return;
    }
    if (onGround && drop > 358 && airborne) {
      this._roll = null;
      body.setVelocityX(0);
      this._enter('hardLand', now);
      return;
    }
    // ── With the hammer out, BUT2 swings it (0x23499, 0x236b9) ────────────
    // Held alone, the sideways windup; with a direction, the overhead one.
    if (this._armed && onGround) {
      if (but2) {
        this._startWindup(across ? 'windupOver' : 'windupSide', now);
        return;
      }
      // Down alone: straight into the hat, the hammer with him (0x27ff7) —
      // not where the level keeps it in hand.
      if (downOnly && !(this._hand & HAND.keepHammer)) {
        Phaser.Input.Keyboard.JustDown(cursors.down);  // spent: not a duck again once out
        body.setVelocityX(0);
        this._enter('hatIn', now);
        return;
      }
      const moved = this._steer(cursors, body, dt, PROFILES.slow);
      this._enter(moved ? 'hammerWalk' : 'hammerStand', now);
      return;
    }

    // ── The roll: stepped tick by tick, as the game does ──────────────────
    if (spec.rolling) {
      this._rollTick(cursors, body, dt, now, onGround, but2);
      return;
    }

    // ── A run long enough, then Down with the arrow: the roll (0x2265c) ───
    if (this.state === 'walk' && onGround && !this._armed) {
      const vx = body.velocity.x;
      const agrees = (cursors.right.isDown && vx >= 0) || (cursors.left.isDown && vx <= 0);
      this._runTicks = across && agrees ? this._runTicks + ticks : 0;
      if (this._runTicks > ROLL.after && cursors.down.isDown && across) {
        this._runTicks = 0;
        this._startRoll('roll', body, now);
        return;
      }
    } else {
      this._runTicks = 0;
    }

    // ── Empty-handed: Down ducks into the hat from standing, and picks up
    // when he is still moving with the arrows let go (0x225d7) ─────────
    if (onGround && !this._armed) {
      const downAlone = cursors.down.isDown && !across && !cursors.up.isDown;
      const still = Math.abs(body.velocity.x) <= AT_REST;
      if (downAlone && !still) {
        this._enter('pickBend', now);
        return;
      }
      if (still && Phaser.Input.Keyboard.JustDown(cursors.down)) {
        body.setVelocityX(0);
        // On a ladder's top, Down goes down it (0x22a05) — before the hat.
        const top = this.ladder ? this.ladder.topUnder(this.x, this.y) : null;
        if (top !== null) this._stepOnLadder(top, now);
        else this._enter('hatIn', now);
        return;
      }
    }

    // ── Up at a ladder climbs it (0x22a99, 0x22598, 0x22e16) ──────────────
    if (!this._armed && !spec.push && cursors.up.isDown && this.ladder
        && (onGround || this._regrab <= 0)
        && Math.abs(body.velocity.x) < LADDER.grabSpeed
        && this.ladder.at(this.x, this.y)) {
      this._grabLadder(now);
      return;
    }

    // ── Up held anywhere else on the ground: the pushing stance ───────────
    if (spec.push) {
      this._pushTick(cursors, body, dt, now, onGround, but2Pressed);
      return;
    }
    if (!this._armed && onGround && cursors.up.isDown
        && (this.state === 'walk' || this.state === 'stand')) {
      this._enter(this.state === 'walk' ? 'push' : 'pushStand', now);
      return;
    }

    // ── The skid brakes by itself; a direction key runs again ─────────────
    if (this.state === 'skid' && onGround && !across) {
      if (but2Pressed) {
        this._jump(now);
        return;
      }
      // Skidding into a wall bounces him back a quarter as fast (VA 0x227ea).
      // Physics has already stopped him by now, so it is last tick's speed.
      const into = (this._skidVx > 0 && body.blocked.right) || (this._skidVx < 0 && body.blocked.left);
      if (into) body.setVelocityX(-this._skidVx / 4);
      const vx = body.velocity.x;
      this._skidVx = vx;
      if (Math.abs(vx) < SKID_STOP) {
        body.setVelocityX(0);
        this._enter('stand', now);
      } else {
        body.setVelocityX(vx - Math.sign(vx) * SKID_BRAKE * dt);
      }
      return;
    }

    // ── Moving ────────────────────────────────────────────────────────────
    const profile = PROFILES[spec.profile] || PROFILES.run;
    const moving = this._steer(cursors, body, dt, profile);

    // BUT2 jumps — only empty-handed; with the hammer out it swings.
    if (but2Pressed && onGround) {
      this._jump(now);
      return;
    }

    if (this.state === 'rise' && this._jumpBoost > 0) {
      if (!but2 || body.velocity.y >= 0) {
        this._jumpBoost = 0;
      } else {
        this._jumpTicks += dt * ORIGINAL_HZ;
        if (this._jumpTicks > JUMP_BOOST_AFTER) {
          body.setVelocityY(body.velocity.y - perS2(this._jumpBoost) * dt);
          this._jumpBoost = Math.max(0, this._jumpBoost - JUMP_BOOST_DECAY * dt * ORIGINAL_HZ);
        }
      }
    }

    if (!onGround) {
      this._enter(body.velocity.y > FALL_VELOCITY ? 'fall' : 'rise', now);
      return;
    }

    // Landing after a fall plays its own short animation.
    if (this.state === 'fall') {
      this._enter('land', now);
      return;
    }
    if (this.state === 'land') return; // let it finish

    if (moving) this._enter('walk', now);
    else if (Math.abs(body.velocity.x) >= SKID_STOP) {
      this._skidVx = body.velocity.x;
      this._enter('skid', now);
    }
    else {
      body.setVelocityX(0);
      this._enter('stand', now);
    }
  }

  /** Into one of the roll's states, its frame clock at the start. */
  _startRoll(name, body, now) {
    this._roll = { acc: 0, count: 3, ready: name === 'handRoll', airborne: false };
    if (name === 'flip') {
      body.setVelocityX(body.velocity.x * ROLL.flipGain);
      body.setVelocityY(ROLL.flipKick);
      this._roll.count = 2;
    }
    this._enter(name, now);
    this._animFrame = 0;
    this._showFrame(STATES[name]);
  }

  /**
   * One frame of the roll. Over his hands (slot 55) and on them (56) it
   * keeps his speed while the arrow is held, brakes without it, and hands
   * on — BUT2 to the somersault, the arrow to the cartwheel, the other
   * arrow to a skid, none back to the run. The somersault (57) is a jump
   * that lands him running, or standing if he has slowed right down.
   */
  _rollTick(cursors, body, dt, now, onGround, but2) {
    const r = this._roll || { acc: 0, count: 3, ready: false, airborne: false };
    this._roll = r;
    const vx = body.velocity.x;
    const right = cursors.right.isDown;
    const left = cursors.left.isDown;
    const agrees = (right && vx >= 0) || (left && vx <= 0);
    const against = (right && vx < 0) || (left && vx > 0);

    if (this.state === 'flip') {
      r.acc += dt * ORIGINAL_HZ;
      while (r.acc >= 1) {
        r.acc -= 1;
        if (r.count > 0) r.count -= 1;
        else {
          r.count = 2;
          this._animFrame = (this._animFrame + 1) % 12;
        }
      }
      if ((vx > 0 && body.blocked.right) || (vx < 0 && body.blocked.left)) body.setVelocityX(0);
      if (!onGround) r.airborne = true;
      else if (r.airborne && body.velocity.y >= 0) {
        this._roll = null;
        this._enter(Math.abs(body.velocity.x) > ROLL.stop ? 'walk' : 'stand', now);
        return;
      }
      this._showFrame(STATES.flip);
      return;
    }

    // Hands on: BUT2, the arrow, or neither decides where he goes next.
    if (r.ready) {
      if (but2) { this._startRoll('flip', body, now); return; }
      if (this.state === 'roll') {
        if (against) { this._roll = null; this._skidVx = vx; this._enter('skid', now); return; }
        if (agrees && this._animFrame >= ROLL.onHands) { this._startRoll('handRoll', body, now); return; }
        if (!agrees) { this._roll = null; this._enter('walk', now); return; }
      } else if (!agrees) {
        this._roll = null;
        this._enter('walk', now);
        return;
      }
    }

    r.acc += dt * ORIGINAL_HZ;
    while (r.acc >= 1) {
      r.acc -= 1;
      if (r.count > 0) {
        r.count -= 1;
      } else if (this.state === 'roll') {
        r.count = 3;
        this._animFrame = Math.min(this._animFrame + 1, ROLL.onHands);
      } else {
        r.count = 3;
        this._animFrame = this._animFrame >= 11 ? 0 : this._animFrame + 1;
      }
      if (this.state === 'roll' && r.count === 2 && this._animFrame > ROLL.ready) r.ready = true;
    }

    // No arrow: he slows by himself, and stands once he has.
    if (!right && !left) {
      if (Math.abs(vx) < ROLL.stop) {
        body.setVelocityX(0);
        this._roll = null;
        this._enter('stand', now);
        return;
      }
      body.setVelocityX(vx - Math.sign(vx) * ROLL.brake * dt);
    } else {
      body.setVelocityX(vx);  // the roll keeps what the run gave it
    }
    // A wall ends it in a run.
    if ((vx > 0 && body.blocked.right) || (vx < 0 && body.blocked.left)) {
      this._roll = null;
      this._enter('walk', now);
      return;
    }
    // Where his hands touch down there must be floor, or he falls.
    const touching = this.state === 'roll'
      ? this._animFrame <= 8 || this._animFrame === 12
      : this._animFrame === 0 || this._animFrame === 6;
    if (touching && !onGround) {
      this._roll = null;
      this._enter('fall', now);
      return;
    }
    this._showFrame(STATES[this.state]);
  }

  /**
   * Every tick (VA 0x21aef): a falling block over him. In the air it turns
   * a rise into a fall, or adds half its speed to his; on the ground it
   * pins him — unless his hands are full, when what he holds drops.
   * Returns true when it has taken the tick.
   */
  _checkCrusher(body, now, onGround) {
    const c = this.findCrusher && this.findCrusher();
    if (!c) return false;
    if (!onGround) {
      if (body.velocity.y < 0) body.setVelocityY(-body.velocity.y);
      else body.setVelocityY(body.velocity.y + (c.vy * ORIGINAL_HZ) / 2);
      return false;
    }
    if (this.carried) {
      this.emit('putdown', { handle: this.carried, ...this._feetAhead() });
      this.carried = null;
      this._enter('stand', now);
      return true;
    }
    const inHat = this.state === 'hat' || this.state === 'hatWalk' || this.state === 'hatIn';
    this._crush = { id: c.id, contact: c.bottom, ticks: 0, w: 0, h: 0, vw: 0, vh: 0 };
    body.setVelocity(0, 0);
    body.setAllowGravity(false);
    body.checkCollision.up = false;
    this._hammerOut = false;
    this._hammerHidden = true;
    this._enter(inHat ? 'pinnedHat' : 'pinned', now);
    return true;
  }

  /** One tick pinned, flattened or popping out of the hat. */
  _crushTick(body, dt, now, onGround) {
    const k = this._crush || { ticks: 0, w: 0, h: 0, vw: 0, vh: 0 };
    const ticks = dt * ORIGINAL_HZ;
    k.ticks += ticks;

    if (this.state === 'pinned' || this.state === 'pinnedHat') {
      body.setVelocity(0, 0);
      const c = this.findCrusher && this.findCrusher();
      const squash = c && c.id === k.id ? Math.max(0, c.bottom - k.contact) : null;
      if (squash === null || squash > CRUSH.squashOut) {
        this._squashX = 1;
        this._squashY = 1;
        body.setAllowGravity(true);
        if (this.state === 'pinned') {
          // Out at -6 and flattened, flung a random way (rand >> 15). From
          // here he is moved by hand: nothing stops him (VA 0x29f7a).
          body.setVelocity(0, 0);
          body.setAllowGravity(false);
          body.checkCollision.none = true;
          Object.assign(k, {
            ticks: 0, acc: 0, down: false, home: false,
            vx: (Math.random() < 0.5 ? -1 : 1) * Math.random() * 2,
            vy: CRUSH.popOut + Math.random() * 2,
          });
          this._enter('flattened', now);
        } else {
          this._popHat(body, now);
        }
        return;
      }
      this._squashY = Math.max(0.15, (FULL_HEIGHT - squash) / FULL_HEIGHT);
      this._squashX = (PLAYER_WIDTH + squash / 2) / PLAYER_WIDTH;
      return;
    }

    if (this.state === 'hatPop') {
      // Width and height spring back about their rest (VA 0x2a1f0).
      k.w += k.vw * ticks;
      k.vw -= k.w * 0.5 * ticks;
      k.h += k.vh * ticks;
      k.vh -= k.h * 0.5 * ticks;
      this._squashX = Math.max(0.3, (PLAYER_WIDTH + k.w) / PLAYER_WIDTH);
      this._squashY = Math.max(0.3, (FULL_HEIGHT + k.h) / FULL_HEIGHT);
      if (onGround && body.velocity.y >= 0 && k.ticks > 2) {
        this._squashX = 1;
        this._squashY = 1;
        body.setGravityY(0);
        body.checkCollision.up = true;
        this._crush = null;
        this._enter('hat', now);
      }
      return;
    }

    // Flattened, then home: by whole ticks, as the game steps them.
    k.acc += ticks;
    while (k.acc >= 1) {
      k.acc -= 1;
      if (this.state === 'flattened') this._flatStep(k, now);
      else if (this._homeStep(k, now)) return;
    }
  }

  /**
   * One tick flattened (jack_flattened, VA 0x29f7a). Flung up, he slows
   * under gravity; from the top of it he comes down like a leaf, through
   * whatever is below — no probe at all — swaying ±0x3000 a tick in turns
   * of 32, and dropping half his sideways speed, until he lies on the
   * level's bottom. 150 ticks from the top he goes home.
   * See docs/re/jack/falling-block.md "Flattened, and home to the flag".
   */
  _flatStep(k, now) {
    let { x, y } = this;
    k.ticks += 1;
    const slow = (v, by) => (Math.abs(v) > 9999 / 65536 ? v - Math.sign(v) * by : 0);
    if (!k.down) {
      if (k.vy < 0) {
        x += k.vx;
        k.vy += CRUSH.flatGravity;
        y += k.vy;
        k.vx = slow(k.vx, CRUSH.flatFriction);
        if (k.vy >= 0) k.ticks = 1;
        this._flatFrame(0);
      } else {
        const phase = k.ticks & 0x1f;
        const back = k.ticks & 0x20;
        if (phase < 0x14) k.vx += back ? -CRUSH.flap : CRUSH.flap;
        x += k.vx;
        k.vx = slow(k.vx, CRUSH.flapFriction);
        y += Math.abs(k.vx) / 2;
        // Frames 1 and 2 by the half of the swing, 0 between (VA 0x2a0c3).
        const one = this._facingLeft ? 2 : 1;
        const two = 3 - one;
        if (phase < 0x10) this._flatFrame(back ? two : one);
        else if (phase < 0x1a) this._flatFrame(0);
        else this._flatFrame(back ? one : two);
        if (this.levelBottom !== undefined && y >= this.levelBottom) {
          y = this.levelBottom;
          k.down = true;
          this._flatFrame(0);
        }
      }
    }
    this.body.reset(x, y);
    if (k.ticks > CRUSH.flatTicks) {
      k.vx = 0;
      k.vy = 0;
      this._enter('flyHome', now);
    }
  }

  _flatFrame(frame) {
    if (this._animFrame === frame) return;
    this._animFrame = frame;
    this._showFrame(STATES.flattened);
  }

  /**
   * One tick home to the flag (jack_fly_to_flag, VA 0x2a2fe): a damped
   * spring, 16 px/tick at most. Still and there, he is set on it and falls
   * from it as from a jump (slot 29, VA 0x256e9). No flag: he stays put.
   * Returns true once he is down.
   */
  _homeStep(k, now) {
    const flag = this.flag || { x: this.x, y: this.y };
    const clamp = (v) => Math.max(-CRUSH.homeMax, Math.min(CRUSH.homeMax, v));
    k.vx += (flag.x - this.x) / 64;
    k.vy += (flag.y - this.y) / 64;
    k.vx = clamp(k.vx - k.vx / 8);
    k.vy = clamp(k.vy - k.vy / 8);
    const x = this.x + k.vx;
    const y = this.y + k.vy;
    if (Math.abs(k.vx) < CRUSH.homeStill && Math.abs(k.vy) < CRUSH.homeStill
      && Math.abs(flag.x - x) < CRUSH.homeNear && Math.abs(flag.y - y) < CRUSH.homeNear) {
      this.body.reset(flag.x, flag.y);
      this.body.checkCollision.none = false;
      this.body.checkCollision.up = true;
      this.body.setAllowGravity(true);
      this._crush = null;
      this._enter('fall', now);
      return true;
    }
    this.body.reset(x, y);
    return false;
  }

  /** Onto the ladder: no gravity, and the probes instead of collisions. */
  _grabLadder(now) {
    const body = this.body;
    body.setVelocity(0, 0);
    body.setAllowGravity(false);
    body.checkCollision.none = true;
    this._enter('climb', now);
    this._climbFrame();
  }

  /** Off the top onto the ladder (0x29b15): 9 px down at once, then the strip. */
  _stepOnLadder(top, now) {
    this._grabLadder(now);
    this._ladderTicks = 0;
    this._ladderTarget = top;
    this.body.reset(this.x, this.y + LADDER.stepDown);
    this._enter('stepOn', now);
    this._animFrame = LADDER.frames - 1;
    this._showFrame(STATES.stepOn);
  }

  /** Back to gravity and collisions, leaving the ladder by any way. */
  _offLadder() {
    this.body.setAllowGravity(true);
    this.body.checkCollision.none = false;
  }

  /** The climb's frame is his height: `(y >> 1) & 15` (VA 0x25de3). */
  _climbFrame() {
    const was = this._animFrame;
    this._animFrame = (Math.floor(this.y) >> 1) & 15;
    // jack_climb: a rung's sound on frames 0 and 8, up and down their own
    if (this.isLocal && this._animFrame !== was && (this._animFrame & 7) === 0) {
      playSfx(this._animFrame < was || (was === 0 && this._animFrame === 15) ? SFX.CLIMB_UP : SFX.CLIMB_DOWN);
    }
    this._showFrame(STATES.climb);
  }

  /**
   * One tick on a ladder. Climbing (0x25bda): Up and Down move him 2 px a
   * tick and nothing else steers; the jump leaves; a floor under him going
   * down stands him on it; running out of ladder going up tops him out if
   * he was at its top, and otherwise, either way, he falls. Topping out and
   * stepping off run their strips (0x299b6, 0x29b15).
   */
  _ladderTick(cursors, body, dt, now, but2Pressed) {
    const ticks = dt * ORIGINAL_HZ;
    body.setVelocity(0, 0);
    const x = this.x;

    if (this.state === 'topOut' || this.state === 'stepOn') {
      this._ladderTicks += ticks;
      const step = Math.floor(this._ladderTicks / LADDER.stepTicks);
      const out = this.state === 'topOut';
      const f = out ? 1 + step : LADDER.frames - 1 - step;
      if (out ? f >= LADDER.frames : f <= 0) {
        if (out) {
          body.reset(x, this._ladderTarget);
          this._enter('stand', now);
        } else {
          body.reset(x, this._ladderTarget + LADDER.belowTop);
          this._enter('climb', now);
          this._climbFrame();
        }
        return;
      }
      const lift = LADDER.lift[f] / 2;
      body.reset(x, this.y + (out ? lift : -lift) * ticks);
      this._animFrame = f;
      this._showFrame(STATES[this.state]);
      return;
    }

    if (but2Pressed) {
      this._regrab = LADDER.regrab;
      this._jump(now);
      return;
    }
    const dir = cursors.up.isDown ? -1 : (cursors.down.isDown ? 1 : 0);
    const to = this.y + dir * LADDER.climb * ticks;
    if (dir > 0) {
      const floor = this.ladder.floor(x, this.y, to);
      if (floor !== null) {
        body.reset(x, floor);
        this._enter('stand', now);
        return;
      }
    }
    if (dir !== 0) {
      if (this.ladder.at(x, to)) {
        body.reset(x, to);
      } else if (dir < 0 && this.ladder.at(x, this.y) === LADDER_TOP) {
        // Out of ladder at its top: up onto the platform it holds, whose
        // top is the block's 30 px over his feet (0x25d80).
        this._ladderTicks = 0;
        const top = this.ladder.topAt(x, this.y - LADDER.probeUp);
        this._ladderTarget = top === null ? this.y - LADDER.topOutRise : top;
        this._enter('topOut', now);
        return;
      } else {
        this._regrab = LADDER.regrab;
        this._enter('fall', now);
        return;
      }
    }
    this._climbFrame();
  }

  /**
   * Held in place — on a sucker's cup, or in a teleporter's beam — at
   * (x, y), drawn squeezed by (sx, sy).
   */
  holdAt(x, y, sx = 1, sy = 1) {
    const body = this.body;
    if (this.state !== 'caught') {
      // Hands full, what he holds drops, as under a falling block (ours).
      if (this.carried) {
        this.emit('putdown', { handle: this.carried, ...this._feetAhead() });
        this.carried = null;
      }
      body.setAllowGravity(false);
      body.checkCollision.none = true;
      this._enter('caught', this.scene.time.now);
    }
    body.reset(x, y);
    this._squashX = sx;
    this._squashY = sy;
  }

  /**
   * In a forklift's seat at (x, y), facing its way (VA 0x2b86b): held there
   * like `holdAt`, in his driving state.
   */
  seat(x, y, left) {
    const body = this.body;
    if (this.state !== 'driving') {
      if (this.carried) {
        this.emit('putdown', { handle: this.carried, ...this._feetAhead() });
        this.carried = null;
      }
      body.setAllowGravity(false);
      body.checkCollision.none = true;
      this._enter('driving', this.scene.time.now);
    }
    this._facingLeft = left;
    body.reset(x, y);
  }

  /** Let go where he is held, to fall as he will. */
  letGo() {
    const body = this.body;
    body.setAllowGravity(true);
    body.checkCollision.none = false;
    this._squashX = 1;
    this._squashY = 1;
    this._enter('fall', this.scene.time.now);
  }

  /** Thrown off it straight up, at `vy` px/tick, from (x, y). */
  thrownUp(x, y, vy) {
    const body = this.body;
    body.setAllowGravity(true);
    body.checkCollision.none = false;
    body.reset(x, y);
    this._squashX = 1;
    this._squashY = 1;
    body.setVelocity(0, vy * ORIGINAL_HZ);
    this._jumpBoost = 0;
    this._enter('rise', this.scene.time.now);
  }

  /**
   * Knocked flying by a UFO's bolt (VA 0x1264b, speed 3): up at `speed`,
   * and across at least that much — backwards, if he was standing still.
   * Out of the hat he loses `spill` timmies and is hurt; in it the hat
   * bounces.
   */
  knockedBack(speed, spill = 8) {
    if (!this._canBeHit()) return;
    const body = this.body;
    let vx = body.velocity.x / ORIGINAL_HZ;
    if (vx === 0) vx = this._facingLeft ? speed : -speed;
    else if (Math.abs(vx) < speed) vx = Math.sign(vx) * speed;
    this._dropForHurt();
    body.setVelocity(vx * ORIGINAL_HZ, -speed * ORIGINAL_HZ);
    if (this._inHat()) {
      this._noEvents = 17;
      this._enter('hatJump', this.scene.time.now);
      return;
    }
    this._sting(spill);
  }

  /**
   * Touched by what hurts (Jack's event outcomes 11 and 12, VA 0x12491 /
   * 0x125c1): a walking spike git, or its needles. The two trade speeds,
   * each then held to 2-4 px/tick across and 2-3 up or down — or, with no
   * speed, sent 2 apart. Out of the hat he then flies (vy -4, at least 2
   * across), loses up to eight timmies and cannot be hurt for 400 ticks;
   * in it the hat bounces, unless he was all but out of it.
   *
   * @param {{x: number, y: number, vx: number, vy: number}} from  px, px/tick
   * @returns {{vx: number, vy: number}|null} what `from` is left with, or
   *   null when he could not be hurt
   */
  hurt(from) {
    if (!this._canBeHit() || this._invuln > 0) return null;
    const body = this.body;
    const held = (v, away, lo, hi) => (v === 0 ? away * lo
      : Math.sign(v) * Phaser.Math.Clamp(Math.abs(v), lo, hi));
    const awayX = this.x < from.x ? -1 : 1;
    const awayY = this.y < from.y ? -1 : 1;
    const vx = held(from.vx, awayX, 2, 4);
    const vy = held(from.vy, awayY, 2, 3);
    const left = {
      vx: held(body.velocity.x / ORIGINAL_HZ, -awayX, 2, 4),
      vy: held(body.velocity.y / ORIGINAL_HZ, -awayY, 2, 3),
    };
    this._noEvents = 50;
    this._dropForHurt();
    body.y -= 0.5;
    if (this._inHat()) {
      this._noEvents = 17;
      body.setVelocity(vx * ORIGINAL_HZ, vy * ORIGINAL_HZ);
      if (this.state === 'hatOut' && this._animFrame >= 4) this._enter('stand', this.scene.time.now);
      else this._enter('hatJump', this.scene.time.now);
      return left;
    }
    body.setVelocity(vx * ORIGINAL_HZ, -4 * ORIGINAL_HZ);
    this._sting(8);
    return left;
  }

  /**
   * Caught by a blast at (x, y) — a bomb's or a stick's (VA 0x2bc86). It
   * pushes him by how far he is from it, each way along table 0x98c6c (11
   * px/tick under 16 px, 6 at 50, none from 76), halved — quartered in the
   * hat — and always up when he stands. Within 30 px of it, out of the hat,
   * he is hurt and loses four timmies.
   */
  blasted(x, y) {
    if (!this._canBeHit()) return;
    const inHat = this._inHat();
    if (!inHat && this._invuln > 0) return;
    const body = this.body;
    const push = (d) => {
      const a = Math.abs(d);
      const v = a < 16 ? 11 : a < 50 ? 11 - ((a - 16) / 34) * 5 : a < 76 ? 6 - ((a - 50) / 26) * 6 : 0;
      return (Math.sign(d) * v) / (inHat ? 4 : 2);
    };
    this._noEvents = 17;
    this._dropForHurt();
    const py = push(this.y - y);
    const vy = body.velocity.y / ORIGINAL_HZ + (body.blocked.down ? -Math.abs(py) : py);
    const vx = body.velocity.x / ORIGINAL_HZ + push(this.x - x);
    body.y -= 0.5;
    body.setVelocity(vx * ORIGINAL_HZ, vy * ORIGINAL_HZ);
    if (inHat) {
      this._enter('hatJump', this.scene.time.now);
      return;
    }
    if (Math.abs(this.x - x) < 30 && Math.abs(this.y - 21 - y) < 30) this._sting(4);
    else this._enter('fall', this.scene.time.now);
  }

  /**
   * BUT2 in the hat (VA 0x2486d): with room about him (0x60c25) the hat
   * hops, across too if an arrow is held; without, it pops out as from
   * under a block (0x2a199).
   */
  _hatHop(cursors, body, now) {
    const room = !this.headroom || this.headroom(this.x, body.top - 1, body.top);
    if (!room) {
      this._popHat(body, now);
      return;
    }
    if (cursors.right.isDown) body.setVelocityX(HAT_HOP.vx * ORIGINAL_HZ);
    else if (cursors.left.isDown) body.setVelocityX(-HAT_HOP.vx * ORIGINAL_HZ);
    body.y -= 0.5;
    body.setVelocityY(HAT_HOP.vy * ORIGINAL_HZ);
    this._enter('hatJump', now);
  }

  /** Out of the hat at -4, half gravity, width and height wobbling (0x2a199). */
  _popHat(body, now) {
    body.setVelocity(0, CRUSH.popHat * ORIGINAL_HZ);
    body.setGravityY(-this.scene.physics.world.gravity.y / 2);
    this._crush = { ...(this._crush || {}), w: 0, h: 0, vw: CRUSH.wobbleW, vh: CRUSH.wobbleH, ticks: 0 };
    this._enter('hatPop', now);
  }

  /** The hoover in his hands leaves them as a sprite of its own (0x28129). */
  _tossHoover(body) {
    if (!this.vac || !this.vac.visible) return;
    const img = addProp(this.scene, this.vac.x, this.vac.y, propKey(this.vac));
    setPropScale(img, JACK_SCALE).setFlipX(this.vac.flipX).setDepth(this.vac.depth);
    img.setOrigin(this.vac.originX, this.vac.originY);
    this._tossed.push({ img, vx: body.velocity.x / ORIGINAL_HZ, vy: HOOVER_TOSS.vy });
  }

  /** Thrown hoovers fall through everything until they leave the screen (0x617dc). */
  _tossTick(ticks) {
    const view = this.scene.cameras.main.worldView;
    this._tossed = this._tossed.filter((t) => {
      t.vy += HOOVER_TOSS.gravity * ticks;
      t.img.x += t.vx * ticks;
      t.img.y += t.vy * ticks;
      t.vx = Math.abs(t.vx) > HOOVER_TOSS.rest
        ? t.vx - Math.sign(t.vx) * HOOVER_TOSS.friction * ticks : 0;
      const b = t.img.getBounds();
      if (b.top > view.bottom || b.right < view.left || b.left > view.right) {
        t.img.destroy();
        return false;
      }
      return true;
    });
  }

  /** Whether anything may touch him now (player +0x15a, and what holds him). */
  _canBeHit() {
    if (this._noEvents > 0) return false;
    const spec = STATES[this.state] || STATES.stand;
    return !spec.crushed && !spec.caught && !spec.ladder;
  }

  /** In the hard hat — the game's +0x41 bit 0. */
  _inHat() {
    return ['hatIn', 'hat', 'hatWalk', 'hatOut', 'hatJump'].includes(this.state);
  }

  /** What he holds drops (VA 0x1e7d5). */
  _dropForHurt() {
    if (this.carried) {
      this.emit('putdown', { handle: this.carried, ...this._feetAhead() });
      this.carried = null;
    }
    this._jumpBoost = 0;
  }

  /** Into slot 73: his timmies spill, and for 400 ticks he cannot be hurt. */
  _sting(spill) {
    this._invuln = 400;
    this._enter('stung', this.scene.time.now);
    if (spill > 0) this.emit('spill', spill);
  }

  /**
   * One tick flying hurt, or of the hat bouncing (0x2b152 / 0x26539):
   * friction 2000 a tick across, the hat steered by the arrows as well; landing at 1.5 px/tick or more bounces
   * him back up — at an eighth of the speed, the hat at a quarter — and
   * slower lands him: on his feet, or in the hat.
   */
  _hurtTick(cursors, body, dt, now, onGround) {
    const ticks = dt * ORIGINAL_HZ;
    this._hurtTicks += ticks;
    if (this.state === 'hatJump') {
      // The hat is steered in the air with the arrows (0x26539), then the
      // same friction.
      this._steer(cursors, body, dt, PROFILES.slow);
    } else {
      let vx = body.velocity.x / ORIGINAL_HZ;
      vx = Math.abs(vx) > 399 / 65536 ? vx - Math.sign(vx) * (2000 / 65536) * ticks : 0;
      body.setVelocityX(vx * ORIGINAL_HZ);
    }
    if (!onGround) {
      // the collision zeroes vy on landing, so keep the speed it came down at
      this._hurtAir = true;
      this._hurtVy = body.velocity.y;
      return;
    }
    // On the floor: once he has been off it — or if the hit never lifted him.
    if (!this._hurtAir && this._hurtTicks < 4) return;
    const fell = Math.max(0, this._hurtVy) / ORIGINAL_HZ;
    this._hurtAir = false;
    this._hurtVy = 0;
    if (fell < 1.5) {
      this._enter(this.state === 'hatJump' ? 'hat' : 'land', now);
      return;
    }
    body.setVelocityY((-fell / (this.state === 'hatJump' ? 4 : 8)) * ORIGINAL_HZ);
  }

  /** True while he is in the stance that takes hold of what can be pushed. */
  get pushing() {
    return !!(STATES[this.state] && STATES[this.state].push);
  }

  /** One tick of pushing (0x2820b) or standing in the stance (0x28691). */
  _pushTick(cursors, body, dt, now, onGround, but2Pressed) {
    const across = cursors.left.isDown || cursors.right.isDown;
    if (!onGround) {
      this._enter('fall', now);
      return;
    }
    if (!cursors.up.isDown) {
      this._enter(across ? 'walk' : 'stand', now);
      return;
    }
    if (but2Pressed) {
      this._jump(now);
      return;
    }
    if (this.state === 'pushStand') {
      body.setVelocityX(0);
      if (across) this._enter('push', now);
      return;
    }
    const vx = body.velocity.x;
    if (across) {
      const dir = cursors.left.isDown ? -1 : 1;
      if (Math.sign(vx) === -dir && Math.abs(vx) > PUSH_SKID) {
        this._skidVx = vx;
        this._enter('skid', now);
        return;
      }
      this._steer(cursors, body, dt, PROFILES.push);
    } else if (Math.abs(vx) < SKID_STOP) {
      body.setVelocityX(0);
      this._enter('pushStand', now);
      return;
    } else {
      body.setVelocityX(vx - Math.sign(vx) * SKID_BRAKE * dt);
    }
    // His frame is where he is: (x >> 3) & 15, run backwards facing left.
    const f = (Math.floor(this.x) >> 3) & 15;
    this._animFrame = this._facingLeft ? 15 - f : f;
    this._showFrame(STATES.push);
  }

  /** The jump (0x22b91): -4.5 px/tick, more while BUT2 stays down. */
  _jump(now) {
    this.body.setVelocityY(JUMP);
    this._jumpBoost = JUMP_BOOST;
    this._jumpTicks = 0;
    this._enter('rise', now);
  }

  /** True while the hammer is out of the hat and in his hands. */
  /**
   * The level's start: with its rules, every Jack draws the hammer, or the
   * hoover, as he appears (load_level 0x1074b → 0x22fa5 / 0x24bb6) — only
   * at the level's load; nothing else in G.EXE reads these two bits.
   */
  drawAtStart(now) {
    if ((this._hand & HAND.startHammer) && !(this._hand & HAND.noHammer)) this._enter('hammerDraw', now);
    else if ((this._hand & HAND.startHoover) && !(this._hand & HAND.noHoover)) this._enter('hooverDraw', now);
  }

  get _armed() {
    return this._hammerOut;
  }

  /**
   * One tick of a windup. While the key is held the charge steps each time
   * the frame timer reaches a threshold, and the threshold grows by `grow`
   * after every step. Letting go strikes with whatever has built up.
   */
  _windup(w, cursors, body, ms, swingHeld, now) {
    body.setVelocityX(this._brake(body.velocity.x, ms / 1000));
    if (Phaser.Input.Keyboard.JustDown(cursors.left)) body.setVelocityX(body.velocity.x - WINDUP_NUDGE);
    if (Phaser.Input.Keyboard.JustDown(cursors.right)) body.setVelocityX(body.velocity.x + WINDUP_NUDGE);
    // Up and Down do nothing in a windup but spell combos (D+BUT2 for the
    // sledge): the game sees a press only on its tick, so one made here must
    // not wait in Phaser's latch and duck him into the hat once he stands.
    Phaser.Input.Keyboard.JustDown(cursors.up);
    Phaser.Input.Keyboard.JustDown(cursors.down);

    if (swingHeld) {
      this._chargeTicks += ms / TICK_MS;
      const threshold = w.first + this._chargeStep * w.grow;
      if (this._charge < w.max && this._chargeTicks >= threshold) {
        this._chargeTicks = 0;
        this._chargeStep += 1;
        this._charge += 1;
        this._animFrame = this._charge;
        this._showFrame(STATES[this.state]);
      }
      this._spendTrick(w, now);
      return;
    }

    const charge = this._charge;
    const { seq, impacts } = w.strike === 'strikeSide'
      ? SIDE_STRIKES(charge)
      : OVER_STRIKES[charge];
    this._enter(w.strike, now, { seq, impacts, charge });
    this._spendTrick(w, now);
  }

  /**
   * The armed flag, tested in both windups every tick (jack_windup_over
   * 0x23f0f, jack_windup_side 0x23a27): it is cleared whatever the hammer,
   * and for the sledge v3 (20) overhead or the apocalypse hammer (29)
   * sideways it sets the trick going. The scene does the rest.
   */
  _spendTrick(w, now) {
    if (!this.trickArmed) return;
    this.trickArmed = false;
    const over = w.strike === 'strikeOver';
    if (over && this.hammerStats.index === 20) {
      this._chargeTicks = 0;
      this._enter('sledgeTrick', now, { seq: SLEDGE_TRICK_SEQ, impacts: null, charge: 0 });
      this.emit('trick', 'sledge');
    } else if (!over && this.hammerStats.index === 29 && !this.hammerAway) {
      // drop_hammer, set_state, apocalypse_start (VA 0x23a27)
      this.loseHammer();
      this._enter('stand', now);
      this.emit('trick', 'apocalypse');
    }
  }

  /** touching_own_flag (VA 0x1f602): near the flag he flies home to. */
  atOwnFlag() {
    const flag = this.flag;
    return !!flag && Math.abs(this.x - flag.x) < FLAG_NEAR.r
      && Math.abs(this.y - FLAG_NEAR.up - flag.y) < FLAG_NEAR.r;
  }

  /**
   * hat_trick_armed taken (VA 0x247bc): the timmies he holds go up as
   * angels, and he flies to his flag as a flattened Jack does (0x2a2fe).
   * The scene flashes the palette and holds the camera where he was.
   */
  _hatToFlag(body, now) {
    this.emit('spill', 1e9);
    this.emit('hat_to_flag', { x: this.x, y: this.y });
    body.setVelocity(0, 0);
    body.setAllowGravity(false);
    body.checkCollision.none = true;
    this._crush = { ticks: 0, acc: 0, vx: 0, vy: 0 };
    this._enter('flyHome', now);
  }

  /** His hammer leaves his hands for the level (+0x9a = 1, VA 0x2806f drop_hammer). */
  loseHammer() {
    this.hammerAway = true;
    this._hammerOut = false;
    this._hammerHidden = true;
    if (this.hammer) this.hammer.setVisible(false);
  }

  /**
   * The ground pound (jack_ground_pound 0x2b3ac, docs/re/jack/keyboard.md):
   * he drops at 0x12000 a tick² — four times the usual pull — and still
   * steers (profile 2); the hammer's frame is that of the state, none.
   */
  _startPound(body, now) {
    this._poundSpeed = 0;
    body.setGravityY(this.scene.physics.world.gravity.y * 3);
    this._enter('pound', now);
  }

  /**
   * One tick of the drop. Landing he runs on (|vx| > 10000) or stands, the
   * screen shakes 10 ticks (request_shake 10) and he strikes from above
   * (jack_stomp_hits 0x2b315): the box `{-8, -6, 18, 7}` at 0xa0334 from
   * his feet, which the scene turns on the timmies, suckers and the bell
   * in it. Up at a ladder catches it as in the air (0x2b60c).
   */
  _poundTick(cursors, body, dt, now, onGround, drop) {
    if (!onGround) this._poundSpeed = Math.max(0, body.velocity.y / ORIGINAL_HZ);
    this._steer(cursors, body, dt, PROFILES.pound);
    if (cursors.up.isDown && this.ladder && this._regrab <= 0
        && Math.abs(body.velocity.x) < LADDER.grabSpeed && this.ladder.at(this.x, this.y)) {
      body.setGravityY(0);
      this._grabLadder(now);
      return;
    }
    if (!onGround) return;
    body.setGravityY(0);
    const running = Math.abs(body.velocity.x) > perS(10000);
    if (!running) body.setVelocityX(0);
    if (drop > 358) body.setVelocityX(0);
    const landing = running ? 'walk' : 'stand';
    this._enter(drop > 358 ? 'hardLand' : landing, now);
    if (this.isLocal) playSfx(SFX.STOMP);
    this.emit('stomp', {
      speed: this._poundSpeed,
      box: new Phaser.Geom.Rectangle(Math.round(this.x) - 8, Math.round(this.y) - 6, 18, 7),
    });
  }

  /** The swing's start: the charge at nothing, the windup's frames (0x23a27, 0x23f0f). */
  _startWindup(name, now) {
    this._charge = 0;
    this._chargeTicks = 0;
    this._chargeStep = 0;
    this._enter(name, now);
    this.emit('hammer_swing');
  }

  /**
   * The quick second blow (docs/re/logic/collapse.md, "The strike state's
   * exits"). The sideways strike (jack_strike 0x23cef) watches Jack's
   * sheet frame (JACKS.SPR 37-54, the list's index + 37): BUT2 pressed
   * while it is at most 53 and lower than last tick's — the swing coming
   * back up — goes straight into the sideways windup (0x23a27). The
   * overhead one (jack_swing_over 0x24174, frames 55-70 = index + 55)
   * takes BUT2 pressed with an arrow held (input_side_strike 0x210c0) from
   * frame 64 on, into the overhead windup (0x23f0f).
   */
  _quickSecondBlow(cursors, but2Pressed, now) {
    const side = this.state === 'strikeSide';
    if (!side && this.state !== 'strikeOver') return false;
    const idx = this._seq ? this._seq[Math.min(this._animFrame, this._seq.length - 1)] : 0;
    const frame = idx + (side ? 37 : 55);
    const last = this._lastStrikeFrame;
    this._lastStrikeFrame = frame;
    if (!but2Pressed) return false;
    const go = side
      ? frame <= 53 && frame < last
      : frame >= 64 && (cursors.left.isDown || cursors.right.isDown);
    if (!go) return false;
    this._startWindup(side ? 'windupSide' : 'windupOver', now);
    return true;
  }

  /** The braking a windup, a strike and the skid share: ∓5000 a tick. */
  _brake(vx, dt, rate = SKID_BRAKE) {
    if (Math.abs(vx) < SKID_STOP) return 0;
    return vx - Math.sign(vx) * rate * dt;
  }

  /**
   * Applies the direction keys the way the original does (VA 0x257c0):
   * build up at the profile's rate, push back at its turn rate when the key
   * is against the motion, and ease off by an eighth-of-a-quarter of the
   * excess when above the cap. Friction comes off on top, every tick, keys
   * or not (VA 0x22d31). Returns true while a key is held.
   * @param {Phaser.Types.Input.Keyboard.CursorKeys} cursors
   * @param {Phaser.Physics.Arcade.Body} body
   * @param {number} dt seconds
   * @param {{top: number, accel: number, turn: number}} profile px/s, px/s²
   */
  _steer(cursors, body, dt, profile) {
    let vx = body.velocity.x;
    const held = cursors.left.isDown || cursors.right.isDown;
    if (held) {
      const dir = cursors.left.isDown ? -1 : 1;
      this._facingLeft = dir < 0;
      if (Math.sign(vx) === -dir) {
        vx += dir * profile.turn * dt;
      } else if (Math.abs(vx) < profile.top) {
        vx = dir * Math.min(profile.top, Math.abs(vx) + profile.accel * dt);
      } else {
        vx -= (vx - dir * profile.top) * Math.min(1, EASE_INTO_TOP * dt * ORIGINAL_HZ);
      }
    }
    if (Math.abs(vx) <= AT_REST) vx = 0;
    else vx -= Math.sign(vx) * Math.min(Math.abs(vx), FRICTION * dt);
    body.setVelocityX(vx);
    return held;
  }

  /**
   * Switches state, restarting its animation. A strike brings its own
   * frame list (`seq`), the frames its blow lands on, and the charge.
   */
  _enter(name, now, strike = null) {
    if (this.state === name) return;
    const prev = this.state;
    this.state = name;
    if (this.isLocal && ENTER_SOUND[name] !== undefined) playSfx(ENTER_SOUND[name]);
    const spec = STATES[name] || STATES.stand;
    if (prev === 'pound') this.body.setGravityY(0);   // the drop's extra pull ends with it
    if (STATES[prev] && STATES[prev].ladder && !spec.ladder) this._offLadder();
    // In hand once it is out of the hat, until it goes back in — or into
    // the hat with the hoover's strip, or with him when he ducks.
    if (name === 'hammerStand' && (prev === 'hammerDraw' || prev === 'hooverStow')) this._hammerOut = true;
    if (name === 'hammerStow' || name === 'hooverDraw' || name === 'hatIn') this._hammerOut = false;
    // Putting down lets go at the end, with the object back at his feet.
    if (prev === 'putDown' && this.carried) {
      const handle = this.carried;
      this.carried = null;
      this.emit('putdown', { handle, ...this._feetAhead() });
    }
    this._seq = strike ? strike.seq : (spec.frames || null);
    this._impacts = strike ? strike.impacts : null;
    this._strikeCharge = strike ? strike.charge : 0;
    this._lastStrikeFrame = 0;
    this._animFrame = spec.startFrame || 0;
    this._animTimer = now;
    if (spec.hurt) {
      this._hurtTicks = 0;
      this._hurtAir = false;
      this._hurtVy = 0;
    }
    this._showFrame(spec);
  }

  /**
   * Steps the current animation, and ends the state when a one-shot
   * animation runs out. A strike announces its blow on the frames that
   * carry it — once each, which is what makes the force worth anything.
   */
  _advanceAnim(now) {
    // Consume the elapsed time rather than stepping one frame per tick:
    // a 22ms frame on a 60Hz display would otherwise take 33ms, and an
    // eighteen-frame strike would run half again as long as it should.
    let guard = 0;
    for (;;) {
      const spec = STATES[this.state] || STATES.stand;
      if (now - this._animTimer < spec.ms || guard > ANIM_CATCHUP_LIMIT) break;
      guard += 1;
      this._animTimer += spec.ms;
      this._animFrame += 1;
      // jack_walk: a step on frames 2 and 10 of the run (VA 0x239ea)
      if (this.state === 'walk' && this.isLocal && (this._animFrame === 2 || this._animFrame === 10)) playSfx(SFX.STEP);
      // jack_in_hat_moving: the hat scrapes along on frames 7 and 11 (VA 0x24afe)
      if (this.state === 'hatWalk' && this.isLocal && (this._animFrame === 7 || this._animFrame === 11)) playSfx(SFX.HAT_SCRAPE);

      if (this._animFrame >= this._length(spec)) {
        if (spec.loop) {
          this._animFrame = spec.startFrame || 0;
        } else if (spec.hold) {
          this._animFrame = this._length(spec) - 1;
        } else {
          this._enter(spec.next || 'stand', now);
          return;
        }
      }
      // sledge_v3_trick (0x2a4d8): the hammer is slammed down on the 8th tick
      if (this.state === 'sledgeTrick' && this._animFrame === SLEDGE_TRICK_SLAM_FRAME) {
        this.emit('sledge_slam');
      }
      if (this._impacts && this._impacts.includes(this._animFrame)) {
        this.emit('hammer_impact', {
          charge: this._strikeCharge,
          overhead: this.state === 'strikeOver',
        });
      }
    }
    this._showFrame(STATES[this.state] || STATES.stand);
  }

  /** Frames in the current state: its strike list, or its whole pose. */
  _length(spec) {
    if (spec.strip) return spec.strip.length;
    return this._seq ? this._seq.length : this._frameCount(spec.anim);
  }

  /** Use the standing pose on descent, including the slow start of a drop. */
  get visibleState() {
    if (this.state === 'fall' || (this.state === 'rise' && this.body.velocity.y > 0)) {
      return this._armed ? 'hammerStand' : 'stand';
    }
    return this.state;
  }

  /** Draws the current frame of a state's animation. */
  _showFrame(spec) {
    const poseState = this.visibleState;
    if (poseState !== this.state) {
      spec = STATES[poseState];
      this._show(spec.anim);
    } else if (spec.strip) {
      const [pose, at] = spec.strip[Math.min(this._animFrame, spec.strip.length - 1)];
      this._show(pose, at);
    } else {
      const total = this._frameCount(spec.anim);
      let i = spec.reverse ? total - 1 - this._animFrame : this._animFrame;
      if (this._seq) i = this._seq[Math.min(this._animFrame, this._seq.length - 1)];
      this._show(spec.anim, Phaser.Math.Clamp(i, 0, total - 1));
    }
    if (this.hammer) {
      const word = this._hammerFrame(spec);
      if (word !== null) {
        // The list's flag bits switch the hammer off and on, and stay
        // switched (VA 0x20905); ducking into the hat puts it away too
        // (slot 12, VA 0x20940).
        if (word & HAMMER_HIDE) this._hammerHidden = true;
        if (word & HAMMER_SHOW) this._hammerHidden = false;
        if (spec.slot === 12 && (word & HAMMER_FRAME) <= 15) this._hammerHidden = true;
        this._hammerKey = String(word & HAMMER_FRAME);
        // Away in the level (the sledge trick from its 8th tick), it is not
        // his to draw: slot 66 goes on to frames the sledge's sheet lacks.
        if (!this.hammerAway) this.hammer.setFrame(this._hammerKey);
      }
      this.hammer.setVisible(word !== null && !this._hammerHidden && !this.hammerAway);
    }
    if (this.vac) {
      // Slots without a hoover list put it away (VA 0x617c7); the rest
      // show it, with the same sticky switches as the hammer's list.
      const list = spec.slot !== undefined ? HOOVER_BY_SLOT[spec.slot] : null;
      if (!list || !list.length) {
        this._vacHidden = true;
        this._vacFrame = -1;
      } else {
        const word = list[Math.min(this._animFrame, list.length - 1)];
        if (word & HAMMER_HIDE) this._vacHidden = true;
        if (word & HAMMER_SHOW) this._vacHidden = false;
        this._vacFrame = this._vacHidden ? -1 : word & HAMMER_FRAME;
        this._vacKey = PROP_ANIMS.vac[word & HAMMER_FRAME];
        setPropFrame(this.vac, this._vacKey);
      }
      this.vac.setVisible(!this._vacHidden);
      // hoover_tick (VA 0x6166f, 0x6160d): its motor runs from the list's
      // show until its hide, and winds down after
      if (this.isLocal && !this._vacHidden && !this._vacHum?.active()) {
        this._vacHum = startLoop(SFX.HOOVER_ON);
      }
      if (this._vacHidden && this._vacHum) {
        this._vacHum.stop();
        this._vacHum = null;
        playSfx(SFX.HOOVER_OFF);
      }
    }
  }

  /** How many frames a pose has, 1 if it is missing. */
  _frameCount(pose) {
    const keys = this._frames[pose];
    return keys && keys.length ? keys.length : 1;
  }

  /**
   * Shows one frame of a pose.
   * @returns {boolean} false when the pose is not in the frame set
   */
  _show(pose, frame = 0) {
    const keys = this._frames[pose];
    if (!keys || !keys.length) return false;
    const key = keys[frame % keys.length];
    // Coming up out of the hat, he grows a frame at a time; the frame that
    // would put his head into something solid sends him back into the hat
    // (0x244c0 probes the rows above with the growing box, then 0x24727).
    if (this.state === 'hatOut' && this.headroom) {
      const h = this._frameHeight(key);
      if (h > this.body.height && !this.headroom(this.x, this.body.bottom - h, this.body.top)) {
        this._enter('hat', this.scene.time.now);
        if (this.isLocal) playSfx(SFX.HAT_BONK);
        return true;
      }
    }
    applyJackFrame(this.art, key);
    this._fitBody(key);
    return true;
  }

  /** A frame's height, as the sheet gives it. */
  _frameHeight(key) {
    const info = JACK_FRAME_INFO[key] || JACK_FRAME_INFO[`${this.art.texture.key}|${this.art.frame.name}`];
    return info ? info.h : FULL_HEIGHT;
  }

  /**
   * The box his walls are probed with. Standing it is 42 high (VA 0xa0260);
   * in the hard hat — going in, in it, coming out — every state first sets
   * it from the frame on show (probe_box_from_frame, VA 0x2def3): as tall
   * as the hat, 22 px, which is what lets him under what a timmy runs under.
   * His feet stay where they are.
   */
  _fitBody(key) {
    const h = this._inHatBox() ? Math.min(FULL_HEIGHT, this._frameHeight(key)) : FULL_HEIGHT;
    if (this.body.height === h) return;
    this.body.setSize(BODY_WIDTH, h, false);
    this.body.setOffset((PLAYER_WIDTH - BODY_WIDTH) / 2, FULL_HEIGHT - h);
  }

  /** The states whose wall box is the frame's (they call VA 0x2def3). */
  _inHatBox() {
    return ['hatIn', 'hat', 'hatWalk', 'hatOut', 'hatJump', 'hatPop'].includes(this.state);
  }

  resetBellHit() {
    this._bellHit = false;
  }

  get bellHit() {
    return this._bellHit;
  }

  set bellHit(v) {
    this._bellHit = v;
  }

  /** Also tears down the separate art image and its post-update hook. */
  destroy(fromScene) {
    this._vacHum?.stop();
    if (this.scene) {
      this.scene.events.off(Phaser.Scenes.Events.POST_UPDATE, this._syncArt);
    }
    if (this.art) {
      this.art.destroy();
      this.art = null;
    }
    if (this.vac) {
      this.vac.destroy();
      this.vac = null;
    }
    (this._tossed || []).forEach((t) => t.img.destroy());
    this._tossed = [];
    if (this.hammer) {
      this.hammer.destroy();
      this.hammer = null;
    }
    super.destroy(fromScene);
  }
}
