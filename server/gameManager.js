// gameManager.js — Core Game class: state machine, role assignment,
// night/day phase logic, vote resolution, win conditions

const crypto = require('crypto');
const narration = require('./narrator');
const { getAudioForText } = require('./ttsService');

// ── Role Distribution Table ──────────────────────────────────────
const ROLE_TABLE = {
  5:  { mafia: 1, doctor: 1, detective: 0 },
  6:  { mafia: 1, doctor: 1, detective: 1 },
  7:  { mafia: 2, doctor: 1, detective: 1 },
  8:  { mafia: 2, doctor: 1, detective: 1 },
  9:  { mafia: 2, doctor: 1, detective: 1 },
  10: { mafia: 3, doctor: 1, detective: 1 },
  11: { mafia: 3, doctor: 1, detective: 1 },
  12: { mafia: 3, doctor: 1, detective: 1 },
};

// ── States ───────────────────────────────────────────────────────
const STATE = {
  LOBBY:        'LOBBY',
  ROLE_REVEAL:  'ROLE_REVEAL',
  NIGHT:        'NIGHT',
  DAY_ANNOUNCE: 'DAY_ANNOUNCE',
  DISCUSSION:   'DISCUSSION',
  VOTING:       'VOTING',
  GAME_OVER:    'GAME_OVER',
};

// ── Helpers ──────────────────────────────────────────────────────
function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

