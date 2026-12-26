import './roomScreen.css';

// Keep the form in the DOM for normal keyboard focus, paste and mobile input.
export function roomScreen(scene, content) {
  const screen = document.createElement('main');
  screen.className = 'room-screen';
  screen.innerHTML = content;
  document.body.append(screen);
  scene.events.once('shutdown', () => screen.remove());
  return screen;
}
