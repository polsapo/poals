const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const { v4: uuidv4 } = require('uuid');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*' }
});

app.use(express.static(path.join(__dirname)));

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

// ── Lobby store ──────────────────────────────────────────────────
// lobbies[code] = {
//   code, hostId, players: { socketId: { id, name, ready, squad, eliminated, roundsWon } },
//   state: 'waiting' | 'drafting' | 'playing' | 'finished',
//   bracket: [...rounds],
//   currentRound: 0,
//   feed: [...strings]
// }
const lobbies = {};

function getLobby(code) { return lobbies[code]; }

function broadcastLobby(code) {
  const lobby = getLobby(code);
  if (!lobby) return;
  const safe = {
    code: lobby.code,
    state: lobby.state,
    hostId: lobby.hostId,
    players: Object.values(lobby.players).map(p => ({
      id: p.id,
      name: p.name,
      ready: p.ready,
      hasSquad: !!p.squad,
      eliminated: p.eliminated
    })),
    feed: lobby.feed
  };
  io.to(code).emit('lobby_update', safe);
}

function rnd(a, b) { return Math.floor(Math.random() * (b - a + 1)) + a; }
function sh(a) {
  const b = [...a];
  for (let i = b.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [b[i], b[j]] = [b[j], b[i]];
  }
  return b;
}

// ── Match engine (server-side) ───────────────────────────────────
function simMatch(squadA, squadB) {
  // squadA/B: array of {rating, cat} objects
  const avg = arr => arr.length ? arr.reduce((s, p) => s + p.rating, 0) / arr.length : 75;

  const cats = sq => ({
    GK: sq.filter(p => p.cat === 'GK'),
    DEF: sq.filter(p => p.cat === 'DEF'),
    MID: sq.filter(p => p.cat === 'MID'),
    ATT: sq.filter(p => p.cat === 'ATT'),
  });

  const power = (sq) => {
    const c = cats(sq);
    const nDef = c.DEF.length, nAtt = c.ATT.length;
    const defBal = nDef >= 2 ? 1.0 : nDef === 1 ? 0.82 : 0.70;
    const attBal = nAtt >= 2 ? 1.0 : nAtt === 1 ? 0.88 : 0.78;
    const attack = (avg(c.ATT) * 0.6 + avg(c.MID) * 0.4) * attBal;
    const defence = (avg(c.GK) * 0.45 + avg(c.DEF) * 0.55) * defBal;
    return { attack, defence };
  };

  const pa = power(squadA);
  const pb = power(squadB);

  const winP_A = Math.min(0.83, Math.max(0.13,
    0.5 + (pa.attack - pb.defence) * 0.028 * 0.6
        + (pa.defence - pb.attack) * 0.018 * 0.4
  ));

  const rand = Math.random();
  const win = rand < winP_A;
  const draw = !win && rand < winP_A + 0.12;

  const maxG = 4;
  let goalsA = 0, goalsB = 0;
  if (win) {
    goalsA = rnd(1, maxG); goalsB = rnd(0, Math.max(0, goalsA - 1));
  } else if (draw) {
    goalsA = rnd(0, 2); goalsB = goalsA;
  } else {
    goalsB = rnd(1, maxG); goalsA = rnd(0, Math.max(0, goalsB - 1));
  }

  // Penalties if draw
  let penWinA = false, penA = 0, penB = 0;
  if (draw) {
    let round = 0, takerIdx = 0;
    while (true) {
      const ms = Math.random() < 0.72; if (ms) penA++;
      const os = Math.random() < 0.72; if (os) penB++;
      takerIdx++; round++;
      if (round >= 5) { if (penA !== penB) break; }
      else { const left = 5 - round; if (penA > penB + left || penB > penA + left) break; }
      if (round > 20) break;
    }
    penWinA = penA > penB;
  }

  const winnerA = win || (draw && penWinA);
  return {
    goalsA, goalsB, draw, penA, penB, penWinA,
    winnerA,
    scoreStr: `${goalsA}–${goalsB}${draw ? ` (${penWinA ? penA + '–' + penB : penB + '–' + penA} pens)` : ''}`
  };
}