function randomFrom(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

function pause(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ── Game Class ───────────────────────────────────────────────────
class Game {
  /**
   * @param {string}  roomCode
   * @param {number}  totalPlayers
   * @param {object}  io            — Socket.IO server instance
   */
  constructor(roomCode, totalPlayers, io, testBots = false) {
    this.roomCode     = roomCode;
    this.totalPlayers = totalPlayers;
    this.io           = io;
    this.testBots     = testBots;
    this.state        = STATE.LOBBY;
    this.round        = 0;

    // { socketId: { name, role, alive, isHost, isBot, connected, token, socket } }
    this.players = {};
    this.hostSocketId = null;

    // What the server is waiting for right now. Kept on the game, not on a
    // socket, so a player who reconnects can still take their turn.
    this.pending = null;          // night action or vote being collected
    this.pendingNarration = null; // line the host's phone is speaking

    // Night resolution scratch-pad
    this.doctorTarget = null;
    this.detectiveTarget = null;
    this.nightTarget  = null; // resolved mafia target

    // Latest public results, replayed to players who reconnect
    this.dayResult  = null;
    this.voteResult = null;
    this.gameResult = null;
    this.discussionEndsAt = 0;
  }

  // ── Player Management ──────────────────────────────────────

  // Returns the private token this player needs to reconnect.
  addPlayer(socket, name, isHost = false) {
    const token = crypto.randomBytes(16).toString('hex');
    this.players[socket.id] = {
      name,
      role: null,
      alive: true,
      isHost,
      isBot: false,
      connected: true,
      token,
      socket,
    };
    if (isHost) this.hostSocketId = socket.id;
    socket.join(this.roomCode);
    return token;
  }

  addBotPlayer(name) {
    const botId = `bot-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const mockSocket = {
      id: botId,
      emit: () => {},
      on: () => {},
      removeListener: () => {},
      join: () => {},
      leave: () => {},
    };
    this.players[botId] = {
      name,
      role: null,
      alive: true,
      isHost: false,
      isBot: true,
      connected: true,
      token: null,
      socket: mockSocket,
    };
  }

  removePlayer(socketId) {
    const p = this.players[socketId];
    if (p) p.socket.leave(this.roomCode);
    delete this.players[socketId];
  }

  // Names are public, so only the private token proves who is reconnecting.
  reconnectPlayer(newSocket, token) {
    if (typeof token !== 'string' || !token) return null;
    const oldEntry = Object.entries(this.players).find(([_, p]) => p.token === token);
    if (!oldEntry) return null;

    const [oldSocketId, player] = oldEntry;
    const oldSocket = player.socket;

    clearTimeout(player.dropTimer);
    player.connected = true;
    player.socket = newSocket;
    newSocket.join(this.roomCode);

    // If socket ID changed, update mapping
    if (oldSocketId !== newSocket.id) {
      oldSocket.leave(this.roomCode);
      delete this.players[oldSocketId];
      this.players[newSocket.id] = player;
      if (this.hostSocketId === oldSocketId) this.hostSocketId = newSocket.id;
    }

    return player;
  }

  getCurrentStateForPlayer(socketId) {
    const p = this.players[socketId];
    if (!p) return null;

    const mafiaPlayers = Object.values(this.players).filter(x => x.role === 'mafia').map(x => x.name);
    const owesAction = this.pending && this.pending.waiting.has(p);

    return {
      roomCode: this.roomCode,
      state: this.state,
      round: this.round,
      role: p.role,
      alive: p.alive,
      isHost: p.isHost,
      mafiaTeam: p.role === 'mafia' ? mafiaPlayers : null,
      alivePlayers: this.alivePlayerNames(),
      currentCount: this.getPlayerCount(),
      totalPlayers: this.totalPlayers,
      // Set only if this player still has a choice to make
      pendingAction: owesAction
        ? { type: this.pending.type, role: this.pending.role, players: this.pending.targets }
        : null,
      dayResult: this.dayResult,
      discussionRemaining: Math.max(0, Math.ceil((this.discussionEndsAt - Date.now()) / 1000)),
      voteResult: this.voteResult,
      gameResult: this.gameResult,
    };
  }

  // Repeat the current line if the narrator's phone has just come back.
  resumeNarration(socketId) {
    if (socketId !== this.hostSocketId || !this.pendingNarration) return;
    const { text, id, audioUrl } = this.pendingNarration;
    this.hostSocket().emit('narrate', { text, id, audioUrl });
  }

  getPlayerCount() {
    return Object.keys(this.players).length;
  }

  broadcastPlayerCount() {
    this.io.to(this.roomCode).emit('player-count-update', {
      current: this.getPlayerCount(),
      total: this.totalPlayers,
    });
  }

  isNameTaken(name) {
    return Object.values(this.players).some(
      (p) => p.name.toLowerCase() === name.toLowerCase()
    );
  }

  // ── Queries ────────────────────────────────────────────────

  alivePlayers() {
    return Object.values(this.players).filter((p) => p.alive);
  }

  alivePlayerNames() {
    return this.alivePlayers().map((p) => p.name);
  }

  aliveByRole(role) {
    return Object.values(this.players).filter(
      (p) => p.alive && p.role === role
    );
  }

  playerByName(name) {
    return Object.values(this.players).find((p) => p.name === name);
  }

  socketByName(name) {
    const p = this.playerByName(name);
    return p ? p.socket : null;
  }

  hostSocket() {
    return this.players[this.hostSocketId]?.socket || null;
  }

  // ── Narration helpers ──────────────────────────────────────

  /**
   * Send a narrate event to the host and wait for narration-done (or 15s
   * timeout).
   */
  async narrate(text) {
    let audioUrl = null;
    try {
      audioUrl = await getAudioForText(text);
    } catch (e) {
      console.error('[ttsService] Error generating audio for:', text, e);
    }

    return new Promise((resolve) => {
      const host = this.hostSocket();
      if (!host) { resolve(); return; }

      const id = `nar-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      const timer = setTimeout(() => this._finishNarration(id), 18000); // 18s fallback

      this.pendingNarration = {
        text, id, audioUrl,
        done: () => { clearTimeout(timer); resolve(); },
      };
      host.emit('narrate', { text, id, audioUrl });
    });
  }

  _finishNarration(id) {
    const current = this.pendingNarration;
    if (!current || current.id !== id) return;
    this.pendingNarration = null;
    current.done();
  }

  handleNarrationDone(socketId, payload) {
    if (socketId === this.hostSocketId) this._finishNarration(payload?.id);
  }

  // ── Collecting choices (night actions and votes) ───────────

  /**
   * Wait until every listed player has chosen, or 30s pass.
   * Resolves to a Map of player → target.
   */
  _collectChoices({ type, role = null, players, targets, botPick, timeoutPick }) {
    return new Promise((resolve) => {
      const picks = new Map();
      const waiting = new Set(players);
      let timer = null;

      const finish = () => {
        if (this.pending !== pending) return;
        this.pending = null;
        clearTimeout(timer);
        for (const p of waiting) picks.set(p, timeoutPick());
        resolve(picks);
      };

      const submit = (player, target) => {
        if (this.pending !== pending || !waiting.delete(player)) return;
        picks.set(player, target);
        if (waiting.size === 0) finish();
      };

      const pending = { type, role, targets, waiting, submit };
      this.pending = pending;
      timer = setTimeout(finish, 30000);

      // Bots choose after a short realistic delay
      for (const p of players) {
        if (p.isBot) setTimeout(() => submit(p, botPick()), 1500);
      }
      if (waiting.size === 0) finish();
    });
  }

  // Called for every 'night-action' and 'cast-vote' from a player's phone.
  handleChoice(type, socketId, payload) {
    const player = this.players[socketId];
    if (!player || !player.alive) return;
    if (!this.pending || this.pending.type !== type) return;

    const target = payload?.target ?? null;
    const isSkip = type === 'vote' && target === null;
    if (!isSkip && !this.pending.targets.includes(target)) return;

    this.pending.submit(player, target);
  }

  // ── Role Assignment ────────────────────────────────────────

  assignRoles() {
    const count = this.totalPlayers;
    const dist = ROLE_TABLE[count];
    if (!dist) {
      // Fallback for out-of-table counts: 1 mafia per 4 players, 1 doc, 1 det
      const mafia = Math.max(1, Math.floor(count / 4));
      const doctor = 1;
      const detective = count >= 6 ? 1 : 0;
      return this._distribute({ mafia, doctor, detective });
    }
    return this._distribute(dist);
  }

  _distribute(dist) {
    let ids = Object.keys(this.players);

    // If testBots is active, ensure the host gets the mafia role!
    if (this.testBots && this.hostSocketId) {
      const nonHost = ids.filter(id => id !== this.hostSocketId);
      ids = [this.hostSocketId, ...shuffle(nonHost)];
    } else {
      ids = shuffle(ids);
    }

    let i = 0;
    const mafiaIds = [];

    for (let m = 0; m < dist.mafia; m++, i++) {
      this.players[ids[i]].role = 'mafia';
      mafiaIds.push(ids[i]);
    }
    for (let d = 0; d < dist.doctor; d++, i++) {
      this.players[ids[i]].role = 'doctor';
    }
    for (let d = 0; d < dist.detective; d++, i++) {
      this.players[ids[i]].role = 'detective';
    }
    for (; i < ids.length; i++) {
      this.players[ids[i]].role = 'civilian';
    }

    // Build mafia team names list
    const mafiaTeam = mafiaIds.map((id) => this.players[id].name);

    // Send private role-assigned to each player
    for (const id of Object.keys(this.players)) {
      const p = this.players[id];
      const payload = { role: p.role };
      if (p.role === 'mafia') payload.mafiaTeam = mafiaTeam;
      p.socket.emit('role-assigned', payload);
    }
  }

  // ── Game Start ─────────────────────────────────────────────

  async start() {
    this.state = STATE.ROLE_REVEAL;
    this.assignRoles();

    // Give players time to absorb their role
    await pause(6000);

    // Begin first night
    this.runNight();
  }

  // ── Night Phase ────────────────────────────────────────────

  async runNight() {
    this.state = STATE.NIGHT;
    this.round++;
    this.doctorTarget = null;
    this.detectiveTarget = null;
    this.dayResult = null;
    this.voteResult = null;

    // 1. phase-night to all clients immediately so screens turn dark & night sound starts
    this.io.to(this.roomCode).emit('phase-night', { round: this.round });
    await pause(1000);

    // 2. Narrate night falls
    await this.narrate(narration.nightRound(this.round));
    await pause(1500);

    // ─── Mafia turn ───
    await this.narrate(narration.mafiaWake);

    const aliveMafia = this.aliveByRole('mafia');
    const mafiaTargets = this.alivePlayers()
      .filter((p) => p.role !== 'mafia')
      .map((p) => p.name);

    for (const m of aliveMafia) {
      m.socket.emit('your-turn', { role: 'mafia', players: mafiaTargets });
    }

    // Wait for all alive mafia to submit (or 30s timeout)
    const mafiaPicks = await this._collectChoices({
      type: 'night', role: 'mafia', players: aliveMafia, targets: mafiaTargets,
      botPick: () => randomFrom(mafiaTargets),
      timeoutPick: () => randomFrom(mafiaTargets),
    });
    this.nightTarget = this._resolveMafiaTarget([...mafiaPicks.values()]);

    // turn-end to mafia
    for (const m of aliveMafia) {
      m.socket.emit('turn-end', {});
    }

    await pause(2000);
    await this.narrate(narration.mafiaClose);
    await pause(3000);

    // ─── Doctor turn ───
    const aliveDoctor = this.aliveByRole('doctor');
    if (aliveDoctor.length > 0) {
      await this.narrate(narration.doctorWake);

      const doctorTargets = this.alivePlayerNames();
      const doc = aliveDoctor[0];
      doc.socket.emit('your-turn', { role: 'doctor', players: doctorTargets });

      const picks = await this._collectChoices({
        type: 'night', role: 'doctor', players: [doc], targets: doctorTargets,
        botPick: () => randomFrom(doctorTargets),
        timeoutPick: () => randomFrom(doctorTargets),
      });
      this.doctorTarget = picks.get(doc);

      doc.socket.emit('turn-end', {});
      await this.narrate(narration.doctorClose);
      await pause(3000);
    }

    // ─── Detective turn ───
    const aliveDetective = this.aliveByRole('detective');
    if (aliveDetective.length > 0) {
      await this.narrate(narration.detectiveWake);

      const detectiveTargets = this.alivePlayers()
        .filter((p) => p.role !== 'detective')
        .map((p) => p.name);
      const det = aliveDetective[0];
      det.socket.emit('your-turn', { role: 'detective', players: detectiveTargets });

      const picks = await this._collectChoices({
        type: 'night', role: 'detective', players: [det], targets: detectiveTargets,
        botPick: () => randomFrom(detectiveTargets),
        timeoutPick: () => randomFrom(detectiveTargets),
      });
      this.detectiveTarget = picks.get(det);

      // Send investigate-result to detective ONLY (never narrated)
      const targetPlayer = this.playerByName(this.detectiveTarget);
      det.socket.emit('investigate-result', {
        target: this.detectiveTarget,
        isMafia: targetPlayer?.role === 'mafia',
      });

      await pause(3000);
      await this.narrate(narration.detectiveClose);
      det.socket.emit('turn-end', {});
      await pause(3000);
    }

    // ─── Resolve night ───
    this._resolveNight();
  }

  _resolveMafiaTarget(picks) {
    const tally = new Map();
    for (const name of picks) tally.set(name, (tally.get(name) || 0) + 1);

    // Majority target (or first with max votes if tie)
    let maxVotes = 0;
    let winner = null;
    for (const [name, count] of tally) {
      if (count > maxVotes) {
        maxVotes = count;
        winner = name;
      }
    }
    return winner;
  }

  // ── Night Resolution ───────────────────────────────────────

  _resolveNight() {
    const saved = this.doctorTarget === this.nightTarget;
    const killed = saved ? null : this.nightTarget;
    const killedRole = killed ? this.playerByName(killed)?.role : null;

    if (killed) {
      const victim = this.playerByName(killed);
      if (victim) victim.alive = false;
    }

    // Transition to day
    this.runDay(killed, killedRole, saved);
  }

  // ── Day Phase ──────────────────────────────────────────────

  async runDay(killed, killedRole, saved) {
    this.state = STATE.DAY_ANNOUNCE;

    // 1. Narrate sunrise
    await this.narrate(narration.sunrise);
    await pause(2000);

    // 2–4. Announce death or miracle
    if (killed) {
      await this.narrate(narration.playerKilled(killed, killedRole));

      // Send you-died to victim
      const victimSocket = this.socketByName(killed);
      if (victimSocket) {
        victimSocket.emit('you-died', { killedBy: 'mafia' });
      }

      // Broadcast player-eliminated to all alive
      this.io.to(this.roomCode).emit('player-eliminated', {
        name: killed,
        role: killedRole,
      });
    } else {
      await this.narrate(narration.noOneDied);
    }

    // Send phase-day to all
    this.dayResult = {
      round: this.round,
      killed: killed || null,
      killedRole: killedRole || null,
      saved,
    };
    this.io.to(this.roomCode).emit('phase-day', this.dayResult);

    // 5. Check win
    if (this._checkWinCondition()) return;

    // 6–7. Discussion
    this.state = STATE.DISCUSSION;
    await this.narrate(narration.discussionStart);
    const discTime = this.testBots ? 10 : 60; // 10s for bot test mode, 60s for real game
    this.discussionEndsAt = Date.now() + discTime * 1000;
    this.io.to(this.roomCode).emit('discussion', { duration: discTime });
    await pause(discTime * 1000);

    // 8–9. Voting
    this.state = STATE.VOTING;
    await this.narrate(narration.voteStart);

    const voters = this.alivePlayers();
    const aliveNames = this.alivePlayerNames();

    // Everyone sees the vote; only living players can take part
    this.io.to(this.roomCode).emit('vote-time', { players: aliveNames });

    const picks = await this._collectChoices({
      type: 'vote', players: voters, targets: aliveNames,
      // Bots vote for a random alive player (or skip)
      botPick: () => (Math.random() < 0.2 ? null : randomFrom(aliveNames)),
      timeoutPick: () => null, // abstain
    });

    this._resolveVotes(picks);
  }

  // ── Vote Resolution ────────────────────────────────────────

  async _resolveVotes(picks) {
    // Build tally (skip null = abstain)
    const tally = new Map();
    for (const target of picks.values()) {
      if (target) tally.set(target, (tally.get(target) || 0) + 1);
    }

    // Find majority
    let maxVotes = 0;
    let eliminated = null;
    let tied = false;

    for (const [name, count] of tally) {
      if (count > maxVotes) {
        maxVotes = count;
        eliminated = name;
        tied = false;
      } else if (count === maxVotes) {
        tied = true;
      }
    }

    // Tie → no elimination
    if (tied || maxVotes === 0) eliminated = null;

    // Need strict majority (more than half of alive)
    const aliveCount = this.alivePlayers().length;
    if (eliminated && maxVotes <= aliveCount / 2) {
      eliminated = null;
    }

    const victim = eliminated ? this.playerByName(eliminated) : null;
    const role = victim?.role || null;
    if (victim) victim.alive = false;

    // Show the result while the narrator announces it, and hold it on screen
    // long enough to read who voted for whom before night falls.
    this.voteResult = {
      eliminated,
      role,
      votes: [...picks].map(([voter, target]) => ({ voter: voter.name, target })),
    };
    this.io.to(this.roomCode).emit('vote-result', this.voteResult);

    await Promise.all([
      this.narrate(victim ? narration.playerEliminated(eliminated, role) : narration.noElimination),
      pause(6000),
    ]);
    await pause(2000);

    if (victim) {
      victim.socket.emit('you-died', { killedBy: 'voted' });
      this.io.to(this.roomCode).emit('player-eliminated', { name: eliminated, role });
    }

    // Check win condition
    if (this._checkWinCondition()) return;

    // Back to night
    this.runNight();
  }

  // ── Win Condition ──────────────────────────────────────────

  _checkWinCondition() {
    const aliveMafia = this.aliveByRole('mafia').length;
    const aliveNonMafia = this.alivePlayers().length - aliveMafia;

    if (aliveMafia === 0) {
      this._endGame('town');
      return true;
    }
    if (aliveMafia >= aliveNonMafia) {
      this._endGame('mafia');
      return true;
    }
    return false;
  }

  async _endGame(winner) {
    this.state = STATE.GAME_OVER;

    // Narrate
    if (winner === 'mafia') {
      await this.narrate(narration.mafiaWins);
    } else {
      await this.narrate(narration.townWins);
    }

    // Build roles reveal
    const roles = Object.values(this.players).map((p) => ({
      name: p.name,
      role: p.role,
      alive: p.alive,
    }));

    this.gameResult = { winner, roles };
    this.io.to(this.roomCode).emit('game-over', this.gameResult);
  }
}

module.exports = { Game, STATE };
