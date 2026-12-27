import { readSlot, saveStory } from '../story/saves';
import './roomScreen.css';

export function storySlots(scene, story, done) {
  const dialog = document.createElement('dialog');
  dialog.className = 'story-slots';
  dialog.innerHTML = `
    <h2>${story ? 'Сохранить игру' : 'Загрузить игру'}</h2>
    <div></div>
    <p role="status"></p>
    <button class="cancel">${story ? 'Продолжить без сохранения' : 'Назад'}</button>
  `;
  const list = dialog.querySelector('div');
  const status = dialog.querySelector('p');
  let selected = null;
  const close = () => dialog.close();
  const cleanup = () => dialog.remove();
  scene.events.once('shutdown', cleanup);
  dialog.addEventListener('close', () => {
    cleanup();
    scene.events.off('shutdown', cleanup);
    done(selected);
  });
  dialog.querySelector('.cancel').onclick = close;
  try {
    for (let slot = 1; slot <= 6; slot += 1) {
      const data = readSlot(slot);
      const button = document.createElement('button');
      const label = data ? data.name : 'Свободно';
      button.textContent = `${slot}. ${label}${data && !data.invalid ? ` · ${data.timmies} очков Тимми` : ''}`;
      button.disabled = !story && (!data || data.invalid);
      button.onclick = () => {
        if (story) {
          try {
            if (readSlot(slot) && !window.confirm(`Перезаписать сохранение в ячейке ${slot}?`)) return;
            saveStory(slot, story);
          } catch {
            status.textContent = 'Не удалось сохранить игру в браузере';
            return;
          }
        }
        selected = story ? slot : data;
        close();
      };
      list.append(button);
    }
  } catch {
    status.textContent = 'Хранилище браузера недоступно';
  }
  document.body.append(dialog);
  dialog.showModal();
}
