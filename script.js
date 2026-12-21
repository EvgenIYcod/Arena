"use strict";

const PLAYER = "X";
const BOT = "O";
const LINES = [
  [0, 1, 2], [3, 4, 5], [6, 7, 8],
  [0, 3, 6], [1, 4, 7], [2, 5, 8],
  [0, 4, 8], [2, 4, 6],
];
const PEER_PREFIX = "arena-ttt-";
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // без 0/O/1/I — не путаются

const cells = [...document.querySelectorAll(".cell")];
const statusEl = document.getElementById("status");
const hintEl = document.getElementById("hint");
const difficultyEl = document.getElementById("difficulty");
const difficultyWrap = document.getElementById("difficulty-wrap");
const scoreEls = {
  you: document.getElementById("score-you"),
  draws: document.getElementById("score-draws"),
  bot: document.getElementById("score-bot"),
};
const labelYou = document.getElementById("label-you");
const labelBot = document.getElementById("label-bot");
const onlinePanel = document.getElementById("online-panel");
const onlineIdle = document.getElementById("online-idle");
const onlineRoom = document.getElementById("online-room");
const onlineState = document.getElementById("online-state");
const onlineError = document.getElementById("online-error");
const roomCodeEl = document.getElementById("room-code");
const shareLinkEl = document.getElementById("share-link");
const roomInput = document.getElementById("room-input");

let mode = "bot"; // "bot" | "local" | "online"
let board = Array(9).fill("");
let currentTurn = PLAYER;
let gameOver = false;
const score = { you: 0, draws: 0, bot: 0 };

// --- Сеть (PeerJS / WebRTC) ---
let peer = null;
let conn = null;
let roomCode = null;
let isHost = false;
let myMark = PLAYER;
let peerConnected = false;

function other(mark) {
  return mark === PLAYER ? BOT : PLAYER;
}

function winnerOf(b) {
  for (const line of LINES) {
    const [a, c, d] = line;
    if (b[a] && b[a] === b[c] && b[a] === b[d]) {
      return { winner: b[a], line };
    }
  }
  return b.every(Boolean) ? { winner: "draw", line: null } : null;
}

function emptyIndexes(b) {
  return b.map((v, i) => (v ? -1 : i)).filter((i) => i !== -1);
}

function randomMove(b) {
  const empty = emptyIndexes(b);
  return empty[Math.floor(Math.random() * empty.length)];
}

function tacticalMove(b, me, foe) {
  for (const i of emptyIndexes(b)) {
    b[i] = me;
    const wins = winnerOf(b)?.winner === me;
    b[i] = "";
    if (wins) return i;
  }
  for (const i of emptyIndexes(b)) {
    b[i] = foe;
    const foeWins = winnerOf(b)?.winner === foe;
    b[i] = "";
    if (foeWins) return i;
  }
  return null;
}

function minimax(b, isBotTurn) {
  const result = winnerOf(b);
  if (result) {
    if (result.winner === BOT) return { score: 10 };
    if (result.winner === PLAYER) return { score: -10 };
    return { score: 0 };
  }
  const moves = emptyIndexes(b);
  if (isBotTurn) {
    let best = { score: -Infinity };
    for (const i of moves) {
      b[i] = BOT;
      const s = minimax(b, false).score;
      b[i] = "";
      if (s > best.score) best = { score: s, index: i };
    }
    return best;
  }
  let best = { score: Infinity };
  for (const i of moves) {
    b[i] = PLAYER;
    const s = minimax(b, true).score;
    b[i] = "";
    if (s < best.score) best = { score: s, index: i };
  }
  return best;
}

function botMove() {
  if (mode !== "bot" || gameOver) return;
  const difficulty = difficultyEl.value;
  let index;
  if (difficulty === "easy") {
    index = randomMove(board);
  } else if (difficulty === "medium") {
    index = tacticalMove(board, BOT, PLAYER) ?? randomMove(board);
  } else {
    index = minimax(board, true).index;
  }
  place(index, BOT);
}

