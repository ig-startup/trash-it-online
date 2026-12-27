// The browser title uses the current menu lettering as its fragments.
// docs/re/front/title.md: title_start_transition 0x13069.
export function startTransition(screen, launch) {
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    launch();
    return;
  }
  if (screen.inert) return;
  screen.inert = true;
  const title = screen.querySelector('h1');
  const bounds = title.getBoundingClientRect();
  const fragments = [];
  for (let col = 0; col < 12; col += 1) {
    const left = col * 100 / 12;
    const right = (col + 1) * 100 / 12;
    const mid = left + 100 / 24;
    for (const top of [true, false]) {
      const shard = title.cloneNode(true);
      shard.setAttribute('aria-hidden', 'true');
      Object.assign(shard.style, {
        position: 'fixed', left: `${bounds.left}px`, top: `${bounds.top}px`,
        margin: '0', width: `${bounds.width}px`, pointerEvents: 'none',
        clipPath: top
          ? `polygon(${left}% 0,${right}% 0,${mid}% 60%,${left}% 100%)`
          : `polygon(${right}% 0,${right}% 100%,${left}% 100%,${mid}% 60%)`,
        transformOrigin: `${mid}% 50%`,
      });
      screen.append(shard);
      fragments.push(shard);
      const dx = (col - 5.5) * 48;
      const dy = top ? -140 : 160;
      shard.animate([
        { transform: 'none', opacity: 1 },
        { transform: `translate(${dx}px,${dy}px) rotate(${dx / 5}deg)`, opacity: 0 },
      ], { duration: 420, easing: 'ease-out', fill: 'forwards' });
    }
  }
  title.style.visibility = 'hidden';
  screen.querySelector('article').animate([{ opacity: 1 }, { opacity: 0 }], {
    duration: 420, fill: 'forwards',
  }).finished.then(() => {
    fragments.forEach((shard) => shard.remove());
    if (screen.isConnected) launch();
  });
}
