// docs/re/formats/j.md: demo_next_word 0x17976, one word per 60 Hz tick.
const tick = 1000 / 60;
const keys = ['left', 'right', 'up', 'down', 'but1', 'but2'];
const clamp = (n, limit) => Math.min(limit, Math.max(-limit, n));
const centre = (n) => Math.sign(n) * Math.max(0, Math.abs(n) - 32);

export default class Playback {
  constructor(players) {
    this.tracks = players.map(({ runs }) => ({ runs, index: 0, left: 0, x: 0, y: 0 }));
    this.acc = 0;
  }

  advance(delta, jacks, step) {
    this.acc += Math.min(delta, 100);
    while (this.acc >= tick) {
      this.acc -= tick;
      for (const [i, track] of this.tracks.entries()) {
        if (!track.left) {
          const run = track.runs[track.index++];
          if (!run) return false;
          [track.left, track.word] = run;
        }
        track.left -= 1;
        const { player, pad } = jacks[i];
        let word = track.word;
        if (word & 0x200) {
          const dx = Number(!!(word & 2)) - Number(!!(word & 1));
          const dy = Number(!!(word & 8)) - Number(!!(word & 4));
          track.x = clamp(track.x + dx * 32, 400);
          track.y = clamp(track.y + dy * 32, 200);
          word &= ~15;
        } else {
          track.x = centre(track.x);
          track.y = centre(track.y);
        }
        // Pad mode 6. The hammer buttons are separate from jump.
        const side = !!(word & 0x80);
        const over = !!(word & 0x40);
        if (player._armed && (side || over)) {
          word |= 0x20;
          if (over && !(word & 3)) word |= player.facingLeft ? 1 : 2;
          if (side) word &= ~3;
        } else if (side) word |= 0x10;
        else if (over) word |= 8;
        keys.forEach((key, bit) => {
          const down = !!(word & (1 << bit));
          const button = pad[key];
          if (down && !button.isDown) button._justDown = true;
          button.isDown = down;
        });
      }
      step();
    }
    return true;
  }
}
