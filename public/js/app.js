/**
 * app.js — Main controller for the Mafia client
 *
 * Handles Socket.IO events, screen switching, all game UI logic.
 */

(function () {
  'use strict';

  // ──── Local State ────
  let isHost = false;
  let myRole = null;
  let isDead = false;
  let roomCode = null;
  let myName = null;
  let discussionInterval = null;
  let deadBadgeTimer = null;
  let toastTimer = null;
  let currentNarrationId = null;

  // Session persistence helpers
  // The token is this player's private key to their place in the game.
  function saveSession(code, token) {
    sessionStorage.setItem('mafia_session', JSON.stringify({ roomCode: code, token }));
    $('#reconnect-bar').hidden = false;
  }

  function clearSession() {
    sessionStorage.removeItem('mafia_session');
    $('#reconnect-bar').hidden = true;
  }

  function getSavedSession() {
    try {
      const raw = sessionStorage.getItem('mafia_session');
      return raw ? JSON.parse(raw) : null;
    } catch (_) {
      return null;
    }
  }

  // ──── Socket.IO ────
  const socket = io();

  // ──── DOM Helpers ────
  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => document.querySelectorAll(sel);

  // Screens
  const screens = {
    home: $('#screen-home'),
    waiting: $('#screen-waiting'),
    role: $('#screen-role'),
    night: $('#screen-night'),
    day: $('#screen-day'),
    vote: $('#screen-vote'),
    gameover: $('#screen-gameover'),
  };

  function showScreen(name) {
    Object.values(screens).forEach(s => s.classList.remove('active'));
    if (screens[name]) screens[name].classList.add('active');
  }

  // Fill an element from plain strings and [text, className] pairs.
  // Names come from other players, so they are only ever added as text, never HTML.
  function setText(el, ...parts) {
    el.replaceChildren(...parts.map((part) => {
      if (typeof part === 'string') return document.createTextNode(part);
      const span = document.createElement('span');
      span.textContent = part[0];
      span.className = part[1];
      return span;
    }));
  }

  // Full-screen message first, then a small badge so the player can watch.
  function showDead() {
    isDead = true;
    const overlay = $('#dead-overlay');
    clearTimeout(deadBadgeTimer);
    overlay.classList.remove('is-badge');
    overlay.hidden = false;
    deadBadgeTimer = setTimeout(() => overlay.classList.add('is-badge'), 4000);
  }

  function hideDead() {
    clearTimeout(deadBadgeTimer);
    $('#dead-overlay').hidden = true;
  }

  function stopDiscussionTimer() {
    clearInterval(discussionInterval);
    discussionInterval = null;
  }

  // ──── Initialise Narrator ────
  narrator.init();

  // ════════════════════════════════════════════
  //  HOME SCREEN
  // ════════════════════════════════════════════

  $('#btn-create').addEventListener('click', () => {
    narrator.unlockAudio();
    if (typeof soundManager !== 'undefined') soundManager.init();
    const hostName = ($('#input-host-name')?.value || '').trim();
    if (!hostName) {
      showError('Please enter your name');
      return;
    }
    const count = parseInt($('#input-player-count').value, 10);
    if (isNaN(count) || count < 5 || count > 12) {
      showError('Player count must be between 5 and 12');
      return;
    }
    hideError();
    isHost = true;
    myName = hostName;
    socket.emit('create-room', { playerCount: count, hostName });
  });

  $('#btn-test-bots').addEventListener('click', () => {
    narrator.unlockAudio();
    if (typeof soundManager !== 'undefined') soundManager.init();
    const hostName = ($('#input-host-name')?.value || 'You').trim();
    hideError();
    isHost = true;
    myName = hostName;
    socket.emit('create-room', { playerCount: 5, hostName, testBots: true });
  });

  $('#btn-join').addEventListener('click', () => {
    narrator.unlockAudio();
    if (typeof soundManager !== 'undefined') soundManager.init();
    const code = $('#input-room-code').value.trim().toUpperCase();
    const name = $('#input-player-name').value.trim();
    if (!code) { showError('Enter a room code'); return; }
    if (!name) { showError('Enter your name'); return; }
    hideError();
    myName = name;
    socket.emit('join-room', { roomCode: code, playerName: name });
  });

  function requestReconnect() {
    const saved = getSavedSession();
    if (saved && saved.roomCode && saved.token) {
      $('#reconnect-bar').hidden = false;
      socket.emit('reconnect-player', { roomCode: saved.roomCode, token: saved.token });
    }
  }

  $('#btn-reconnect')?.addEventListener('click', () => {
    narrator.unlockAudio();
    requestReconnect();
  });

  function showError(msg) {
    const el = $('#home-error');
    el.textContent = msg;
    el.hidden = false;
  }
  function hideError() {
    $('#home-error').hidden = true;
  }

  // ════════════════════════════════════════════
  //  ROOM MANAGEMENT EVENTS
  // ════════════════════════════════════════════

  socket.on('room-created', (data) => {
    roomCode = data.roomCode;
    saveSession(roomCode, data.token);
    $('#waiting-title').textContent = 'Waiting for players…';
    const codeDisplay = $('#room-code-display');
    codeDisplay.hidden = false;
    $('#room-code-value').textContent = roomCode;
    showScreen('waiting');
  });

  socket.on('join-success', (data) => {
    roomCode = data.roomCode;
    saveSession(roomCode, data.token);
    $('#waiting-title').textContent = 'Joined!';
    $('#room-code-display').hidden = true;
    showScreen('waiting');
  });

  socket.on('join-error', (data) => {
    showError(data.message || 'Could not join room');
  });

  // ─── Reconnection Handlers ───
  // Runs on every connection, so a dropped or reloaded phone rejoins by itself
  socket.on('connect', requestReconnect);

  socket.on('reconnect-success', (sync) => {
    roomCode = sync.roomCode;
    isHost = sync.isHost;
    myRole = sync.role;
    stopDiscussionTimer();
    if (isHost && sync.state !== 'NIGHT' && typeof soundManager !== 'undefined') {
      soundManager.stopNightAmbience();
    }

    const wasDead = isDead;
    isDead = !sync.alive;
    if (!isDead || sync.state === 'GAME_OVER') hideDead();
    else if (!wasDead) showDead();

    const action = sync.pendingAction;

    if (sync.state === 'LOBBY') {
      $('#waiting-title').textContent = isHost ? 'Waiting for players…' : 'Joined!';
      $('#player-count-current').textContent = sync.currentCount;
      $('#player-count-total').textContent = sync.totalPlayers;
      $('#room-code-display').hidden = !isHost;
      $('#room-code-value').textContent = roomCode;
      showScreen('waiting');
    } else if (sync.state === 'ROLE_REVEAL') {
      renderRole(sync);
    } else if (sync.state === 'VOTING') {
      if (sync.voteResult) {
        renderVoteResult(sync.voteResult);
      } else {
        renderVote(sync.alivePlayers, !!action);
      }
    } else if (sync.state === 'GAME_OVER' && sync.gameResult) {
      renderGameOver(sync.gameResult);
    } else if (sync.state === 'GAME_OVER' && sync.voteResult) {
      renderVoteResult(sync.voteResult);
    } else if (sync.state !== 'NIGHT' && sync.dayResult) {
      renderDay(sync.dayResult);
      if (sync.discussionRemaining > 0) startDiscussionTimer(sync.discussionRemaining);
    } else {
      // Night, or dawn before the news is announced
      renderNight();
      if (action) renderNightAction(action);
    }
  });

  socket.on('reconnect-failed', (data) => {
    const wasPlaying = !screens.home.classList.contains('active');
    if (wasPlaying) {
      resetToHome();
      showError(data?.message || 'You lost your place in that game.');
    } else {
      clearSession();
    }
  });

  socket.on('player-count-update', (data) => {
    $('#player-count-current').textContent = data.current;
    $('#player-count-total').textContent = data.total;
  });

  // ════════════════════════════════════════════
  //  ROLE ASSIGNMENT
  // ════════════════════════════════════════════

  const ROLE_META = {
    mafia:     { emoji: '🔪', label: 'THE MAFIA' },
    doctor:    { emoji: '💉', label: 'THE DOCTOR' },
    detective: { emoji: '🔍', label: 'THE DETECTIVE' },
    civilian:  { emoji: '🏘️', label: 'A CIVILIAN' },
  };

  socket.on('role-assigned', renderRole);

  function renderRole(data) {
    myRole = data.role;
    const meta = ROLE_META[myRole] || { emoji: '❓', label: myRole.toUpperCase() };

    $('#role-emoji').textContent = meta.emoji;
    const nameEl = $('#role-name');
    nameEl.textContent = meta.label;
    nameEl.className = 'role-name ' + myRole;

    // Mafia team info
    const teamEl = $('#role-team');
    if (myRole === 'mafia' && data.mafiaTeam && data.mafiaTeam.length > 1) {
      teamEl.textContent = 'Your team: ' + data.mafiaTeam.join(', ');
      teamEl.hidden = false;
    } else {
      teamEl.hidden = true;
    }

    showScreen('role');

    // Auto-transition out after 5 seconds (server will send next phase)
    // We just keep showing role until a phase event arrives
  }

  // ════════════════════════════════════════════
  //  NARRATION (host only)
  // ════════════════════════════════════════════

  socket.on('narrate', async (data) => {
    if (!isHost) return;
    // After a short connection drop the server repeats the line we are already speaking
    if (data.id === currentNarrationId) return;
    currentNarrationId = data.id;
    try {
      await narrator.speak(data.text, data.id, data.audioUrl);
    } catch (_) { /* handled inside narrator */ }
    socket.emit('narration-done', { id: data.id });
  });

  // ════════════════════════════════════════════
  //  NIGHT PHASE
  // ════════════════════════════════════════════

  socket.on('phase-night', () => {
    stopDiscussionTimer();
    renderNight();

    // Atmospheric night ambient drone on host device
    if (isHost && typeof soundManager !== 'undefined') {
      soundManager.startNightAmbience();
    }
  });

  function renderNight() {
    $('#night-action-ui').hidden = true;
    $('#night-player-list').innerHTML = '';
    $('#night-text').textContent = 'The night is quiet…';
    showScreen('night');
  }

  socket.on('your-turn', renderNightAction);

  function renderNightAction(data) {
    if (isDead) return;

    // Build role-specific prompt
    const prompts = {
      mafia: 'Choose your victim',
      doctor: 'Choose someone to protect',
      detective: 'Choose someone to investigate',
    };
    $('#night-action-title').textContent = prompts[data.role] || 'Choose your target';
    $('#night-text').textContent = '';

    // Populate player buttons
    const list = $('#night-player-list');
    list.innerHTML = '';
    data.players.forEach(name => {
      const btn = document.createElement('button');
      btn.className = 'player-btn';
      btn.textContent = name;
      btn.addEventListener('click', () => {
        if (isDead) return;
        // Highlight selection and emit
        list.querySelectorAll('.player-btn').forEach(b => b.classList.remove('selected'));
        btn.classList.add('selected');
        // Emit immediately on tap
        socket.emit('night-action', { target: name });
        // Disable further taps
        list.querySelectorAll('.player-btn').forEach(b => { b.disabled = true; });
        $('#night-action-title').textContent = 'Waiting…';
      });
      list.appendChild(btn);
    });

    $('#night-action-ui').hidden = false;
  }

  socket.on('turn-end', () => {
    $('#night-action-ui').hidden = true;
    $('#night-player-list').innerHTML = '';
    $('#night-text').textContent = 'The night is quiet…';
  });

  socket.on('investigate-result', (data) => {
    // Detective only — show as a toast overlay
    const toast = $('#investigate-toast');
    const text = $('#investigate-text');
    if (data.isMafia) {
      setText(text, [data.target, 'name'], ' is ', ['MAFIA', 'text-mafia'], ' 🔪');
    } else {
      setText(text, [data.target, 'name'], ' is ', ['NOT MAFIA', 'text-town'], ' ✓');
    }
    toast.hidden = false;

    // Auto-dismiss after 5 seconds
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { toast.hidden = true; }, 5000);
  });

  // ════════════════════════════════════════════
  //  DAY PHASE
  // ════════════════════════════════════════════

  socket.on('phase-day', (data) => {
    // Stop night ambience on sunrise
    if (isHost && typeof soundManager !== 'undefined') {
      soundManager.stopNightAmbience();
    }

    if (isHost && typeof soundManager !== 'undefined') {
      if (data.killed) soundManager.playDeathHit();
      else soundManager.playMiracleChime();
    }

    renderDay(data);
  });

  function renderDay(data) {
    const ann = $('#day-announcement');
    if (data.killed) {
      setText(ann, [data.killed, 'death-name'], ' was found dead this morning. They were a ', [data.killedRole, 'name'], '.');
    } else {
      setText(ann, ["It's a miracle!", 'saved-text'], ' No one died last night!');
    }
    $('#discussion-timer').hidden = true;
    showScreen('day');
  }

  socket.on('discussion', (data) => startDiscussionTimer(data.duration));

  function startDiscussionTimer(seconds) {
    stopDiscussionTimer();
    $('#discussion-timer').hidden = false;
    const endsAt = Date.now() + seconds * 1000;
    const valueEl = $('#timer-value');

    // Counted from the clock, so it stays right if the phone pauses the page
    const tick = () => {
      const remaining = Math.max(0, Math.ceil((endsAt - Date.now()) / 1000));
      valueEl.textContent = remaining;
      valueEl.classList.toggle('urgent', remaining <= 10);
      if (remaining === 0) stopDiscussionTimer();
    };
    discussionInterval = setInterval(tick, 250);
    tick();
  }

  // ════════════════════════════════════════════
  //  VOTE PHASE
  // ════════════════════════════════════════════

  socket.on('vote-time', (data) => renderVote(data.players, !isDead));

  function renderVote(players, canVote) {
    stopDiscussionTimer();

    const list = $('#vote-player-list');
    list.innerHTML = '';
    list.hidden = false;
    players.forEach(name => {
      const btn = document.createElement('button');
      btn.className = 'player-btn';
      btn.textContent = name;
      btn.disabled = !canVote;
      btn.addEventListener('click', () => castVote(name, list));
      list.appendChild(btn);
    });

    $('#vote-title').textContent = 'Time to Vote';
    $('#vote-subtitle').hidden = false;
    $('#btn-skip-vote').hidden = isDead;
    $('#btn-skip-vote').disabled = !canVote;
    $('#vote-waiting-text').textContent = isDead ? 'The town is voting…' : 'Vote cast. Waiting for others…';
    $('#vote-waiting').hidden = canVote;
    $('#vote-result-display').hidden = true;

    showScreen('vote');
  }

  // Skip vote button
  $('#btn-skip-vote').addEventListener('click', () => {
    if (isDead) return;
    castVote(null, $('#vote-player-list'));
  });

  function castVote(target, list) {
    socket.emit('cast-vote', { target });
    // Disable all vote buttons
    list.querySelectorAll('.player-btn').forEach(b => { b.disabled = true; });
    $('#btn-skip-vote').disabled = true;
    // If a player was selected, highlight it
    if (target) {
      list.querySelectorAll('.player-btn').forEach(b => {
        if (b.textContent === target) b.classList.add('selected');
      });
    }
    $('#vote-waiting').hidden = false;
  }

  socket.on('vote-result', (data) => {
    renderVoteResult(data);
    if (data.eliminated && isHost && typeof soundManager !== 'undefined') {
      soundManager.playGavelStrike();
    }
  });

  function renderVoteResult(data) {
    $('#vote-title').textContent = 'The Town Has Voted';
    $('#vote-subtitle').hidden = true;
    $('#vote-player-list').hidden = true;
    $('#btn-skip-vote').hidden = true;
    $('#vote-waiting').hidden = true;

    const textEl = $('#vote-result-text');
    if (data.eliminated) {
      setText(textEl, [data.eliminated, 'death-name'], ' has been eliminated! They were a ', [data.role, 'name'], '.');
    } else {
      setText(textEl, 'The town could not reach a decision. No one is eliminated.');
    }

    // Who voted for whom
    $('#vote-breakdown').replaceChildren(...data.votes.map(({ voter, target }) => {
      const row = document.createElement('li');
      if (target) {
        setText(row, [voter, 'voter'], [' voted for ', 'vote-verb'], [target, target === data.eliminated ? 'death-name' : 'name']);
      } else {
        setText(row, [voter, 'voter'], [' skipped', 'vote-verb']);
      }
      return row;
    }));

    $('#vote-result-display').hidden = false;
    showScreen('vote');
  }

  // ════════════════════════════════════════════
  //  PLAYER STATE
  // ════════════════════════════════════════════

  socket.on('you-died', showDead);

  socket.on('player-eliminated', (_data) => {
    // Informational broadcast — the day announcement / vote result handles display
  });

  // ════════════════════════════════════════════
  //  GAME OVER
  // ════════════════════════════════════════════

  socket.on('game-over', (data) => {
    renderGameOver(data);
    if (isHost && typeof soundManager !== 'undefined') {
      if (data.winner === 'mafia') soundManager.playMafiaVictory();
      else soundManager.playTownVictory();
    }
  });

  function renderGameOver(data) {
    stopDiscussionTimer();
    hideDead(); // everyone gets a clear view of the final roles

    const titleEl = $('#gameover-title');
    const subEl = $('#gameover-subtitle');

    if (data.winner === 'mafia') {
      titleEl.textContent = '🔪 MAFIA WINS';
      titleEl.className = 'gameover-title mafia-wins';
      subEl.textContent = 'The town has fallen to darkness.';
    } else {
      titleEl.textContent = '🏘️ TOWN WINS';
      titleEl.className = 'gameover-title town-wins';
      subEl.textContent = 'Justice has prevailed!';
    }

    // Build reveal table
    const tbody = $('#reveal-table-body');
    tbody.innerHTML = '';
    data.roles.forEach(p => {
      const tr = document.createElement('tr');

      const tdName = document.createElement('td');
      tdName.textContent = p.name;
      tr.appendChild(tdName);

      const tdRole = document.createElement('td');
      tdRole.textContent = p.role.charAt(0).toUpperCase() + p.role.slice(1);
      tdRole.className = 'role-' + p.role;
      tr.appendChild(tdRole);

      const tdStatus = document.createElement('td');
      tdStatus.textContent = p.alive ? 'Alive' : 'Dead';
      tdStatus.className = p.alive ? 'status-alive' : 'status-dead';
      tr.appendChild(tdStatus);

      tbody.appendChild(tr);
    });

    showScreen('gameover');
  }

  // ════════════════════════════════════════════
  //  PLAY AGAIN
  // ════════════════════════════════════════════

  $('#btn-play-again').addEventListener('click', resetToHome);

  function resetToHome() {
    clearSession();
    stopDiscussionTimer();
    hideDead();
    hideError();
    if (isHost && typeof soundManager !== 'undefined') soundManager.stopNightAmbience();
    // Reset all local state
    isHost = false;
    myRole = null;
    isDead = false;
    roomCode = null;
    myName = null;
    currentNarrationId = null;
    $('#input-room-code').value = '';
    $('#input-player-name').value = '';
    showScreen('home');
  }

})();