function renderScore() {
  scoreEls.you.textContent = score.you;
  scoreEls.draws.textContent = score.draws;
  scoreEls.bot.textContent = score.bot;
}

function highlight(line) {
  if (!line) return;
  line.forEach((i) => cells[i].classList.add("win"));
}

function updateStatus() {
  if (gameOver) return; // текст результата ставит place()
  if (mode === "bot") {
    statusEl.textContent = currentTurn === PLAYER ? "Ваш ход — поставьте ✕" : "Ход бота…";
  } else if (mode === "local") {
    statusEl.textContent = currentTurn === PLAYER ? "Ход ✕ (первый игрок)" : "Ход ○ (второй игрок)";
  } else {
    if (!peerConnected) {
      statusEl.textContent = "Ожидание соперника…";
    } else {
      statusEl.textContent = currentTurn === myMark
        ? "Ваш ход — поставьте " + (myMark === PLAYER ? "✕" : "○")
        : "Ход соперника…";
    }
  }
  refreshCells();
}

function refreshCells() {
  cells.forEach((cell, i) => {
    if (board[i]) {
      cell.disabled = true;
      return;
    }
    if (gameOver) {
      cell.disabled = true;
      return;
    }
    if (mode === "bot") {
      cell.disabled = currentTurn !== PLAYER;
    } else if (mode === "local") {
      cell.disabled = false;
    } else {
      cell.disabled = !peerConnected || currentTurn !== myMark;
    }
  });
}

function place(index, mark) {
  if (board[index] || gameOver) return;
  board[index] = mark;
  const cell = cells[index];
  cell.textContent = mark === PLAYER ? "✕" : "○";
  cell.classList.add(mark.toLowerCase());
  cell.disabled = true;

  const result = winnerOf(board);
  if (!result) {
    currentTurn = other(mark);
    updateStatus();
    if (mode === "bot" && currentTurn === BOT) {
      setTimeout(botMove, 350);
    }
    return;
  }

  gameOver = true;
  cells.forEach((c) => (c.disabled = true));

  if (result.winner === "draw") {
    score.draws++;
    statusEl.textContent = "Ничья! Попробуйте ещё раз 🤝";
  } else {
    const isMine = mode === "online" ? result.winner === myMark : result.winner === PLAYER;
    if (isMine) {
      score.you++;
      statusEl.textContent = mode === "local" ? "Победил ✕! 🎉" : "Вы победили! 🎉";
    } else {
      score.bot++;
      statusEl.textContent = mode === "local" ? "Победил ○! 🎉" : "Победил соперник 😢";
    }
    highlight(result.line);
  }
  renderScore();
}

function newGameLocal() {
  board = Array(9).fill("");
  currentTurn = PLAYER;
  gameOver = false;
  cells.forEach((c) => {
    c.textContent = "";
    c.className = "cell";
  });
  updateStatus();
}

function newGame() {
  newGameLocal();
  if (mode === "online" && peerConnected) {
    send({ type: "restart" });
  }
}

// ---------- Сеть ----------

function generateCode() {
  let code = "";
  for (let i = 0; i < 4; i++) {
    code += CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)];
  }
  return code;
}

function roomUrl(code) {
  return `${location.origin}${location.pathname}?room=${code}`;
}

function showOnlineError(msg) {
  onlineError.textContent = msg;
  onlineError.hidden = !msg;
}

function setOnlineUI(state) {
  // state: "idle" | "room"
  onlineIdle.hidden = state !== "idle";
  onlineRoom.hidden = state !== "room";
}

function send(msg) {
  if (conn && conn.open) conn.send(msg);
}

function sendSync() {
  send({ type: "sync", board, currentTurn, gameOver, score: { ...score } });
}

