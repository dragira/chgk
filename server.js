const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(path.join(__dirname, 'public')));

// --- Game State ---
const game = {
  teams: {},           // { socketId: { name, answers: { questionNum: answer } } }
  currentQuestion: 0,  // 0 = not started
  totalQuestions: 36,
  questionsPerPart: 12,
  phase: 'waiting',    // waiting | reading | thinking | writing | paused
  timerEnd: null,
};

const THINK_TIME = 60;  // seconds
const WRITE_TIME = 10;  // seconds

function getPartForQuestion(num) {
  return Math.ceil(num / game.questionsPerPart);
}

function broadcastGameState() {
  const teamList = Object.values(game.teams).map(t => ({ name: t.name }));
  io.to('participants').emit('game-state', {
    currentQuestion: game.currentQuestion,
    totalQuestions: game.totalQuestions,
    part: game.currentQuestion > 0 ? getPartForQuestion(game.currentQuestion) : 0,
    phase: game.phase,
    timerEnd: game.timerEnd,
    teams: teamList,
  });
}

function broadcastAdminState() {
  const teamAnswers = Object.values(game.teams).map(t => ({
    name: t.name,
    answers: t.answers,
  }));
  io.to('admin').emit('admin-state', {
    currentQuestion: game.currentQuestion,
    totalQuestions: game.totalQuestions,
    part: game.currentQuestion > 0 ? getPartForQuestion(game.currentQuestion) : 0,
    phase: game.phase,
    timerEnd: game.timerEnd,
    teams: teamAnswers,
  });
}

function broadcastAll() {
  broadcastGameState();
  broadcastAdminState();
}

let phaseTimer = null;

function startThinkingPhase() {
  game.phase = 'thinking';
  game.timerEnd = Date.now() + THINK_TIME * 1000;
  broadcastAll();

  phaseTimer = setTimeout(() => {
    startWritingPhase();
  }, THINK_TIME * 1000);
}

function startWritingPhase() {
  game.phase = 'writing';
  game.timerEnd = Date.now() + WRITE_TIME * 1000;
  broadcastAll();

  phaseTimer = setTimeout(() => {
    game.phase = 'paused';
    game.timerEnd = null;
    broadcastAll();
  }, WRITE_TIME * 1000);
}

// --- Socket.IO ---
io.on('connection', (socket) => {
  console.log(`Connected: ${socket.id}`);

  // Participant joins
  socket.on('join-team', (teamName) => {
    if (!teamName || typeof teamName !== 'string') return;
    const sanitized = teamName.trim().substring(0, 100);
    if (!sanitized) return;

    socket.join('participants');
    game.teams[socket.id] = { name: sanitized, answers: {} };
    console.log(`Team joined: ${sanitized}`);
    broadcastAll();
  });

  // Admin joins
  socket.on('join-admin', () => {
    socket.join('admin');
    broadcastAdminState();
  });

  // Participant submits answer
  socket.on('submit-answer', (answer) => {
    const team = game.teams[socket.id];
    if (!team) return;
    if (game.phase !== 'thinking' && game.phase !== 'writing') return;
    if (game.currentQuestion === 0) return;
    if (typeof answer !== 'string') return;

    team.answers[game.currentQuestion] = answer.trim().substring(0, 500);
    broadcastAdminState();
  });

  // Admin: next question
  socket.on('next-question', () => {
    if (phaseTimer) clearTimeout(phaseTimer);

    if (game.currentQuestion >= game.totalQuestions) return;
    game.currentQuestion++;
    game.phase = 'reading';
    game.timerEnd = null;
    broadcastAll();
  });

  // Admin: start timer (after reading the question)
  socket.on('start-timer', () => {
    if (game.phase !== 'reading') return;
    startThinkingPhase();
  });

  // Admin: reset game
  socket.on('reset-game', () => {
    if (phaseTimer) clearTimeout(phaseTimer);
    game.currentQuestion = 0;
    game.phase = 'waiting';
    game.timerEnd = null;
    for (const team of Object.values(game.teams)) {
      team.answers = {};
    }
    broadcastAll();
  });

  socket.on('disconnect', () => {
    if (game.teams[socket.id]) {
      console.log(`Team left: ${game.teams[socket.id].name}`);
      delete game.teams[socket.id];
      broadcastAll();
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`ChGK Timer running at http://localhost:${PORT}`);
  console.log(`Admin panel: http://localhost:${PORT}/admin.html`);
});
