// docs/re/front/title.md — movie_select 0x1ae0c, order 0x892d0.
const films = [
  'slc', 'bic', 'bec', 'voc', 'wac', 'spc', 'pdc', 'fuc', 'sbc', 'apc',
  'gameover', 'inter1', 'inter2', 'inter6', 'end', 'dra', 'bfh', 'qua',
  'gal', 'moo', 'inter3', 'inter4', 'lab', 'front', 'inter5',
];

const names = [
  'Кувалда III', 'Био III', 'Молот III', 'Вулкан III', 'Боевой молот III',
  'Шипы III', 'Сваебой III', 'Будущее III', 'Разделитель III', 'Апокалипсис III',
  'Конец игры', 'Мир 1', 'Мир 2', 'Мир 6', 'Финал', 'Дракон', 'BFH',
  'Quality', 'Галактический молот', 'Moola', 'Мир 3', 'Мир 4', 'Лаборатория',
  'Заставка', 'Стартовая площадка',
];

export function playFilm(scene, name, done) {
  const video = document.createElement('video');
  video.className = 'game-film';
  video.playsInline = true;
  const cleanup = () => {
    ended = true;
    video.pause();
    video.remove();
    window.removeEventListener('keydown', finish);
    scene.events.off('shutdown', cleanup);
  };
  let ended = false;
  function finish() {
    if (ended) return;
    ended = true;
    cleanup();
    done(!video.error && video.readyState > 0);
  }
  scene.events.once('shutdown', cleanup);
  video.onended = finish;
  video.onerror = finish;
  video.onclick = finish;
  video.onplaying = () => {
    video.hidden = false;
    window.addEventListener('keydown', finish);
  };
  video.hidden = true;
  document.body.append(video);
  video.src = `/films/${name.toLowerCase()}.webm`;
  video.play().catch(finish);
}

export function installFilmSelector(scene) {
  const held = new Set();
  let timer;
  let index = 0;
  let dialog;
  const choose = () => {
    dialog = document.createElement('dialog');
    dialog.className = 'film-selector';
    dialog.innerHTML = '<h2>Ролики</h2><p></p><button>Смотреть</button><button>Назад</button>';
    const label = dialog.querySelector('p');
    const [watch, back] = dialog.querySelectorAll('button');
    const show = () => { label.textContent = names[index]; };
    show();
    watch.onclick = () => {
      dialog.close();
      playFilm(scene, films[index], (played) => {
        if (!played) label.textContent = 'Ролик недоступен';
        dialog.showModal();
      });
    };
    back.onclick = () => dialog.close();
    dialog.onkeydown = (event) => {
      if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
        index = (index + (event.key === 'ArrowLeft' ? -1 : 1) + films.length) % films.length;
        show();
      }
    };
    document.body.append(dialog);
    dialog.showModal();
  };
  const down = (event) => {
    if (event.repeat || dialog?.open || event.target.matches?.('input, select')) return;
    held.add(event.key);
    if (held.size === 2 && held.has('ArrowUp') && held.has('Escape')) {
      timer = setTimeout(() => {
        if (dialog) dialog.showModal();
        else choose();
      }, 250 * 1000 / 60);
    }
  };
  const up = (event) => {
    held.delete(event.key);
    clearTimeout(timer);
  };
  window.addEventListener('keydown', down);
  window.addEventListener('keyup', up);
  scene.events.once('shutdown', () => {
    clearTimeout(timer);
    dialog?.remove();
    window.removeEventListener('keydown', down);
    window.removeEventListener('keyup', up);
  });
}
