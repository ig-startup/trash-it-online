import { musicSetting, setMusicSetting } from '../audio/music';
import { storySlots } from '../ui/storySlots';
import { DEMO_LEVELS } from '../levels';
import { installFilmSelector, playFilm } from '../ui/films';
import { startTransition } from '../ui/title';
import { roomScreen } from '../ui/roomScreen';
import { QUALITY_LEVELS, quality, setQuality } from '../display';
import Phaser from 'phaser';
import SocketManager from '../network/SocketManager.js';
import { PLAYER_COLORS } from '../../../shared/constants.mjs';
import BATTLES from '../../../shared/battles.json';
import LocalBattle from '../battle/LocalBattle';
import LocalArcade, { ARCADE, missionText } from '../battle/LocalArcade';

const EVENTS = {
  CREATE_ROOM: 'create_room',
  JOIN_ROOM: 'join_room',
  ROOM_CREATED: 'room_created',
  ROOM_JOINED: 'room_joined',
  JOIN_ERROR: 'join_error',
};

/**
 * MenuScene — main menu screen.
 * Allows the player to choose a game mode (coop / battle),
 * enter a player name, create or join a room.
 */
export default class MenuScene extends Phaser.Scene {
  constructor() {
    super({ key: 'MenuScene' });

    this._selectedMode = 'coop';
    this._localCount = 2;
    this._battleSet = 0;
    this._playerName = 'Player';
    this._roomCode = '';

    this._arcadeRow = 0;
    this._arcadeTeams = 2;

  }

