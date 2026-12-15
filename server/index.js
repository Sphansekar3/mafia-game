// index.js — Express + Socket.IO server, room management, static file serving

const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const os = require('os');
const { Game } = require('./gameManager');

// ── Express + HTTP + Socket.IO ───────────────────────────────────

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*' },
});

// Serve static files from ../public
app.use(express.static(path.join(__dirname, '..', 'public')));

// ── Room Storage ─────────────────────────────────────────────────

const rooms = {}; // roomCode → Game instance

function generateRoomCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no ambiguous chars
  let code = '';
  for (let i = 0; i < 4; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  // Ensure uniqueness
  if (rooms[code]) return generateRoomCode();
  return code;
}

// Letters, numbers, emoji and accents are fine. Markup characters are removed
// because names are also sent to the text-to-speech service.
function cleanName(value) {
  if (typeof value !== 'string') return '';
  const text = value.replace(/[\u0000-\u001f\u007f<>&]/g, '').replace(/\s+/g, ' ').trim();
  return Array.from(text).slice(0, 16).join('').trim();
}

function cleanCode(value) {
  return typeof value === 'string' ? value.toUpperCase().trim() : '';
}

// Phones often drop the connection when the screen locks or the player
// switches apps, so a lobby place is kept for a minute.
const LOBBY_GRACE_MS = 60000;

function dropFromLobby(code, game, player) {
  if (game.state !== 'LOBBY' || player.connected) return;

  if (player.isHost) {
    // The host's phone is the narrator, so the room cannot go on without it
    io.to(code).emit('reconnect-failed', { message: 'The host left, so this room has closed.' });
    for (const p of Object.values(game.players)) clearTimeout(p.dropTimer);
    delete rooms[code];
    console.log(`[room] ${code} closed (host left)`);
    return;
  }
  game.removePlayer(player.socket.id);
  game.broadcastPlayerCount();
}

// ── Socket.IO Connection Handler ─────────────────────────────────

io.on('connection', (socket) => {
  console.log(`[connect] ${socket.id}`);

  // ─── Create Room ───
  socket.on('create-room', (payload) => {
    const { playerCount, hostName, testBots } = payload || {};
    const count = parseInt(playerCount, 10);
    const name = cleanName(hostName) || 'Host';
    if (!count || count < 5 || count > 12) {
      socket.emit('join-error', { message: 'Player count must be between 5 and 12.' });
      return;
    }

    const roomCode = generateRoomCode();
    const game = new Game(roomCode, count, io, !!testBots);

    // Host joins automatically as first player with their chosen name
    const token = game.addPlayer(socket, name, true);
    socket.data = { roomCode, isHost: true };

    rooms[roomCode] = game;

    socket.emit('room-created', { roomCode, token });
    game.broadcastPlayerCount();

    console.log(`[room] ${roomCode} created by ${name} (${socket.id}) for ${count} players (testBots: ${!!testBots})`);

    // If testBots requested, spawn 4 simulated bot players
    if (testBots) {
      const botNames = ['Bot Alex', 'Bot Sarah', 'Bot Mike', 'Bot Emma'];
      for (let i = 0; i < 4; i++) {
        game.addBotPlayer(botNames[i]);
      }
      game.broadcastPlayerCount();
      console.log(`[start] Starting bot test game in room ${roomCode}`);
      game.start();
    }
  });

  // ─── Join Room ───
  socket.on('join-room', (payload) => {
    const code = cleanCode(payload?.roomCode);
    const name = cleanName(payload?.playerName);

    if (!name) {
      socket.emit('join-error', { message: 'Please enter a name.' });
      return;
    }

    const game = rooms[code];
    if (!game) {
      socket.emit('join-error', { message: 'Room not found.' });
      return;
    }

    if (game.state !== 'LOBBY') {
      socket.emit('join-error', { message: 'Game already in progress.' });
      return;
    }

    // Someone who lost their connection and is joining again takes their old place
    const dropped = Object.values(game.players).find(
      (p) => !p.connected && !p.isHost && p.name.toLowerCase() === name.toLowerCase()
    );
    if (dropped) {
      clearTimeout(dropped.dropTimer);
      dropFromLobby(code, game, dropped);
    }

    if (game.getPlayerCount() >= game.totalPlayers) {
      socket.emit('join-error', { message: 'Room is full.' });
      return;
    }

    if (game.isNameTaken(name)) {
      socket.emit('join-error', { message: 'That name is already taken.' });
      return;
    }

    const token = game.addPlayer(socket, name);
    socket.data = { roomCode: code, isHost: false };

    socket.emit('join-success', { roomCode: code, token });
    game.broadcastPlayerCount();

    console.log(`[join] ${name} → ${code} (${game.getPlayerCount()}/${game.totalPlayers})`);

    // Auto-start when full
    if (game.getPlayerCount() === game.totalPlayers) {
      console.log(`[start] Room ${code} is full — starting game!`);
      game.start();
    }
  });

  // ─── Reconnect Room ───
  socket.on('reconnect-player', (payload) => {
    const code = cleanCode(payload?.roomCode);

    const game = rooms[code];
    if (!game) {
      socket.emit('reconnect-failed', { message: 'That game has ended.' });
      return;
    }

    const player = game.reconnectPlayer(socket, payload?.token);
    if (!player) {
      socket.emit('reconnect-failed', { message: 'You lost your place in that game.' });
      return;
    }

    socket.data = { roomCode: code, isHost: player.isHost };
    socket.emit('reconnect-success', game.getCurrentStateForPlayer(socket.id));
    game.resumeNarration(socket.id);

    console.log(`[reconnect] ${player.name} resumed in ${code} (State: ${game.state})`);
  });

  // ─── Choices and narration (the game decides what counts) ───
  const currentGame = () => rooms[socket.data?.roomCode];

  socket.on('night-action', (payload) => currentGame()?.handleChoice('night', socket.id, payload));
  socket.on('cast-vote', (payload) => currentGame()?.handleChoice('vote', socket.id, payload));
  socket.on('narration-done', (payload) => currentGame()?.handleNarrationDone(socket.id, payload));

  // ─── Disconnect ───
  socket.on('disconnect', () => {
    const code = socket.data?.roomCode;
    if (code && rooms[code]) {
      const game = rooms[code];
      const player = game.players[socket.id];
      if (player) {
        console.log(`[disconnect] ${player.name} left ${code}`);
        player.connected = false;
        if (game.state === 'LOBBY') {
          player.dropTimer = setTimeout(() => dropFromLobby(code, game, player), LOBBY_GRACE_MS);
        }
        // During game — they can reconnect; until then their choices time out
      }
    }
    console.log(`[disconnect] ${socket.id}`);
  });
});

// ── Start Server ─────────────────────────────────────────────────

const PORT = process.env.PORT || 3000;

server.listen(PORT, '0.0.0.0', () => {
  console.log(`\n🎭  MAFIA server running on port ${PORT}`);
  console.log(`    Local:   http://localhost:${PORT}`);

  // Print LAN IP so players know where to connect
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name]) {
      if (net.family === 'IPv4' && !net.internal) {
        console.log(`    Network: http://${net.address}:${PORT}`);
      }
    }
  }
  console.log('');
});