function handlePeerData(data) {
  if (!data || typeof data !== "object") return;
  if (data.type === "move") {
    place(data.index, other(myMark));
  } else if (data.type === "restart") {
    newGameLocal();
  } else if (data.type === "resetScore") {
    score.you = score.draws = score.bot = 0;
    renderScore();
  } else if (data.type === "sync") {
    board = [...data.board];
    currentTurn = data.currentTurn;
    gameOver = data.gameOver;
    Object.assign(score, data.score);
    cells.forEach((c, i) => {
      c.textContent = board[i] === PLAYER ? "✕" : board[i] === BOT ? "○" : "";
      c.className = "cell" + (board[i] ? " " + board[i].toLowerCase() : "");
    });
    renderScore();
    updateStatus();
  } else if (data.type === "hello") {
    if (isHost) sendSync();
  }
}

function setupConn(c) {
  conn = c;
  c.on("open", () => {
    peerConnected = true;
    onlineState.textContent = isHost
      ? "Соперник подключился! Вы играете за ✕ — ваш ход."
      : "Вы подключились! Вы играете за ○ — ход за соперником.";
    updateStatus();
    if (!isHost) send({ type: "hello" });
    else sendSync();
  });
  c.on("data", handlePeerData);
  c.on("close", () => {
    peerConnected = false;
    onlineState.textContent = "Соперник отключился. Комната закрыта.";
    updateStatus();
  });
  c.on("error", () => showOnlineError("Ошибка соединения с соперником."));
}

function createRoom() {
  showOnlineError("");
  if (typeof Peer === "undefined") {
    showOnlineError("Не удалось загрузить сетевой модуль. Проверьте интернет и обновите страницу.");
    return;
  }
  disconnectPeer();
  isHost = true;
  myMark = PLAYER;
  roomCode = generateCode();
  newGameLocal();
  setOnlineUI("room");
  roomCodeEl.textContent = roomCode;
  shareLinkEl.value = roomUrl(roomCode);
  onlineState.textContent = "Создаём комнату…";
  updateStatus();

  peer = new Peer(PEER_PREFIX + roomCode);
  peer.on("open", () => {
    onlineState.textContent = "Ждём соперника… Отправьте ему ссылку выше 👆";
  });
  peer.on("connection", (c) => setupConn(c));
  peer.on("error", (err) => {
    if (err.type === "unavailable-id") {
      createRoom(); // код занят — сгенерировать другой
    } else if (err.type === "network" || err.type === "server-error") {
      showOnlineError("Не удалось подключиться к серверу. Проверьте интернет и попробуйте ещё раз.");
      onlineState.textContent = "Ошибка подключения.";
    } else {
      showOnlineError("Ошибка сети: " + (err.message || err.type));
    }
  });
}

function joinRoom(code) {
  showOnlineError("");
  code = (code || "").toUpperCase().trim();
  if (!code) {
    showOnlineError("Введите код комнаты.");
    return;
  }
  if (typeof Peer === "undefined") {
    showOnlineError("Не удалось загрузить сетевой модуль. Проверьте интернет и обновите страницу.");
    return;
  }
  disconnectPeer();
  isHost = false;
  myMark = BOT;
  roomCode = code;
  newGameLocal();
  setOnlineUI("room");
  roomCodeEl.textContent = code;
  shareLinkEl.value = roomUrl(code);
  onlineState.textContent = "Подключаемся к комнате…";
  updateStatus();

  peer = new Peer();
  peer.on("open", () => {
    const c = peer.connect(PEER_PREFIX + code, { reliable: true });
    setupConn(c);
  });
  peer.on("error", (err) => {
    if (err.type === "peer-unavailable") {
      showOnlineError("Комната не найдена. Проверьте код и что друг ещё в игре.");
      onlineState.textContent = "Комната не найдена.";
    } else if (err.type === "network" || err.type === "server-error") {
      showOnlineError("Не удалось подключиться к серверу. Проверьте интернет и попробуйте ещё раз.");
      onlineState.textContent = "Ошибка подключения.";
    } else {
      showOnlineError("Ошибка сети: " + (err.message || err.type));
    }
  });
}