// ── Bracket engine ───────────────────────────────────────────────
function buildBracket(playerIds) {
  // Pad to power of 2 if needed, shuffle
  const shuffled = sh([...playerIds]);
  // Pair them up for RO16 (up to 16 players → 8 matches)
  const matches = [];
  for (let i = 0; i < shuffled.length; i += 2) {
    if (shuffled[i + 1]) {
      matches.push({ a: shuffled[i], b: shuffled[i + 1], winner: null, result: null });
    } else {
      // bye — auto advance
      matches.push({ a: shuffled[i], b: null, winner: shuffled[i], result: 'bye' });
    }
  }
  return matches;
}

async function playRound(lobby) {
  const code = lobby.code;
  const roundNames = ['Round of 16', 'Quarter-final', 'Semi-final', 'Final'];
  const roundName = roundNames[Math.min(lobby.currentRound, roundNames.length - 1)];
  const matches = lobby.bracket;

  lobby.feed.push(`⚽ ${roundName} — ${matches.length} match${matches.length !== 1 ? 'es' : ''}`);
  broadcastLobby(code);

  // Delay for drama
  await new Promise(r => setTimeout(r, 1500));

  const winners = [];

  for (const match of matches) {
    if (match.result === 'bye') {
      const wp = lobby.players[match.winner];
      lobby.feed.push(`${wp ? wp.name : '?'} advances (bye)`);
      winners.push(match.winner);
      broadcastLobby(code);
      continue;
    }

    const pa = lobby.players[match.a];
    const pb = lobby.players[match.b];
    if (!pa || !pb) continue;

    const squadA = pa.squad || generateRandomSquad();
    const squadB = pb.squad || generateRandomSquad();

    await new Promise(r => setTimeout(r, 800));

    const result = simMatch(squadA, squadB);
    match.result = result;
    match.winner = result.winnerA ? match.a : match.b;

    const winnerName = result.winnerA ? pa.name : pb.name;
    const loserName = result.winnerA ? pb.name : pa.name;

    lobby.feed.push(`${pa.name} ${result.goalsA}–${result.goalsB} ${pb.name}${result.draw ? ` (pens ${result.penA}–${result.penB})` : ''}`);

    // Mark loser eliminated
    const loserId = result.winnerA ? match.b : match.a;
    const loserPlayer = lobby.players[loserId];
    if (loserPlayer) loserPlayer.eliminated = true;

    winners.push(match.winner);
    broadcastLobby(code);
  }

  await new Promise(r => setTimeout(r, 1000));

  if (winners.length === 1) {
    // Tournament over
    const champion = lobby.players[winners[0]];
    lobby.feed.push(`🏆 ${champion ? champion.name : '?'} wins the Kurt Cup!`);
    lobby.state = 'finished';
    broadcastLobby(code);
    io.to(code).emit('tournament_over', { winner: champion ? champion.name : '?' });
    return;
  }

  // Next round
  lobby.currentRound++;
  lobby.bracket = buildBracket(winners);
  await playRound(lobby);
}

function generateRandomSquad() {
  // Fallback squad for players who didn't finish drafting — all commons
  const cats = ['GK', 'DEF', 'DEF', 'MID', 'ATT'];
  return cats.map(cat => ({ rating: rnd(75, 82), cat }));
}