  create(data) {
    const sm = SocketManager.getInstance();
    if (sm.roomCode) {
      sm.socket.disconnect();
      sm.roomCode = null;
      sm.playerId = null;
      sm.isHost = false;
    }
    sm.connect();
    const screen = roomScreen(this, `
      <article>
        <h1>TRASH IT <span>ONLINE</span></h1>
        <nav aria-label="Режим игры">
          <button data-mode="story">Сюжет</button>
          <button data-mode="coop">Кооп</button>
          <button data-mode="battle">Битва</button>
          <button data-mode="arcade">Аркада</button>
        </nav>
        <div class="panels">
          <section class="local">
            <h2>За одним компьютером</h2>
            <span class="count-label"></span>
            <div class="choices">
              <button>1</button><button>2</button><button>3</button><button>4</button>
            </div>
            <div class="options">
              <button data-option="story"></button>
              <button data-option="story" class="load">Загрузить игру</button>
              <button data-option="battle"></button>
              <button data-option="arcade"></button>
              <button data-option="arcade"></button>
            </div>
            <button class="primary play">Играть</button>
            <button class="keys">Управление</button>
          </section>
          <section>
            <form>
              <h2>По сети</h2>
              <label>Имя игрока<input name="player" maxlength="16" autocomplete="nickname"></label>
              <button class="primary create" type="button">Создать комнату</button>
              <label for="room-code">Код комнаты</label>
              <div class="join">
                <input id="room-code" name="code" maxlength="4" autocomplete="off" spellcheck="false">
                <button>Войти по коду</button>
              </div>
            </form>
          </section>
        </div>
        <p class="message" role="status"></p>
        <footer>
          <label class="quality">Графика
            <select name="quality">
              <option value="auto">Авто</option>
              ${QUALITY_LEVELS.map((level) => `<option value="${level}">×${level}</option>`).join('')}
            </select>
          </label>
          <label class="quality">Музыка
            <select name="music">
              <option value="1">Выкл.</option>
              <option value="3">Тихо</option>
              <option value="2">Средне</option>
              <option value="0">Громко</option>
            </select>
          </label>
          <p class="build">build ${__BUILD_STAMP__}</p>
        </footer>
      </article>
    `);
    const demos = ['2D', '3D', '4D', '0D', '1D'].map((id) => `level_${id}`)
      .filter((id) => DEMO_LEVELS.includes(id));
    if (demos.length) {
      let timer;
      const reset = () => {
        clearTimeout(timer);
        timer = setTimeout(() => {
          if (sm.roomCode || screen.contains(document.activeElement)) return;
          const index = this._demoIndex || 0;
          this._demoIndex = (index + 1) % demos.length;
          this.scene.start('GameScene', { local: true, demo: true, levelId: demos[index] });
        }, 30000);
      };
      const events = ['keydown', 'pointerdown', 'pointermove'];
      events.forEach((name) => window.addEventListener(name, reset));
      this.events.once('shutdown', () => {
        clearTimeout(timer);
        events.forEach((name) => window.removeEventListener(name, reset));
      });
      reset();
    }
    installFilmSelector(this);
    if (!this._introSeen) {
      this._introSeen = true;
      const intros = ['gt', 'arcalogo', 'front'];
      const next = () => {
        if (intros.length) playFilm(this, intros.shift(), next);
      };
      next();
    }
    this._errorText = screen.querySelector('.message');
    this._errorText.textContent = data?.message || '';
    const form = screen.querySelector('form');
    this._createButton = form.querySelector('.create');
    const name = form.elements.player;
    const code = form.elements.code;
    name.value = this._playerName;
    code.value = this._roomCode;
    this._modeButtons = screen.querySelectorAll('[data-mode]');
    this._countButtons = screen.querySelectorAll('.choices button');
    this._modeButtons.forEach((button) => {
      button.onclick = () => {
        this._selectedMode = button.dataset.mode;
        this._errorText.textContent = '';
        this._updateOptions();
      };
    });
    screen.querySelector('nav').onkeydown = (event) => {
      const offset = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -1, ArrowDown: 1 }[event.key];
      if (!offset) return;
      event.preventDefault();
      const buttons = [...this._modeButtons];
      const next = buttons[(buttons.indexOf(event.target) + offset + buttons.length) % buttons.length];
      next.focus();
      next.click();
    };
    this._countButtons.forEach((button, index) => {
      button.onclick = () => {
        this._localCount = index + 1;
        this._updateOptions();
      };
    });
    this._countLabel = screen.querySelector('.count-label');
    this._options = screen.querySelectorAll('[data-option]');
    const [password, load, battle, level, teams] = this._options;
    load.onclick = () => storySlots(this, null, (save) => {
      if (save) this._playLocal(save);
    });
    password.onclick = () => {
      const input = window.prompt('Пароль мира (пусто — с начала)', this._password || '');
      if (input !== null) this._password = input.trim().toLowerCase();
      this._updateOptions();
    };
    battle.onclick = () => {
      this._battleSet = (this._battleSet + 1) % BATTLES.sets.length;
      this._updateOptions();
    };
    level.onclick = () => {
      this._arcadeRow = (this._arcadeRow + 1) % ARCADE.length;
      this._updateOptions();
    };
    teams.onclick = () => {
      this._arcadeTeams = (this._arcadeTeams % 4) + 1;
      this._updateOptions();
    };
    this._updateOptions();
    const music = screen.querySelector('[name=music]');
    music.value = String(musicSetting());
    music.onchange = () => {
      try {
        setMusicSetting(music.value);
      } catch {
        this._errorText.textContent = 'Не удалось сохранить настройку музыки';
        music.value = String(musicSetting());
      }
    };
    const graphics = screen.querySelector('[name=quality]');
    graphics.value = String(quality);
    graphics.onchange = () => setQuality(this.game, graphics.value);
    screen.querySelector('.play').onclick = () => {
      if (this._selectedMode === 'battle' && this._localCount < 2) {
        this._errorText.textContent = 'Для битвы нужно минимум два игрока';
        return;
      }
      startTransition(screen, () => this._playLocal());
    };
    screen.querySelector('.keys').onclick = () => this.scene.start('KeysScene');
    code.oninput = () => {
      code.value = code.value.toUpperCase().replace(/[^A-Z]/g, '');
      this._errorText.textContent = '';
    };
    const request = (join) => {
      this._playerName = name.value.trim() || 'Player';
      this._roomCode = code.value;
      if (join && !/^[A-Z]{4}$/.test(this._roomCode)) {
        this._errorText.textContent = 'Введите четыре латинские буквы';
        code.focus();
        return;
      }
      if (!sm.socket.connected) {
        this._errorText.textContent = 'Нет связи с сервером. Попробуйте ещё раз';
        return;
      }
      const data = { playerName: this._playerName };
      if (join) data.code = this._roomCode;
      else data.mode = this._selectedMode;
      this._errorText.textContent = 'Подключение…';
      screen.querySelectorAll('button, input, select').forEach((el) => { el.disabled = true; });
      sm.emit(join ? EVENTS.JOIN_ROOM : EVENTS.CREATE_ROOM, data);
    };
    this._createButton.onclick = () => request(false);
    form.onsubmit = (event) => {
      event.preventDefault();
      request(true);
    };

