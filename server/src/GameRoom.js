'use strict';

const { EVENTS } = require('../../shared/constants');
const BATTLES = require('../../shared/battles.json');

/** When one player is left to ring in a battle, his clock is cut to this (VA 0x1a7bd). */
const LAST_ONE_SECONDS = 60;

/**
 * GameRoom — full state machine: lobby → playing → ended.
 *
 * @param {{ code: string, mode: string, hostId: string, io: object }} opts
 *   io — Socket.io Server instance; used for io.to(code).emit(event, data)
 */
class GameRoom {
  constructor({ code, mode, hostId, io }) {
    this.code = code;
    this.mode = mode;
    this.hostId = hostId;
    this.io = io;

    /** @type {'lobby'|'playing'|'ended'} */
    this.state = 'lobby';

    /** @type {Map<string, object>} socketId → player */
    this.players = new Map();

    /** @type {Map<string, { hp: number }>} objectId → { hp } */
    this.objects = new Map();

    /** @type {NodeJS.Timeout|null} */
    this.timer = null;

    this.timeLeft = 0;

    /** Socket ids in the order they rang the bell this level. */
    this.rung = [];

    /** Who plays this level; null is everyone. A tie-break narrows it. */
    this.active = null;

    /**
     * A battle under way (mode 'battle', F.EXE VA 0x212d2): the set, how
     * far through it, and everyone's battle points.
     * @type {null|{set: number, levels: object[], index: number, points: Object<string, number>, tieBreak: boolean}}
     */
    this.battle = null;
    this.arcade = null;

    /** Called when the level ends by itself — the clock in a battle. */
    this.onLevelEnd = null;
  }

  // ---------------------------------------------------------------------------
  // Internal helpers
  // ---------------------------------------------------------------------------

  /** Broadcast an event to every socket in this room. */
  _emit(event, data) {
    this.io.to(this.code).emit(event, data);
  }

