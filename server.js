const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const fs = require('fs');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(path.join(__dirname, 'public')));

// --- Persistence ---
const DATA_DIR = path.join(__dirname, 'data');
const STORE_FILE = path.join(DATA_DIR, 'store.json');

function loadStore() {
  try {
    if (fs.existsSync(STORE_FILE)) {
      return JSON.parse(fs.readFileSync(STORE_FILE, 'utf-8'));
    }
  } catch (err) {
    console.error('Failed to load store, starting fresh:', err.message);
  }
  return { seasons: [] };
}

function saveStore() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  fs.writeFileSync(STORE_FILE, JSON.stringify(store, null, 2), 'utf-8');
}

const store = loadStore();

// --- Helpers ---
function generateId() {
  return Date.now().toString(36) + Math.random().toString(36).substring(2, 8);
}

function getActiveSeason() {
  return store.seasons.find(s => s.active) || null;
}

function getOpenGame(season) {
  if (!season) return null;
  return season.games.find(g => g.status === 'open') || null;
}

// --- Runtime State (not persisted) ---
const runtime = {
  phase: 'waiting',   // waiting | reading | thinking | writing | paused
  timerEnd: null,
  connectedTeams: {}, // socketId -> { teamName, gameId }
};

let phaseTimer = null;

const THINK_TIME = 60;
const WRITE_TIME = 10;
const QUESTIONS_PER_GAME = 36;
const QUESTIONS_PER_PART = 12;

function getPartForQuestion(num) {
  return Math.ceil(num / QUESTIONS_PER_PART);
}

function getCurrentGame() {
  const season = getActiveSeason();
  return getOpenGame(season);
}

function startThinkingPhase() {
  runtime.phase = 'thinking';
  runtime.timerEnd = Date.now() + THINK_TIME * 1000;
  broadcastAll();

  phaseTimer = setTimeout(() => {
    startWritingPhase();
  }, THINK_TIME * 1000);
}

function startWritingPhase() {
  runtime.phase = 'writing';
  runtime.timerEnd = Date.now() + WRITE_TIME * 1000;
  broadcastAll();

  phaseTimer = setTimeout(() => {
    runtime.phase = 'paused';
    runtime.timerEnd = null;
    broadcastAll();
  }, WRITE_TIME * 1000);
}

// --- Broadcasts ---
function broadcastGameState() {
  const game = getCurrentGame();
  const teamList = game
    ? game.teams.map(t => ({ name: t.name }))
    : [];

  io.to('participants').emit('game-state', {
    currentQuestion: game ? game.currentQuestion : 0,
    totalQuestions: QUESTIONS_PER_GAME,
    part: game && game.currentQuestion > 0 ? getPartForQuestion(game.currentQuestion) : 0,
    phase: runtime.phase,
    timerEnd: runtime.timerEnd,
    teams: teamList,
    gameId: game ? game.id : null,
  });
}

function broadcastAdminState() {
  const season = getActiveSeason();
  const game = getOpenGame(season);

  const teamAnswers = game
    ? game.teams.map(t => ({ name: t.name, answers: t.answers, marks: t.marks || {} }))
    : [];

  io.to('admin').emit('admin-state', {
    seasons: store.seasons.map(s => ({
      id: s.id,
      name: s.name,
      active: s.active,
      gameCount: s.games.length,
    })),
    activeSeason: season ? {
      id: season.id,
      name: season.name,
      games: season.games.map(g => ({
        id: g.id,
        number: g.number,
        status: g.status,
        currentQuestion: g.currentQuestion,
        teamCount: g.teams.length,
      })),
    } : null,
    currentGame: game ? {
      id: game.id,
      number: game.number,
      currentQuestion: game.currentQuestion,
      totalQuestions: QUESTIONS_PER_GAME,
      part: game.currentQuestion > 0 ? getPartForQuestion(game.currentQuestion) : 0,
      teams: teamAnswers,
    } : null,
    phase: runtime.phase,
    timerEnd: runtime.timerEnd,
  });
}

function broadcastAll() {
  broadcastGameState();
  broadcastAdminState();
}

