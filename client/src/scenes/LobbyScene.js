import Phaser from 'phaser';
import SocketManager from '../network/SocketManager.js';
import { missionText } from '../battle/LocalArcade';
import BATTLES from '../../../shared/battles.json';
import { EVENTS } from '../../../shared/constants.mjs';
import { roomScreen } from '../ui/roomScreen';

export default class LobbyScene extends Phaser.Scene {
  constructor() {
    super({ key: 'LobbyScene' });
  }

  init(data) {
    this._players = [...data.players];
    this._mode = data.mode;
    this._hostId = data.hostId;
    this._roomCode = data.roomCode;
    this._battleSet = 0;
    this._arcadeRow = data.arcadeRow || 0;
  }

  create() {
    const sm = SocketManager.getInstance();
    const screen = roomScreen(this, `
      <article class="lobby">
        <h1>TRASH IT <span>ONLINE</span></h1>
        <section>
          <h2></h2>
          <div class="code">
            Код комнаты <strong></strong>
            <button class="copy">Скопировать</button>
          </div>
          <ol aria-label="Игроки"></ol>
          <button class="set"></button>
          <p class="status" role="status"></p>
          <footer>
            <button class="leave">Выйти</button>
            <button class="ready"></button>
            <button class="primary start">Начать игру</button>
          </footer>
        </section>
      </article>
    `);
    screen.querySelector('h2').textContent = ({ battle: 'Битва', arcade: 'Аркада', coop: 'Кооп' })[this._mode];
    screen.querySelector('strong').textContent = this._roomCode;
    const copy = screen.querySelector('.copy');
    copy.onclick = async () => {
      try {
        await navigator.clipboard.writeText(this._roomCode);
        copy.textContent = 'Скопировано';
      } catch {
        copy.textContent = 'Выделите код вручную';
      }
    };
    this._list = screen.querySelector('ol');
    this._status = screen.querySelector('.status');
    this._ready = screen.querySelector('.ready');
    this._start = screen.querySelector('.start');
    this._set = screen.querySelector('.set');
    this._set.onclick = () => {
      if (this._mode === 'arcade') this._arcadeRow = (this._arcadeRow + 1) % BATTLES.arcade.length;
      else this._battleSet = (this._battleSet + 1) % BATTLES.sets.length;
      this._render();
    };
    this._ready.onclick = () => {
      const me = this._players.find((p) => p.id === sm.playerId);
      this._ready.disabled = true;
      sm.emit(EVENTS.PLAYER_READY, { ready: !me.ready });
    };
    this._start.onclick = () => {
      this._start.disabled = true;
      sm.emit(EVENTS.START_GAME, { set: this._battleSet, row: this._arcadeRow });
    };
    screen.querySelector('.leave').onclick = () => this.scene.start('MenuScene');
    const listeners = {
      [EVENTS.PLAYER_JOINED]: ({ player }) => {
        if (!this._players.some((p) => p.id === player.id)) this._players.push(player);
        this._render();
      },
      [EVENTS.PLAYER_LEFT]: ({ playerId, hostId }) => {
        this._players = this._players.filter((p) => p.id !== playerId);
        this._hostId = hostId || this._hostId;
        this._render();
      },
      [EVENTS.PLAYER_READY_CHANGED]: ({ playerId, ready }) => {
        const player = this._players.find((p) => p.id === playerId);
        if (player) player.ready = ready;
        if (playerId === sm.playerId) this._ready.disabled = false;
        this._render();
      },
      [EVENTS.GAME_STARTED]: (data) => {
        this.scene.start('GameScene', {
          levelId: data.levelId,
          active: data.active || null,
          battle: data.battle || null,
          arcade: data.arcade || null,
          players: this._players,
          mode: this._mode,
          hostId: this._hostId,
          roomCode: this._roomCode,
          myPlayerId: sm.playerId,
        });
      },
      disconnect: () => this.scene.start('MenuScene', { message: 'Связь с сервером прервалась' }),
    };
    Object.entries(listeners).forEach(([event, handler]) => sm.on(event, handler));
    this.events.once('shutdown', () => {
      Object.entries(listeners).forEach(([event, handler]) => sm.off(event, handler));
    });
    this._render();
  }

  _render() {
    const sm = SocketManager.getInstance();
    sm.isHost = sm.playerId === this._hostId;
    const me = this._players.find((p) => p.id === sm.playerId);
    this._list.replaceChildren();
    this._players.forEach((player) => {
      const row = document.createElement('li');
      const color = document.createElement('i');
      color.style.backgroundColor = player.color;
      const name = document.createElement('span');
      name.textContent = player.name;
      if (player.id === this._hostId) name.textContent += ' · Ведущий';
      if (player === me) name.textContent += ' · Вы';
      const status = document.createElement(player.ready ? 'b' : 'small');
      status.textContent = player.ready ? 'Готов' : 'Не готов';
      row.append(color, name, status);
      this._list.append(row);
    });
    this._ready.textContent = me.ready ? 'Отменить готовность' : 'Готов';
    this._ready.setAttribute('aria-pressed', me.ready);
    const allReady = this._players.every((p) => p.ready);
    this._start.hidden = !sm.isHost;
    this._start.disabled = !allReady;
    this._set.hidden = !sm.isHost || !['arcade', 'battle'].includes(this._mode);
    this._set.textContent = `Набор ${this._battleSet + 1} из ${BATTLES.sets.length} · ${BATTLES.sets[this._battleSet].length} ур.`;
    if (this._mode === 'arcade') {
      const entry = BATTLES.arcade[this._arcadeRow];
      this._set.textContent = `${entry.level.slice(6)} · ${missionText(entry.mission)}`;
    }
    this._status.textContent = this._players.length === 1 ? 'Отправьте код друзьям, чтобы они присоединились'
      : !allReady ? 'Ждём готовности игроков'
        : sm.isHost ? 'Все готовы' : 'Ждём запуска игры';
  }
}