  /** Stop the interval timer if it's running. */
  _clearTimer() {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  // ---------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------

  /**
   * Start the game.
   * @param {object} levelData — level descriptor from tech-spec (or level id string for compat)
   * @param {string[]|null} [active] — who plays it; everyone when left out
   */
  startGame(levelData, active = null) {
    // 'ended' is allowed too: that is how the room moves on to the next level.
    if (this.state !== 'lobby' && this.state !== 'ended') return;
    this._clearTimer();

    // Support passing either a full levelData object or just an id
    if (typeof levelData === 'string') {
      // Minimal fallback: no destructibles, 180s timer
      levelData = { id: levelData, timeLimit: 180, destructibles: [] };
    }

    // Initialise object map: objectId → { hp }
    this.objects.clear();
    this.rubble = new Set();
    this.fuses = new Set();
    this.carriers = new Map();
    this.nextItemId = 0;
    this.devices = {
      cannon: levelData.cannons?.length || 0,
      sucker: levelData.suckers?.length || 0,
      seesaw: levelData.seesaws?.length || 0,
      teleporter: levelData.tellies?.length || 0,
    };
    this.carryable = new Set();
    for (const [kind, items] of Object.entries({
      lead: levelData.weights, ball: levelData.balls, sucker: levelData.suckers, dynamite: levelData.dynamite,
    })) {
      (items || []).forEach((item, index) => {
        if (kind !== 'dynamite' || item.lit_by === 'hammer') this.carryable.add(`${kind}:${index}`);
      });
    }
    this.dynamiteCount = levelData.dynamite?.length || 0;
    const destructibles = levelData.destructibles || [];
    for (const obj of destructibles) {
      // Blocks the original marks unbreakable are scenery and structure;
      // they are never destroyed, so the room does not track them.
      if (obj.solid) continue;
      const id = obj.id || `${obj.x}_${obj.y}`;
      this.objects.set(id, { hp: obj.hp });
    }

    this.levelId = levelData.id || null;
    this.timeLeft = levelData.timeLimit || 180;
    this.rung = [];
    this.active = active ? new Set(active) : null;
    this.state = 'playing';

    if (this.arcade) {
      this.arcade.started = Date.now();
      this.timer = setInterval(() => {
        const tenths = this.arcadeTime();
        this._emit(EVENTS.TIMER_TICK, { tenths });
        if (tenths >= 36000) {
          this._endLevel(true);
          this.onLevelEnd?.();
        }
      }, 100);
      return;
    }
    // Tick every second
    this.timer = setInterval(() => {
      this.timeLeft--;
      this._emit(EVENTS.TIMER_TICK, { timeLeft: this.timeLeft });

      if (this.timeLeft <= 0) {
        this._clearTimer();
        if (this.battle) {
          // Out of time in a battle: those who rang are placed, the rest
          // score nothing, and the set goes on (F.EXE awards whatever the
          // level's state, VA 0x212d2).
          this._endLevel(true);
          if (this.onLevelEnd) this.onLevelEnd();
          return;
        }
        this.state = 'ended';
        this._emit(EVENTS.LEVEL_FAILED, { reason: 'timeout' });
      }
    }, 1000);
  }

  /**
   * A player rang the bell. In the original the bell takes one ring per
   * player (G.EXE sets its count to player_count, VA 0x212d4): whoever
   * rings is out of the level, and the level is won when everyone has
   * (bell_touch_tick, VA 0x34114). The order of the rings is kept — it
   * is the battle's placing.
   * @param {string} socketId — the player who rang
   * @returns {boolean} true when this ring finished the level
   */
  handleBellHit(socketId, position) {
    if (this.state !== 'playing' || this.rung.includes(socketId)) return false;
    if (!this.players.has(socketId)) return false;
    if (this.active && !this.active.has(socketId)) return false;

    this.carriers.forEach((owner, id) => {
      if (owner === socketId) this.carriers.delete(id);
    });
    this.rung.push(socketId);
    const event = { playerId: socketId, place: this.rung.length };
    if (Number.isFinite(position?.x) && Number.isFinite(position?.y)) {
      event.x = position.x;
      event.y = position.y;
    }
    this._emit(EVENTS.PLAYER_RANG, event);
    // In a battle the last one left to ring has a minute at most.
    if (this.battle && this._waiting().length === 1 && this.timeLeft > LAST_ONE_SECONDS) {
      this.timeLeft = LAST_ONE_SECONDS;
      this._emit(EVENTS.TIMER_TICK, { timeLeft: this.timeLeft });
    }
    return this.finishIfAllRang();
  }

  /** Players still here who are playing this level and have not rung. */
  _waiting() {
    return [...this.players.keys()]
      .filter((id) => (!this.active || this.active.has(id)) && !this.rung.includes(id));
  }

  /**
   * Ends the level once every player still here has rung — also after
   * someone leaves, who may have been the last one it waited for.
   * @returns {boolean} true when it ended the level
   */
  finishIfAllRang() {
    if (this.state !== 'playing' || this.rung.length === 0) return false;
    if (this._waiting().length > 0) return false;
    this._endLevel(false);
    return true;
  }

  /** The level is over: in a battle, the places score (F.EXE VA 0x13fa1). */
  _endLevel(timeout) {
    this._clearTimer();
    this.state = 'ended';
    const places = [...this.rung];
    if (this.arcade) {
      const a = this.arcade;
      const time = timeout ? null : this.arcadeTime();
      a.times.push({ id: a.players[a.current], time });
      this._emit(EVENTS.LEVEL_COMPLETE, { arcade: { times: a.times, time } });
      return;
    }
    if (!this.battle) {
      this._emit(EVENTS.LEVEL_COMPLETE, { winnerId: null, places });
      return;
    }
    const b = this.battle;
    const table = BATTLES.points[String(Math.min(4, Math.max(2, b.roster)))];
    const award = {};
    places.forEach((id, i) => {
      award[id] = table[i] || 0;
      b.points[id] = (b.points[id] || 0) + award[id];
    });
    this._emit(EVENTS.LEVEL_COMPLETE, {
      winnerId: null, places, award, points: { ...b.points }, timeout,
      battle: { level: b.index + 1, of: b.levels.length, tieBreak: b.tieBreak },
    });
  }

  /** Each connected player takes one turn on the chosen arcade level. */
  startArcade(row) {
    const index = Number.isInteger(row) && BATTLES.arcade[row] ? row : 0;
    this.arcade = { entry: BATTLES.arcade[index], players: [...this.players.keys()], current: 0, times: [] };
    return this.arcadeStep();
  }

  arcadeTime() {
    return Math.min(36000, Math.max(0, Math.floor((Date.now() - this.arcade.started) / 100)));
  }

  arcadeStep() {
    const a = this.arcade;
    while (a.current < a.players.length && !this.players.has(a.players[a.current])) a.current += 1;
    if (a.current === a.players.length) return { over: true, times: a.times };
    const times = a.times.map((item) => item.time).filter((time) => time !== null);
    return {
      level: a.entry.level, active: [a.players[a.current]],
      arcade: { entry: a.entry, teams: a.players.length, current: a.current,
        best: times.length ? Math.min(...times) : null },
    };
  }

  /**
   * Begin a battle on one of the original's sets.
   * @param {number} setIndex 0..4
   * @returns {{levelId: string, hammer: number}} its first level
   */
  startBattle(setIndex) {
    const set = Math.max(0, Math.min(BATTLES.sets.length - 1, Number(setIndex) || 0));
    const points = {};
    for (const id of this.players.keys()) points[id] = 0;
    this.battle = {
      set, levels: BATTLES.sets[set], index: 0, points, tieBreak: false,
      roster: this.players.size,
    };
    return { ...this.battle.levels[0], active: null };
  }

  /**
   * What follows a battle level (F.EXE VA 0x13e80): the next of the set;
   * after the last, the winner — or, if the top is shared, a tie-break on
   * the level just played for those sharing it, everyone with hammer 36,
   * the guitar.
   * @returns {{levelId: string, hammer: number, active: string[]|null}|{over: true, winners: string[], points: object}}
   */
  nextBattleStep() {
    const b = this.battle;
    b.index += 1;
    if (b.index < b.levels.length) {
      const next = b.levels[b.index];
      return { level: next.level, hammer: next.hammer, active: b.tieBreak ? [...this.active] : null };
    }
    const here = Object.keys(b.points).filter((id) => this.players.has(id));
    const top = Math.max(...here.map((id) => b.points[id]));
    const winners = here.filter((id) => b.points[id] === top);
    if (winners.length > 1) {
      const last = b.levels[b.levels.length - 1];
      b.levels = [{ level: last.level, hammer: BATTLES.tieBreakHammer }];
      b.index = 0;
      b.tieBreak = true;
      return { level: last.level, hammer: BATTLES.tieBreakHammer, active: winners };
    }
    this.battle = null;
    return { over: true, winners, points: { ...b.points } };
  }

  /**
   * Time onto the level's clock — a bonus clock taken (the original adds
   * 25 seconds, VA 0x12096). Everyone sees the new time at once.
   * @param {number} seconds
   */
  addTime(seconds) {
    if (this.state !== 'playing' || this.arcade) return;
    const add = Math.max(0, Math.min(600, Math.floor(Number(seconds) || 0)));
    if (!add) return;
    this.timeLeft += add;
    this._emit(EVENTS.TIMER_TICK, { timeLeft: this.timeLeft });
  }

  /**
   * Handle a destructible object being hit.
   * @param {string} socketId
   * @param {string} objectId
   */
  handleObjectHit(socketId, objectId, force = 1, mask) {
    if (!this._canInteract(socketId) || !Number.isFinite(force) || force <= 0) return;

    const obj = this.objects.get(objectId);
    if (!obj) return;

    // A blow is worth its force against the block's hit points, which
    // come from the original's own table. The client works out which
    // blocks a swing reaches and how the force carries down through
    // their supports, and reports each one it hit with the force it
    // applied; the arithmetic here is the same, from the same hit
    // points, so both sides destroy the same blocks.
    obj.hp -= force;

    if (obj.hp <= 0) {
      this.objects.delete(objectId);
      this.rubble.add(objectId);
      const event = { objectId };
      if (Number.isInteger(mask) && mask >= 0 && mask <= 0x7ffff) event.mask = mask;
      this._emit(EVENTS.OBJECT_DESTROYED, event);
    } else {
      this._emit(EVENTS.OBJECT_DAMAGED, { objectId, hp: obj.hp });
    }
  }

  _canInteract(socketId) {
    return this.state === 'playing' && this.players.has(socketId)
      && (!this.active || this.active.has(socketId)) && !this.rung.includes(socketId);
  }

  lightDynamite(socketId, index) {
    if (!this._canInteract(socketId) || !Number.isInteger(index)
        || index < 0 || index >= this.dynamiteCount || this.fuses.has(index)) return;
    this.fuses.add(index);
    this._emit(EVENTS.DYNAMITE_LIT, { index, playerId: socketId });
  }

  clearRubble(socketId, objectId) {
    if (!this._canInteract(socketId) || !this.rubble.delete(objectId)) return;
    this._emit(EVENTS.RUBBLE_CLEARED, { objectId, playerId: socketId });
  }

  device(playerId, { kind, index, action, x, y, speed, end }) {
    if (!this._canInteract(playerId) || !Number.isInteger(index)
        || index < 0 || !(index < this.devices[kind])) return;
    if (kind === 'cannon' && action === 'push') {
      if (![x, y, speed].every(Number.isFinite) || Math.abs(speed) > 24) return;
    } else if (kind === 'seesaw' && action === 'tip') {
      if (![0, 1].includes(end) || !Number.isFinite(speed) || speed < 0 || speed > 24) return;
    } else if (kind === 'teleporter' && action === 'send') {
      // The receiving client observes the passenger through player updates.
    } else if (!['cannon', 'sucker'].includes(kind) || action !== 'hit') return;
    this._emit(EVENTS.DEVICE, { playerId, kind, index, action, x, y, speed, end });
  }

  _itemLeader() {
    if (!this.active || this.active.has(this.hostId)) return this.hostId;
    return [...this.active].find((id) => this.players.has(id));
  }

  spawnItem(playerId, { kind, x, y, vx, vy }) {
    if (!this._canInteract(playerId) || !['ball', 'timmy'].includes(kind)) return;
    if (kind === 'ball' && playerId !== this._itemLeader()) return;
    if (![x, y, vx, vy].every(Number.isFinite)) return;
    const id = 'spawn:' + this.nextItemId++;
    this.carryable.add(id);
    this._emit(EVENTS.ITEM_SPAWN, { id, kind, x, y, vx, vy });
  }

  moveItems(playerId, items) {
    if (this.state !== 'playing' || playerId !== this._itemLeader() || !Array.isArray(items)) return;
    const updates = [];
    for (const item of items.slice(0, 256)) {
      if (!this.carryable.has(item?.id) || this.carriers.has(item.id)) continue;
      const { id, x, y, vx, vy, flying, removed } = item;
      if (removed === true && id.startsWith('spawn:')) {
        this.carryable.delete(id);
        updates.push({ id, removed });
      } else if ([x, y, vx, vy].every(Number.isFinite) && typeof flying === 'boolean') {
        updates.push({ id, x, y, vx, vy, flying });
      }
    }
    if (updates.length) this._emit(EVENTS.ITEM_MOVE, { playerId, items: updates });
  }

  carry(playerId, { id, action, x, y, vx = 0, vy = 0 }) {
    if (!this._canInteract(playerId) || !this.carryable.has(id)) return;
    if (![x, y, vx, vy].every(Number.isFinite)) return;
    const owner = this.carriers.get(id);
    if (action === 'pick') {
      if (owner || [...this.carriers.values()].includes(playerId)) return;
      this.carriers.set(id, playerId);
    } else if (action === 'release' && owner === playerId) {
      this.carriers.delete(id);
    } else return;
    this._emit(EVENTS.CARRY, { playerId, id, action, x, y, vx, vy });
  }

  /**
   * Add a player to the room.
   * @param {object} player
   */
  addPlayer(player) {
    this.players.set(player.id, player);
  }

  /**
   * Remove a player from the room.
   * @param {string} socketId
   */
  removePlayer(socketId) {
    this.players.delete(socketId);
    this.carriers?.forEach((owner, id) => {
      if (owner === socketId) this.carriers.delete(id);
    });
  }
}

module.exports = GameRoom;