    this._onRoomCreated = (data) => {
      console.log('[MenuScene] room_created', data);
      sm.playerId = data.playerId;
      sm.roomCode = data.code;
      sm.isHost = true;
      sm.mode = this._selectedMode;
      sm.playerName = this._playerName;

      this.scene.start('LobbyScene', {
        roomCode: data.code,
        mode: this._selectedMode,
        arcadeRow: this._arcadeRow,
        hostId: data.playerId,
        players: [
          {
            id: data.playerId,
            name: this._playerName,
            color: data.color,
            ready: false,
          },
        ],
      });
    };

    this._onRoomJoined = (data) => {
      console.log('[MenuScene] room_joined', data);
      sm.roomCode = this._roomCode;
      sm.isHost = false;
      sm.mode = data.mode;
      sm.playerName = this._playerName;
      sm.playerId = sm.socket ? sm.socket.id : null;

      this.scene.start('LobbyScene', {
        roomCode: this._roomCode,
        mode: data.mode,
        hostId: data.hostId,
        players: data.players,
      });
    };

    const onError = ({ message }) => {
      screen.querySelectorAll('button, input, select').forEach((el) => { el.disabled = false; });
      this._updateOptions();
      this._errorText.textContent = ({
        'Room not found': 'Комната не найдена. Проверьте код',
        'Room is full': 'В комнате уже четыре игрока',
      })[message] || message;
      code.focus();
      code.select();
    };
    const onDisconnect = () => onError({ message: 'Связь с сервером прервалась' });
    sm.on(EVENTS.ROOM_CREATED, this._onRoomCreated);
    sm.on(EVENTS.ROOM_JOINED, this._onRoomJoined);
    sm.on(EVENTS.JOIN_ERROR, onError);
    sm.on('disconnect', onDisconnect);
    this.events.once('shutdown', () => {
      sm.off(EVENTS.ROOM_CREATED, this._onRoomCreated);
      sm.off(EVENTS.ROOM_JOINED, this._onRoomJoined);
      sm.off(EVENTS.JOIN_ERROR, onError);
      sm.off('disconnect', onDisconnect);
    });
  }

  _updateOptions() {
    this._modeButtons.forEach((button) => {
      button.setAttribute('aria-pressed', button.dataset.mode === this._selectedMode);
    });
    this._countButtons.forEach((button, index) => {
      button.setAttribute('aria-pressed', index + 1 === this._localCount);
    });
    this._countLabel.textContent = this._selectedMode === 'arcade' ? 'Игроков в команде' : 'Игроков';
    this._options.forEach((button) => { button.hidden = button.dataset.option !== this._selectedMode; });
    const [password, load, battle, level, teams] = this._options;
    load.hidden = this._selectedMode !== 'story';
    password.textContent = this._password ? `Пароль: ${this._password.toUpperCase()}` : 'Начать с пароля';
    battle.textContent = `Набор ${this._battleSet + 1} из ${BATTLES.sets.length} · ${BATTLES.sets[this._battleSet].length} ур.`;
    const row = ARCADE[this._arcadeRow];
    level.textContent = `${row.level.replace('level_', '')} · ${missionText(row.mission)}`;
    teams.textContent = `Команд: ${this._arcadeTeams}`;
    const create = this._createButton;
    create.disabled = !['coop', 'battle', 'arcade'].includes(this._selectedMode);
    create.textContent = create.disabled ? 'Только за одним компьютером' : 'Создать комнату';
  }

  /** Straight into the game, everyone at this keyboard — no server. */
  _playLocal(save = null) {
    const players = PLAYER_COLORS.slice(0, this._localCount).map((color, i) => ({
      id: `p${i + 1}`, name: `ИГРОК ${i + 1}`, color, pad: i,
    }));
    if (this._selectedMode === 'battle') {
      const localBattle = new LocalBattle(this._battleSet, players.map((p) => p.id));
      const first = localBattle.current();
      this.scene.start('GameScene', {
        players, mode: 'battle', myPlayerId: players[0].id, local: true,
        localBattle, levelId: first.level, battle: first.battle,
      });
      return;
    }
    if (this._selectedMode === 'story') {
      // the map checks the password against its own list (VA 0x15d55)
      this.scene.start('WorldMapScene', { players, save, password: this._password || null, arrived: !save });
      return;
    }
    if (this._selectedMode === 'arcade') {
      // every team plays with the same players' keys, one team after another
      const arcade = new LocalArcade(this._arcadeRow, this._arcadeTeams);
      this.scene.start('GameScene', {
        players, mode: 'arcade', myPlayerId: players[0].id, local: true,
        arcade, levelId: arcade.entry.level,
      });
      return;
    }
    this.scene.start('GameScene', {
      players, mode: this._selectedMode, myPlayerId: players[0].id, local: true,
    });
  }
}