function disconnectPeer() {
  peerConnected = false;
  try { if (conn) conn.close(); } catch (_) {}
  try { if (peer) peer.destroy(); } catch (_) {}
  peer = null;
  conn = null;
  roomCode = null;
}

// ---------- Режимы ----------

const HINTS = {
  bot: "Совет: в режиме «Сложно» бот не проиграет — максимум, на что можно рассчитывать, это ничья 😉",
  local: "Играете вдвоём на одном устройстве: ✕ ходит первым, затем ○.",
  online: "Отправьте ссылку другу — он откроет её и сразу попадёт в вашу комнату. Вы — ✕, друг — ○.",
};

function setMode(next) {
  if (next === mode && next !== "online") {
    // повторный клик по активному режиму — просто новая игра
    newGame();
    return;
  }
  disconnectPeer();
  mode = next;
  document.querySelectorAll(".mode-btn").forEach((b) =>
    b.classList.toggle("active", b.dataset.mode === next)
  );
  onlinePanel.hidden = next !== "online";
  difficultyWrap.style.display = next === "bot" ? "" : "none";
  hintEl.textContent = HINTS[next];

  if (next === "bot") {
    labelYou.textContent = "Вы";
    labelBot.textContent = "Бот";
  } else if (next === "local") {
    labelYou.textContent = "✕";
    labelBot.textContent = "○";
  } else {
    labelYou.textContent = "Вы";
    labelBot.textContent = "Соперник";
    setOnlineUI("idle");
    showOnlineError("");
  }
  newGameLocal();
}

// ---------- События ----------

cells.forEach((cell) => {
  cell.addEventListener("click", () => {
    const index = Number(cell.dataset.index);
    if (gameOver || board[index]) return;
    if (mode === "bot" && currentTurn !== PLAYER) return;
    if (mode === "online" && (!peerConnected || currentTurn !== myMark)) return;
    place(index, mode === "local" ? currentTurn : mode === "bot" ? PLAYER : myMark);
    if (mode === "online") send({ type: "move", index });
  });
});

document.querySelectorAll(".mode-btn").forEach((btn) => {
  btn.addEventListener("click", () => setMode(btn.dataset.mode));
});

document.getElementById("restart").addEventListener("click", newGame);
document.getElementById("reset-score").addEventListener("click", () => {
  score.you = score.draws = score.bot = 0;
  renderScore();
  if (mode === "online" && peerConnected) send({ type: "resetScore" });
  newGame();
});
difficultyEl.addEventListener("change", () => { if (mode === "bot") newGame(); });

document.getElementById("open-tab").addEventListener("click", () => {
  window.open(location.href, "_blank", "noopener");
});

document.getElementById("create-room").addEventListener("click", createRoom);
document.getElementById("join-room").addEventListener("click", () => joinRoom(roomInput.value));
roomInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") joinRoom(roomInput.value);
});
document.getElementById("leave-room").addEventListener("click", () => {
  disconnectPeer();
  setOnlineUI("idle");
  newGameLocal();
});
document.getElementById("copy-link").addEventListener("click", async () => {
  const btn = document.getElementById("copy-link");
  try {
    await navigator.clipboard.writeText(shareLinkEl.value);
  } catch (_) {
    shareLinkEl.select();
    document.execCommand("copy");
  }
  const old = btn.textContent;
  btn.textContent = "Скопировано ✓";
  setTimeout(() => (btn.textContent = old), 1500);
});

// Автоподключение по ссылке ?room=XXXX
const params = new URLSearchParams(location.search);
const roomFromUrl = params.get("room");
if (roomFromUrl) {
  setMode("online");
  joinRoom(roomFromUrl);
} else {
  renderScore();
  updateStatus();
}