// --- Socket.IO ---
io.on('connection', (socket) => {
  console.log(`Connected: ${socket.id}`);

  // --- Participant ---
  socket.on('join-team', (teamName) => {
    if (!teamName || typeof teamName !== 'string') return;
    const sanitized = teamName.trim().substring(0, 100);
    if (!sanitized) return;

    const game = getCurrentGame();
    if (!game) {
      socket.emit('join-error', 'Нет открытой игры для регистрации.');
      return;
    }

    socket.join('participants');
    runtime.connectedTeams[socket.id] = { teamName: sanitized, gameId: game.id };

    // Add team to game if not already registered
    let team = game.teams.find(t => t.name === sanitized);
    if (!team) {
      game.teams.push({ name: sanitized, answers: {} });
      saveStore();
    }

    console.log(`Team joined: ${sanitized} (game ${game.number})`);
    broadcastAll();
  });

  socket.on('submit-answer', (answer) => {
    const conn = runtime.connectedTeams[socket.id];
    if (!conn) return;
    if (runtime.phase !== 'thinking' && runtime.phase !== 'writing') return;

    const game = getCurrentGame();
    if (!game || game.id !== conn.gameId) return;
    if (game.currentQuestion === 0) return;
    if (typeof answer !== 'string') return;

    const team = game.teams.find(t => t.name === conn.teamName);
    if (!team) return;

    team.answers[game.currentQuestion] = answer.trim().substring(0, 500);
    saveStore();
    broadcastAdminState();
  });

  // --- Admin ---
  socket.on('join-admin', () => {
    socket.join('admin');
    broadcastAdminState();
  });

  // Season management
  socket.on('create-season', (name) => {
    if (!name || typeof name !== 'string') return;
    const sanitized = name.trim().substring(0, 200);
    if (!sanitized) return;

    // Deactivate all other seasons
    store.seasons.forEach(s => s.active = false);

    store.seasons.push({
      id: generateId(),
      name: sanitized,
      active: true,
      games: [],
    });
    saveStore();

    // Reset runtime
    if (phaseTimer) clearTimeout(phaseTimer);
    runtime.phase = 'waiting';
    runtime.timerEnd = null;

    broadcastAll();
  });

  socket.on('select-season', (seasonId) => {
    const season = store.seasons.find(s => s.id === seasonId);
    if (!season) return;

    store.seasons.forEach(s => s.active = false);
    season.active = true;
    saveStore();

    // Reset runtime to match open game or waiting
    if (phaseTimer) clearTimeout(phaseTimer);
    const game = getOpenGame(season);
    runtime.phase = game ? 'paused' : 'waiting';
    runtime.timerEnd = null;

    broadcastAll();
  });

  // Game management
  socket.on('create-game', () => {
    const season = getActiveSeason();
    if (!season) return;

    // Close any open game
    const openGame = getOpenGame(season);
    if (openGame) {
      openGame.status = 'closed';
    }

    if (phaseTimer) clearTimeout(phaseTimer);

    const gameNumber = season.games.length + 1;
    season.games.push({
      id: generateId(),
      number: gameNumber,
      status: 'open',
      currentQuestion: 0,
      teams: [],
    });

    runtime.phase = 'waiting';
    runtime.timerEnd = null;
    runtime.connectedTeams = {};

    saveStore();
    broadcastAll();
  });

  socket.on('close-game', () => {
    const season = getActiveSeason();
    if (!season) return;
    const game = getOpenGame(season);
    if (!game) return;

    if (phaseTimer) clearTimeout(phaseTimer);
    game.status = 'closed';
    runtime.phase = 'waiting';
    runtime.timerEnd = null;

    saveStore();
    broadcastAll();
  });

  socket.on('view-game', (gameId) => {
    const season = getActiveSeason();
    if (!season) return;
    const game = season.games.find(g => g.id === gameId);
    if (!game) return;

    socket.emit('view-game-data', {
      id: game.id,
      number: game.number,
      status: game.status,
      currentQuestion: game.currentQuestion,
      totalQuestions: QUESTIONS_PER_GAME,
      teams: game.teams.map(t => ({ name: t.name, answers: t.answers, marks: t.marks || {} })),
    });
  });

  // Mark answer correct/incorrect/unmark
  socket.on('mark-answer', (data) => {
    if (!data || typeof data !== 'object') return;
    const { teamName, question, correct } = data;
    if (typeof teamName !== 'string' || typeof question !== 'number') return;
    if (correct !== true && correct !== false && correct !== null) return;

    const game = getCurrentGame();
    if (!game) return;

    const team = game.teams.find(t => t.name === teamName);
    if (!team) return;

    if (!team.marks) team.marks = {};
    if (correct === null) {
      delete team.marks[question];
    } else {
      team.marks[question] = correct;
    }
    saveStore();
    broadcastAdminState();
  });

  // Game flow
  socket.on('next-question', () => {
    const game = getCurrentGame();
    if (!game) return;
    if (phaseTimer) clearTimeout(phaseTimer);
    if (game.currentQuestion >= QUESTIONS_PER_GAME) return;

    game.currentQuestion++;
    runtime.phase = 'reading';
    runtime.timerEnd = null;
    saveStore();
    broadcastAll();
  });

  socket.on('start-timer', () => {
    if (runtime.phase !== 'reading') return;
    startThinkingPhase();
  });

  socket.on('add-time', () => {
    if (runtime.phase !== 'thinking' && runtime.phase !== 'writing') return;
    if (phaseTimer) clearTimeout(phaseTimer);

    const extra = 20 * 1000;
    runtime.timerEnd = Math.max(Date.now(), runtime.timerEnd || Date.now()) + extra;

    if (runtime.phase === 'thinking') {
      const remaining = runtime.timerEnd - Date.now();
      phaseTimer = setTimeout(() => startWritingPhase(), remaining);
    } else {
      const remaining = runtime.timerEnd - Date.now();
      phaseTimer = setTimeout(() => {
        runtime.phase = 'paused';
        runtime.timerEnd = null;
        broadcastAll();
      }, remaining);
    }
    broadcastAll();
  });

  socket.on('restart-timer', () => {
    if (runtime.phase !== 'thinking' && runtime.phase !== 'writing' && runtime.phase !== 'paused') return;
    if (phaseTimer) clearTimeout(phaseTimer);
    startThinkingPhase();
  });

  socket.on('reset-game', () => {
    const game = getCurrentGame();
    if (!game) return;
    if (phaseTimer) clearTimeout(phaseTimer);

    game.currentQuestion = 0;
    for (const team of game.teams) {
      team.answers = {};
    }
    runtime.phase = 'waiting';
    runtime.timerEnd = null;

    saveStore();
    broadcastAll();
  });

  socket.on('disconnect', () => {
    const conn = runtime.connectedTeams[socket.id];
    if (conn) {
      console.log(`Team disconnected: ${conn.teamName}`);
      delete runtime.connectedTeams[socket.id];
      // Team stays in game data (persisted), only socket mapping removed
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`ChGK Timer running at http://localhost:${PORT}`);
  console.log(`Admin panel: http://localhost:${PORT}/admin.html`);
});