// ── Socket handlers ──────────────────────────────────────────────
io.on('connection', (socket) => {
  console.log('connected:', socket.id);

  // Create lobby
  socket.on('create_lobby', (cb) => {
    const code = Math.random().toString(36).substring(2, 8).toUpperCase();
    lobbies[code] = {
      code,
      hostId: socket.id,
      players: {},
      state: 'waiting',
      bracket: [],
      currentRound: 0,
      feed: []
    };
    socket.join(code);
    socket.data.lobbyCode = code;
    cb({ code });
  });

  // Join lobby
  socket.on('join_lobby', ({ code }, cb) => {
    const lobby = getLobby(code);
    if (!lobby) return cb({ error: 'Lobby not found' });
    if (lobby.state !== 'waiting') return cb({ error: 'Game already started' });
    if (Object.keys(lobby.players).length >= 16) return cb({ error: 'Lobby full (max 16)' });
    socket.join(code);
    socket.data.lobbyCode = code;
    cb({ ok: true, isHost: socket.id === lobby.hostId });
    broadcastLobby(code);
  });

  // Set name + ready
  socket.on('ready_up', ({ code, name }) => {
    const lobby = getLobby(code);
    if (!lobby) return;
    lobby.players[socket.id] = {
      id: socket.id,
      name: name || 'Anonymous',
      ready: true,
      squad: null,
      eliminated: false
    };
    lobby.feed.push(`${name} joined the lobby`);
    broadcastLobby(code);

    // Auto-start if all ready and >= 2 players
    const players = Object.values(lobby.players);
    if (players.length >= 2 && players.every(p => p.ready)) {
      startGame(lobby);
    }
  });

  // Host force start
  socket.on('host_start', ({ code }) => {
    const lobby = getLobby(code);
    if (!lobby || socket.id !== lobby.hostId) return;
    if (Object.keys(lobby.players).length < 2) {
      socket.emit('error_msg', 'Need at least 2 players to start');
      return;
    }
    startGame(lobby);
  });

  // Submit squad after drafting
  socket.on('submit_squad', ({ code, squad }) => {
    const lobby = getLobby(code);
    if (!lobby) return;
    const player = lobby.players[socket.id];
    if (!player) return;
    player.squad = squad; // array of {rating, cat, name, tier}
    lobby.feed.push(`${player.name} is ready`);
    broadcastLobby(code);

    // Check if all have submitted
    const players = Object.values(lobby.players);
    if (players.every(p => p.squad)) {
      beginTournament(lobby);
    }
  });

  // Host force start tournament (even if some haven't submitted)
  socket.on('host_start_tournament', ({ code }) => {
    const lobby = getLobby(code);
    if (!lobby || socket.id !== lobby.hostId) return;
    beginTournament(lobby);
  });

  socket.on('disconnect', () => {
    const code = socket.data.lobbyCode;
    if (!code) return;
    const lobby = getLobby(code);
    if (!lobby) return;
    const player = lobby.players[socket.id];
    if (player) {
      lobby.feed.push(`${player.name} disconnected`);
      delete lobby.players[socket.id];
    }
    if (Object.keys(lobby.players).length === 0) {
      delete lobbies[code];
    } else {
      broadcastLobby(code);
    }
  });
});

function startGame(lobby) {
  lobby.state = 'drafting';
  lobby.feed.push('🎮 Game started — everyone draft your squad!');
  broadcastLobby(lobby.code);
  io.to(lobby.code).emit('start_drafting');

  // Auto-start tournament after 3 minutes if not everyone submits
  setTimeout(() => {
    if (lobby.state === 'drafting') {
      beginTournament(lobby);
    }
  }, 3 * 60 * 1000);
}

function beginTournament(lobby) {
  if (lobby.state === 'playing') return;
  lobby.state = 'playing';

  // Fill missing squads with randoms
  Object.values(lobby.players).forEach(p => {
    if (!p.squad) p.squad = generateRandomSquad();
  });

  const playerIds = Object.keys(lobby.players);
  lobby.bracket = buildBracket(playerIds);
  lobby.currentRound = 0;
  lobby.feed.push('🏆 Kurt Cup begins!');
  broadcastLobby(lobby.code);
  io.to(lobby.code).emit('tournament_starting');

  playRound(lobby);
}

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`POALS server running on port ${PORT}`));
