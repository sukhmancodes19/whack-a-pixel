// game.js - Whack-a-Pixel: hit the RED pixels, leave the GREEN ones alone.
// Move your fist to aim, bump it towards the camera to hit.
import { FIST, FONT, PICTURES } from "./art.js";
import { HandTracker } from "./tracker.js";

// ------------------------------------------------------------ settings
const WIDTH = 320, HEIGHT = 180;     // drawn tiny, then enlarged = pixel look
const BOARD_WIDTH = 248;             // board on the left, score panel on the right
const ROUND_SECONDS = 60;
const HOLD_TO_START = 1.2;           // resting the hammer on START also works
const STICKY = 8;                    // how far past a hole's edge before the aim moves on
const HELP = 6;                      // a red this close to your aim still counts
const TILE_GAP = 3;                  // empty space around each hole, on every side
const BONUS_EVERY = [8, 12];         // seconds between bonus pixels (shortest, longest)
const MISS_PENALTY = 3;
const QUICK_BONUS = { PERFECT: 3, GREAT: 1, OK: 0 };
const COMBO_FOR_DOUBLE = 10;         // this many reds in a row = points x2

// gap = seconds between groups, stay = how long pixels stay up (1 = normal),
// group = how many pop up together. Every group has a red AND a green.
const LEVELS = [
  { gap: 1.15, stay: 1.00, group: [2, 2] },
  { gap: 1.15, stay: 0.86, group: [2, 4] },
  { gap: 1.15, stay: 0.74, group: [3, 5] },
];

const COLUMNS = 4, ROWS = 3, CELL_WIDTH = 56, CELL_HEIGHT = 52;
const BOARD_LEFT = 12, BOARD_TOP = 12;

const INK = [16, 28, 38], BOARD = [52, 88, 158], BOARD_LIGHT = [72, 112, 186];
const BOARD_DARK = [32, 56, 110], HOLE = [16, 30, 66], RAY = [104, 146, 214];
const SLATE = [74, 92, 112], LAMP_OFF = [44, 62, 76], LABEL = [150, 186, 240];
const WHITE = [255, 248, 232], CORAL = [255, 100, 78], PINK = [255, 146, 178];
const BLUE = [70, 110, 240], GOLD = [255, 212, 58], WOOD = [176, 108, 58];
const RED = [232, 40, 52], GREEN = [112, 232, 96];

// Prizes, smallest first. Change the names to whatever you want to give.
const PRIZES = [
  { score: 200, name: "BRONZE CUP", color: [222, 136, 72], picture: "cup" },
  { score: 400, name: "SILVER CUP", color: [206, 218, 230], picture: "cup" },
  { score: 600, name: "GOLD CROWN", color: GOLD, picture: "crown" },
];
const ACCURACY_BONUS = [[90, 50], [75, 25]];   // [accuracy in %, points], best first

const KINDS = {
  red: { points: 5, life: 1.7, color: RED },         // hit these
  green: { points: -15, life: 1.8, color: GREEN },   // do not hit these
  bonus: { points: 20, life: 1.4, color: GOLD },     // rare and quick; missing it costs nothing
};

// ------------------------------------------------------------ helpers
const canvas = document.getElementById("screen");
let ctx = canvas.getContext("2d");
const random = (low, high) => low + Math.random() * (high - low);
const randomInt = (low, high) => Math.floor(random(low, high + 1));
const pick = list => list[Math.floor(Math.random() * list.length)];
const css = color => `rgb(${color.join(",")})`;
const shade = (color, amount) => color.map(c => Math.min(255, Math.floor(c * amount)));
const MIDDLE = BOARD_WIDTH / 2;

function fill(color, x, y, w, h) {
  ctx.fillStyle = css(color);
  ctx.fillRect(Math.floor(x), Math.floor(y), Math.floor(w), Math.floor(h));
}

const letterRows = letter => (FONT[letter.toUpperCase()] ?? FONT["?"]).split("/");
const textWidth = (text, size = 1) =>
  [...text].reduce((sum, letter) => sum + letterRows(letter)[0].length + 1, 0) * size - size;

function biggestSize(text, width, most) {
  while (most > 1 && textWidth(text, most) > width) most--;
  return most;
}

function drawText(text, x, y, color, size = 1, { center = false, shadow = false } = {}) {
  if (center) x -= Math.floor(textWidth(text, size) / 2);
  if (shadow) drawText(text, x + size, y + size, INK, size);
  for (const letter of text) {
    const rows = letterRows(letter);
    rows.forEach((row, r) => [...row].forEach((dot, c) => {
      if (dot === "#") fill(color, x + c * size, y + r * size, size, size);
    }));
    x += (rows[0].length + 1) * size;
  }
}
const POSTER = { center: true, shadow: true };

function drawPicture(name, x, y, color, size) {
  const rows = PICTURES[name];
  const left = x - Math.floor(rows[0].length * size / 2);
  const top = y - Math.floor(rows.length * size / 2);
  for (const [paint, grow] of [[INK, size > 2 ? 1 : 0], [color, 0]]) {   // outline first
    rows.forEach((row, r) => [...row].forEach((dot, c) => {
      if (dot === "#") fill(paint, left + c * size - grow, top + r * size - grow,
                            size + 2 * grow, size + 2 * grow);
    }));
  }
  if (size > 2) fill(WHITE, left + 3 * size, top + 5 * size, size, 2 * size);
}

const FIST_COLORS = { o: INK, l: [255, 232, 130], s: GOLD, d: [214, 160, 30], w: WHITE };
function drawFist(x, y, size) {        // middle at (x, y)
  const left = Math.round(x - FIST[0].length * size / 2), top = Math.round(y - FIST.length * size / 2);
  FIST.forEach((row, r) => [...row].forEach((dot, c) => {
    if (dot !== ".") fill(FIST_COLORS[dot], left + c * size, top + r * size, size, size);
  }));
}
// How far a repeating bump has come at this moment: 0 = pulled back, 1 = at the camera
const bumpAt = seconds => Math.max(0, Math.sin(seconds * 4)) ** 2;

function makeCanvas(width, height, draw) {
  const picture = document.createElement("canvas");
  picture.width = width;
  picture.height = height;
  const old = ctx;
  ctx = picture.getContext("2d", { willReadFrequently: true });
  draw(ctx);
  ctx = old;
  return picture;
}

// Turn a small picture without blurring it (degrees, anticlockwise).
function turned(picture, degrees) {
  const angle = degrees * Math.PI / 180, cos = Math.cos(angle), sin = Math.sin(angle);
  const { width: w, height: h } = picture;
  const newW = Math.ceil(Math.abs(w * cos) + Math.abs(h * sin));
  const newH = Math.ceil(Math.abs(w * sin) + Math.abs(h * cos));
  const from = picture.getContext("2d").getImageData(0, 0, w, h);
  return makeCanvas(newW, newH, target => {
    const to = target.createImageData(newW, newH);
    for (let y = 0; y < newH; y++) for (let x = 0; x < newW; x++) {
      const dx = x + 0.5 - newW / 2, dy = y + 0.5 - newH / 2;
      const sx = Math.floor(dx * cos - dy * sin + w / 2);
      const sy = Math.floor(dx * sin + dy * cos + h / 2);
      if (sx < 0 || sy < 0 || sx >= w || sy >= h) continue;
      const i = (sy * w + sx) * 4;
      to.data.set(from.data.subarray(i, i + 4), (y * newW + x) * 4);
    }
    target.putImageData(to, 0, 0);
  });
}

// ------------------------------------------------------------ sounds
let audio = null;
const SOUNDS = {                       // [frequency, seconds]
  red: [[660, 0.04], [990, 0.07]],
  green: [[150, 0.10], [90, 0.18]],
  bonus: [[784, 0.05], [1047, 0.05], [1319, 0.05], [1568, 0.14]],
  tick: [[440, 0.05]],
  start: [[523, 0.07], [659, 0.07], [784, 0.12]],
  prize: [[523, 0.10], [523, 0.06], [523, 0.06], [698, 0.16], [880, 0.16], [1047, 0.40]],
  end: [[784, 0.10], [659, 0.10], [523, 0.22]],
};

function turnOnSound() {               // browsers only allow this after a click or key
  try {
    audio ??= new AudioContext();
    audio.resume();
  } catch { audio = null; }
}

function playSound(name) {
  if (!audio || audio.state !== "running") return;
  let time = audio.currentTime;
  for (const [frequency, seconds] of SOUNDS[name]) {
    const beep = audio.createOscillator(), volume = audio.createGain();
    beep.type = "square";
    beep.frequency.value = frequency;
    volume.gain.setValueAtTime(0.09, time);
    volume.gain.linearRampToValueAtTime(0, time + seconds);
    beep.connect(volume).connect(audio.destination);
    beep.start(time);
    beep.stop(time + seconds);
    time += seconds;
  }
}

// ------------------------------------------------------------ the board
const cellBox = (column, row) => ({
  left: BOARD_LEFT + column * CELL_WIDTH,
  top: BOARD_TOP + row * CELL_HEIGHT,
  centerX: BOARD_LEFT + column * CELL_WIDTH + CELL_WIDTH / 2,
  bottom: BOARD_TOP + (row + 1) * CELL_HEIGHT,
});

function drawBlock(color, x, bottom, height = 30, flash = false, star = false) {
  const left = x - 15, top = bottom - height;
  if (flash) color = WHITE;
  fill(INK, left - 2, top - 2, 34, height + 2);
  fill(color, left, top, 30, height);
  fill(shade(color, 0.62), left + 26, top + 6, 4, height - 6);
  fill(shade(color, 1.35), left, top, 30, 6);
  if (height >= 20) {
    fill(WHITE, left + 4, top + 9, 4, 4);
    fill(WHITE, left + 4, top + 15, 4, 2);
    if (star) {                        // the bonus pixel has a white star
      const y = top + 18;
      for (const [dx, dy, w, h] of [[-1, -8, 3, 16], [-8, -1, 17, 3], [-4, -4, 9, 9]]) fill(WHITE, x + dx, y + dy, w, h);
    }
  }
}

class Pixel {
  age = 0;
  squash = null;                       // counts down after being hit

  constructor(kind, column, row, stay) {
    Object.assign(this, { kind, column, row, box: cellBox(column, row) }, KINDS[kind]);
    this.life = Math.max(0.75, KINDS[kind].life * stay);
  }

  howFarUp() {                         // 0 = hidden in the hole, 1 = fully up
    return Math.max(0, Math.min(1, this.age / 0.10, (this.life - this.age) / 0.15));
  }

  draw() {
    const ground = this.box.bottom - 8;
    if (this.squash !== null) {
      drawBlock(this.color, this.box.centerX, ground, 9, this.squash > 0.06);
      return;
    }
    ctx.save();                        // hide the part that is still in the hole
    ctx.beginPath();
    ctx.rect(this.box.left, this.box.top - 4, CELL_WIDTH, ground - this.box.top + 4);
    ctx.clip();
    const wobble = this.kind === "bonus" ? Math.round(Math.sin(this.age * 25)) : 0;
    drawBlock(this.color, this.box.centerX + wobble, ground + Math.floor(34 * (1 - this.howFarUp())),
              30, false, this.kind === "bonus");
    ctx.restore();
  }
}

const boardPicture = makeCanvas(WIDTH, HEIGHT, () => {
  fill(BOARD_DARK, 0, 0, WIDTH, HEIGHT);
  for (let column = 0; column < COLUMNS; column++) for (let row = 0; row < ROWS; row++) {
    const { left, top, bottom } = cellBox(column, row);
    fill((column + row) % 2 ? BOARD : BOARD_LIGHT, left + TILE_GAP, top + TILE_GAP,
         CELL_WIDTH - 2 * TILE_GAP, CELL_HEIGHT - 2 * TILE_GAP);
    fill(BOARD_DARK, left + 6, bottom - 22, 44, 16);
    fill(HOLE, left + 8, bottom - 20, 40, 12);
    fill(INK, left + 8, bottom - 20, 40, 4);
  }
});

const hammer = makeCanvas(26, 34, () => {
  fill(INK, 10, 10, 7, 24);
  fill(WOOD, 11, 12, 5, 21);
  fill(INK, 0, 0, 26, 15);
  fill(GOLD, 1, 1, 24, 13);
  fill(shade(GOLD, 0.65), 1, 10, 24, 4);
  fill(WHITE, 1, 1, 4, 13);
  fill(WHITE, 21, 1, 4, 13);
});
const hammerUp = turned(hammer, -30), hammerDown = turned(hammer, 60);

// ------------------------------------------------------------ the game
const BEST_KEY = "whack-a-pixel-best";
function loadBest() {
  try { return Number(localStorage.getItem(BEST_KEY)) || 0; } catch { return 0; }
}
function saveBest(score) {
  try { localStorage.setItem(BEST_KEY, score); } catch { /* private window: not saved */ }
}

class Game {
  state = "title";                     // title -> countdown -> playing -> (prize) -> over
  tracker = null;                      // the camera, once START has been pressed
  useMouse = false;                    // only a backup, if the camera cannot work
  problem = "";                        // short reason why the camera did not start
  pointer = null;                      // where the mouse or touch is
  finger = null;
  clock = 0;
  shake = 0;
  swing = 0;
  swingSpot = null;
  target = null;                       // the hole the hammer is aiming at
  hold = 0;
  bits = [];
  popups = [];
  best = loadBest();

  constructor() { this.resetRound(); }

  resetRound() {
    Object.assign(this, {
      score: 0, combo: 0, bestCombo: 0, hits: 0, missed: 0, greenHits: 0, bonus: 0,
      prize: -1, banner: { text: "", time: 0, color: WHITE }, prizeTime: 0,
      timeLeft: ROUND_SECONDS, countdown: 3, nextGroup: 0, nextBonus: random(5, 8), pixels: [], lastCell: "",
      newRecord: false,
    });
  }

  multiplier() { return this.combo >= COMBO_FOR_DOUBLE ? 2 : 1; }
  level() {
    const passed = 1 - this.timeLeft / ROUND_SECONDS;
    return Math.min(LEVELS.length - 1, Math.floor(passed * LEVELS.length));
  }
  accuracy() {
    const total = this.hits + this.missed + this.greenHits;
    return total ? Math.round(100 * this.hits / total) : 0;
  }

  changeScore(points) {
    this.score = Math.max(0, this.score + points);
    // A prize that has been reached is kept, even if points are lost later.
    PRIZES.forEach((prize, number) => {
      if (this.score >= prize.score && number > this.prize) {
        this.prize = number;
        this.banner = { text: prize.name + "!", time: 1.6, color: prize.color };
        playSound("start");
      }
    });
  }

  start() {
    this.resetRound();
    this.state = "countdown";
    playSound("start");
  }

  // Space, or a click on the button
  press() {
    if (this.state === "title" || this.state === "over") {
      if (this.useMouse || this.tracker?.ready) this.start();
      else if (!this.tracker) turnOnCamera();
    }
    else if (this.state === "prize" && this.prizeTime > 1.5) this.state = "over";
  }

  onButton(spot) {
    return spot && spot.x >= MIDDLE - 46 && spot.x < MIDDLE + 46 && spot.y >= 118 && spot.y < 144;
  }

  readFinger(dt) {
    if (this.useMouse) { this.finger = this.pointer; return; }
    if (!this.tracker) { this.finger = null; return; }
    const spot = this.tracker.aim();
    if (!spot) { this.finger = null; return; }
    const target = { x: spot.x * BOARD_WIDTH, y: spot.y * HEIGHT };
    if (!this.finger) { this.finger = target; return; }
    const glide = 1 - Math.exp(-dt * 60);   // glide between camera pictures
    this.finger = { x: this.finger.x + (target.x - this.finger.x) * glide,
                    y: this.finger.y + (target.y - this.finger.y) * glide };
  }

  // ---- update: change the game world a little, many times a second
  update(dt) {
    this.clock += dt;
    this.readFinger(dt);
    const punch = this.tracker?.takeHit();
    if (punch) this.finger = { x: punch.x * BOARD_WIDTH, y: punch.y * HEIGHT };
    this.updateTarget();
    if (punch) this.hit(this.finger);
    this.updateHold(dt);
    // Lost the hand for a moment? Stop the clock, so nobody loses points for it.
    this.paused = this.state === "playing" && this.tracker && !this.finger;
    this.shake = Math.max(0, this.shake - dt);
    this.swing = Math.max(0, this.swing - dt);
    this.updateEffects(dt);
    if (this.state === "countdown") {
      const before = Math.ceil(this.countdown);
      this.countdown -= dt;
      if (this.countdown <= 0) this.state = "playing";
      else if (Math.ceil(this.countdown) !== before) playSound("tick");
    }
    else if (this.state === "playing" && !this.paused) this.updateRound(dt);
    else if (this.state === "prize") this.updatePrize(dt);
  }

  // The aim sticks to a hole until the hand has clearly left it, so a small
  // shake near an edge cannot make it jump back and forth.
  updateTarget() {
    if (!this.finger) { this.target = null; return; }
    const { x, y } = this.finger;
    if (this.target && this.tracker) {
      const { left, top, bottom } = cellBox(this.target.column, this.target.row);
      if (x > left - STICKY && x < left + CELL_WIDTH + STICKY &&
          y > top - STICKY && y < bottom + STICKY) return;
    }
    this.target = this.holeAt(this.finger);
  }

  // An easy way to press START: rest the hammer on it for a moment.
  updateHold(dt) {
    const resting = this.tracker?.ready && this.onButton(this.finger)
      && (this.state === "title" || this.state === "over" && this.clock - this.endedAt > 2);
    this.hold = resting ? this.hold + dt : 0;
    if (this.hold > HOLD_TO_START) { this.hold = 0; this.press(); }
  }

  // One punch (or click) = one swing at one hole, never more.
  hit(spot) {
    if (this.state === "title" || this.state === "over") {
      if (this.onButton(spot)) this.press();
      return;
    }
    if (this.state !== "playing") return;
    let { column, row } = this.tracker ? this.target : this.holeAt(spot);
    const up = p => p.squash === null && p.howFarUp() > 0.3;
    let pixel = this.pixels.find(p => p.column === column && p.row === row && up(p));
    if (!pixel) {                      // empty hole: was a red just next to the aim?
      const outside = ({ left, top, bottom }) => Math.hypot(
        Math.max(left - spot.x, 0, spot.x - left - CELL_WIDTH),
        Math.max(top - spot.y, 0, spot.y - bottom));
      pixel = this.pixels.filter(p => p.kind !== "green" && up(p) && outside(p.box) < HELP)
        .sort((a, b) => outside(a.box) - outside(b.box))[0];
      if (pixel) ({ column, row } = pixel);
    }
    const box = cellBox(column, row);
    this.swing = 0.14;
    this.swingSpot = { x: box.centerX, y: box.bottom - 22 };
    if (pixel) this.whack(pixel);
    else playSound("tick");            // an empty hole: nothing won, nothing lost
  }

  // The hole nearest to a spot, so aiming a little outside the board still works.
  holeAt({ x, y }) {
    const limit = (n, most) => Math.min(most - 1, Math.max(0, Math.floor(n)));
    return { column: limit((x - BOARD_LEFT) / CELL_WIDTH, COLUMNS),
             row: limit((y - BOARD_TOP) / CELL_HEIGHT, ROWS) };
  }

  updateRound(dt) {
    const before = Math.ceil(this.timeLeft), levelBefore = this.level();
    this.timeLeft -= dt;
    if (this.timeLeft <= 0) { this.finish(); return; }
    if (this.timeLeft <= 5 && Math.ceil(this.timeLeft) !== before) playSound("tick");
    if (this.level() !== levelBefore) {
      this.banner = { text: "LEVEL " + (this.level() + 1), time: 1.6, color: WHITE };
    }
    this.banner.time -= dt;

    const rules = LEVELS[this.level()];
    this.nextGroup -= dt;
    if (this.nextGroup <= 0) {
      this.popUpGroup(rules);
      this.nextGroup = rules.gap * random(0.8, 1.2);
    }

    this.nextBonus -= dt;
    if (this.nextBonus <= 0) {
      this.popUp("bonus", rules.stay);
      this.nextBonus = random(...BONUS_EVERY);
    }

    for (const pixel of this.pixels) {
      if (pixel.squash !== null) { pixel.squash -= dt; continue; }
      pixel.age += dt;
      if (pixel.age >= pixel.life && pixel.kind === "red") this.miss(pixel);
    }
    this.pixels = this.pixels.filter(
      p => p.squash !== null ? p.squash > 0 : p.age < p.life);
  }

  miss(pixel) {
    this.missed++;
    this.combo = Math.max(0, Math.min(this.combo, COMBO_FOR_DOUBLE) - 5);
    this.changeScore(-MISS_PENALTY);
    this.popups.push({ text: "MISS", x: pixel.box.centerX, y: pixel.box.top + 26,
                       time: 0.5, color: LABEL, size: 1 });
  }

  whack(pixel) {
    let word = "", points = pixel.points;
    if (pixel.kind === "green") {
      this.combo = 0;
      this.greenHits++;
      this.shake = 0.3;
    } else {
      this.combo++;
      this.hits++;
      this.bestCombo = Math.max(this.bestCombo, this.combo);
      const used = pixel.age / pixel.life;       // 0 = just popped up, 1 = too late
      word = pixel.kind === "bonus" ? "BONUS!" : used < 0.45 ? "PERFECT" : used < 0.7 ? "GREAT" : "OK";
      points = (points + (QUICK_BONUS[word] ?? 0)) * this.multiplier();
    }
    this.changeScore(points);
    playSound(pixel.kind);
    pixel.squash = 0.14;
    const x = pixel.box.centerX, y = pixel.box.bottom - 22;
    const color = points < 0 ? GREEN : pixel.kind === "bonus" ? GOLD : WHITE;
    this.popups.push({ text: (points > 0 ? "+" : "") + points, x, y: y - 20, time: 0.7, color, size: 2 });
    if (word) this.popups.push({ text: word, x, y: y - 6, time: 0.7, color, size: 1 });
    for (let i = 0; i < 18; i++) {
      const angle = random(Math.PI, 2 * Math.PI), push = random(40, 130);
      this.bits.push({ x, y, vx: Math.cos(angle) * push, vy: Math.sin(angle) * push,
                       time: random(0.3, 0.6), color: i % 4 ? pixel.color : WHITE });
    }
  }

  popUpGroup({ group: [smallest, largest], stay }) {
    const kinds = ["red", "green"];
    for (let i = randomInt(smallest, largest); i > 2; i--) kinds.push(pick(["red", "green"]));
    if (Math.random() < 0.5) kinds.reverse();
    for (const kind of kinds) this.popUp(kind, stay);
  }

  popUp(kind, stay) {
    if (this.pixels.length >= 8) return;
    const used = new Set(this.pixels.map(p => p.column + "," + p.row));
    used.add(this.lastCell);
    const free = [];
    for (let c = 0; c < COLUMNS; c++) for (let r = 0; r < ROWS; r++) {
      if (!used.has(c + "," + r)) free.push([c, r]);
    }
    // Spread them out: use holes with the fewest pixels right next to them.
    const crowd = ([c, r]) => this.pixels.filter(p => Math.abs(p.column - c) + Math.abs(p.row - r) === 1).length;
    const least = Math.min(...free.map(crowd));
    const [column, row] = pick(free.filter(hole => crowd(hole) === least));
    this.lastCell = column + "," + row;
    this.pixels.push(new Pixel(kind, column, row, stay));
  }

  finish() {
    this.timeLeft = 0;
    this.pixels = [];
    this.popups = [];
    const reward = ACCURACY_BONUS.find(([needed]) => this.hits >= 10 && this.accuracy() >= needed);
    if (reward) {
      this.bonus = reward[1];
      this.changeScore(this.bonus);
    }
    this.state = this.prize < 0 ? "over" : "prize";
    if (this.score > this.best) {
      this.best = this.score;
      this.newRecord = true;
      saveBest(this.score);
    }
    this.endedAt = this.clock;
    playSound("end");
  }

  updatePrize(dt) {                    // the gift box shakes, then bursts open
    const before = this.prizeTime;
    this.prizeTime += dt;
    if (before < 1.3 && this.prizeTime >= 1.3) {
      playSound("prize");
      this.throwConfetti(90);
    } else if (this.prizeTime > 1.3 && Math.floor(before * 3) !== Math.floor(this.prizeTime * 3)) {
      this.throwConfetti(14);
    }
    if (this.prizeTime > 7) this.state = "over";
  }

  throwConfetti(amount) {
    for (let i = 0; i < amount; i++) {
      this.bits.push({ x: MIDDLE, y: 80, vx: random(-150, 150), vy: random(-190, 20),
                       time: random(0.8, 1.6), color: pick([RED, GOLD, BLUE, PINK, WHITE, CORAL]) });
    }
  }

  updateEffects(dt) {
    for (const bit of this.bits) {
      bit.x += bit.vx * dt;
      bit.y += bit.vy * dt;
      bit.vy += 260 * dt;              // gravity
      bit.time -= dt;
    }
    for (const popup of this.popups) { popup.y -= 22 * dt; popup.time -= dt; }
    this.bits = this.bits.filter(bit => bit.time > 0);
    this.popups = this.popups.filter(popup => popup.time > 0);
  }

  // ---- drawing
  draw() {
    ctx.save();
    if (this.shake > 0) ctx.translate(randomInt(-3, 3), randomInt(-2, 2));
    const onBoard = this.state === "countdown" || this.state === "playing";
    if (onBoard) ctx.drawImage(boardPicture, 0, 0);
    else {
      for (let x = 0; x < BOARD_WIDTH; x += 16) for (let y = 0; y < HEIGHT; y += 16) {
        fill((x + y) / 16 % 2 ? BOARD_LIGHT : BOARD, x, y, 16, 16);
      }
    }
    if (this.state === "playing" && this.target) this.drawAim();
    [...this.pixels].sort((a, b) => a.row - b.row).forEach(pixel => pixel.draw());
    if (onBoard) this.drawPrizeBar();
    if (this.state === "prize") this.drawPrize();
    for (const bit of this.bits) fill(bit.color, bit.x, bit.y, 3, 3);
    for (const p of this.popups) drawText(p.text, Math.floor(p.x), Math.floor(p.y), p.color, p.size, POSTER);

    if (this.state === "title") this.drawTitle();
    else if (this.state === "over") this.drawOver();
    else if (this.state === "countdown") {
      drawText(String(Math.max(1, Math.ceil(this.countdown))), MIDDLE, 64, WHITE, 10, POSTER);
    } else if (this.state === "playing") {
      if (this.banner.time > 0) {      // at the very bottom, so it never hides a hole
        fill(this.banner.color, 0, 168, BOARD_WIDTH, 12);
        drawText(this.banner.text, MIDDLE, 169, INK, biggestSize(this.banner.text, 230, 2), { center: true });
      }
      const advice = this.tracker?.advice();
      if (advice) {
        fill(INK, 0, 70, BOARD_WIDTH, this.paused ? 36 : 22);
        drawText(advice, MIDDLE, 76, GOLD, biggestSize(advice, 230, 2), { center: true });
        if (this.paused) drawText("TIME IS PAUSED", MIDDLE, 94, WHITE, 1, { center: true });
      }
    }
    if (this.state !== "prize") this.drawHammer();
    ctx.restore();
    this.drawPanel();
  }

  // Light up the hole that a hit would land on.
  drawAim() {
    const { column, row } = this.target;
    const box = cellBox(column, row), left = box.left + TILE_GAP, top = box.top + TILE_GAP;
    const w = CELL_WIDTH - 2 * TILE_GAP, h = CELL_HEIGHT - 2 * TILE_GAP;
    fill(GOLD, left, top, w, 2);
    fill(GOLD, left, top + h - 2, w, 2);
    fill(GOLD, left, top, 2, h);
    fill(GOLD, left + w - 2, top, 2, h);
  }

  drawPrizeBar() {
    const left = BOARD_LEFT, width = 224, top = PRIZES.at(-1).score;
    fill(INK, left - 1, 3, width + 2, 7);
    fill(this.prize < 0 ? RED : PRIZES[this.prize].color, left, 4, width * Math.min(1, this.score / top), 5);
    PRIZES.forEach((prize, number) => {
      const x = left + Math.floor(width * prize.score / top);
      fill(INK, x - 5, 1, 11, 11);
      drawPicture("tiny cup", x, 6, number <= this.prize ? prize.color : SLATE, 1);
    });
    const next = PRIZES[this.prize + 1];
    const tip = next ? `${Math.max(0, next.score - this.score)} MORE FOR ${next.name}` : "TOP PRIZE WON!";
    drawText("LEVEL " + (this.level() + 1), left, 172, WHITE);
    drawText(tip, left + width - textWidth(tip), 172, GOLD);
  }

  drawPrize() {
    const { name, color, picture } = PRIZES[this.prize];
    if (this.prizeTime < 1.3) {
      const x = MIDDLE + randomInt(-2, 2), y = 96 + randomInt(-1, 1);
      drawText("YOU WON...", MIDDLE, 24, WHITE, 3, POSTER);
      fill(INK, x - 33, y - 23, 66, 60);
      fill(CORAL, x - 31, y - 9, 62, 44);
      fill(PINK, x - 31, y - 21, 62, 12);
      fill(GOLD, x - 6, y - 21, 12, 56);
      fill(GOLD, x - 18, y - 31, 14, 10);
      fill(GOLD, x + 4, y - 31, 14, 10);
      return;
    }
    for (let i = 0; i < 12; i++) {     // light rays turning behind the prize
      const angle = this.clock * 0.7 + i * Math.PI / 6;
      ctx.fillStyle = css(i % 2 ? BOARD_LIGHT : RAY);
      ctx.beginPath();
      ctx.moveTo(MIDDLE, 90);
      for (const side of [-0.12, 0.12]) {
        ctx.lineTo(MIDDLE + Math.cos(angle + side) * 220, 90 + Math.sin(angle + side) * 220);
      }
      ctx.fill();
    }
    const bounce = Math.floor(Math.abs(Math.sin(this.clock * 6)) * 5);
    drawText("WOOHOO!", MIDDLE, 16 - bounce, WHITE, 5, POSTER);
    drawPicture(picture, MIDDLE, 82, color, 5);
    drawText("YOU GET A PRIZE", MIDDLE, 122, WHITE, 2, POSTER);
    drawText(name, MIDDLE, 138, color, biggestSize(name, BOARD_WIDTH - 16, 4), POSTER);
    drawText("SPACE OR TAP TO CONTINUE", MIDDLE, 169, WHITE, 1, { center: true });
  }

  drawPanel() {
    const left = BOARD_WIDTH, middle = left + (WIDTH - left) / 2, centered = { center: true };
    fill(INK, left, 0, WIDTH - left, HEIGHT);
    fill(GOLD, left, 0, 2, HEIGHT);
    drawText("TIME", middle, 8, LABEL, 1, centered);
    drawText(String(Math.ceil(this.timeLeft)), middle, 16, this.timeLeft <= 10 ? RED : WHITE, 4, centered);
    drawText("SCORE", middle, 46, LABEL, 1, centered);
    drawText(String(this.score), middle, 54, GOLD, this.score < 1000 ? 3 : 2, centered);
    drawText("COMBO X" + this.multiplier(), middle, 77, LABEL, 1, centered);
    const lit = Math.min(5, Math.floor(this.combo * 5 / COMBO_FOR_DOUBLE));
    for (let i = 0; i < 5; i++) fill(i < lit ? GOLD : LAMP_OFF, middle - 25 + i * 10, 85, 8, 5);
    drawText("BEST " + this.best, middle, 98, WHITE, 1, centered);
    this.drawPreview(left + 5, 112);
  }

  // A small camera picture, so you can see if your hand is in view.
  drawPreview(x, y) {
    const width = 64, height = 36, middle = x + width / 2, centered = { center: true };
    fill(LAMP_OFF, x - 1, y - 1, width + 2, height + 2);
    if (!this.tracker) {
      drawText(this.useMouse ? "MOUSE" : "CAMERA", middle, y + 11, WHITE, 1, centered);
      drawText(this.useMouse ? "OR TOUCH" : "IS OFF", middle, y + 20, WHITE, 1, centered);
      return;
    }
    const { video, palm, push, fps, delay } = this.tracker;
    if (video.videoWidth) {            // the whole picture, so you see all it sees
      const size = Math.min(width / video.videoWidth, height / video.videoHeight);
      const w = video.videoWidth * size, h = video.videoHeight * size;
      ctx.save();
      ctx.imageSmoothingEnabled = true;
      ctx.translate(x + (width + w) / 2, y + (height - h) / 2);
      ctx.scale(-1, 1);                // mirror
      ctx.drawImage(video, 0, 0, w, h);
      ctx.restore();
    }
    if (!this.tracker.ready) return;
    const seen = this.tracker.handVisible();
    if (seen) {
      const w = Math.min(width, height * video.videoWidth / video.videoHeight);
      const { left, top, w: wide, h: high } = this.tracker.reach, edge = x + (width - w) / 2;
      ctx.strokeStyle = css(GOLD);     // move your fist inside this frame
      ctx.lineWidth = 1;
      ctx.strokeRect(Math.round(edge + left * w) + 0.5, Math.round(y + top * height) + 0.5,
                     Math.round(wide * w), Math.round(high * height));
      fill(GOLD, x + (width - w) / 2 + palm.x * w - 1, y + palm.y * height - 1, 4, 4);
    }
    fill(LAMP_OFF, x, y + 38, width, 3);                     // punch meter: full = hit
    if (seen) fill(this.swing > 0 ? WHITE : CORAL, x, y + 38, this.swing > 0 ? width : width * push, 3);
    drawText(!seen ? "NO FIST" : "FIST OK", middle, y + 44, seen ? WHITE : CORAL, 1, centered);
    drawText(`${Math.round(fps)} FPS ${Math.round(delay)} MS`, middle, y + 53, LABEL, 1, centered);
  }

  drawButton(label) {
    const left = MIDDLE - 46, top = 118;
    fill(INK, left - 2, top, 96, 30);
    fill(GOLD, left, top, 92, 26);
    fill(WHITE, left, top, 92 * Math.min(1, this.hold / HOLD_TO_START), 26);
    drawText(label, MIDDLE, top + 6, INK, 3, { center: true });
  }

  drawTitle() {
    drawText("WHACK-A", MIDDLE, 10, WHITE, 3, POSTER);
    drawText("PIXEL", MIDDLE, 29, GOLD, 7, POSTER);
    for (const [color, label, x] of [[RED, "+5", 36], [GREEN, "-15", 102], [GOLD, "+20", 178]]) {
      drawBlock(color, x, 108, 30, false, color === GOLD);
      drawText(label, x + 21, 90, WHITE, 2, { shadow: true });
    }
    this.drawButton("START");
    drawFist(208, 131, bumpAt(this.clock) > 0.5 ? 3 : 2);      // the fist bump, on the side
    if (this.problem) {
      drawText(this.problem, MIDDLE, 153, GOLD, 1, POSTER);
      drawText("PRESS START TO PLAY WITH MOUSE OR TOUCH", MIDDLE, 164, WHITE, 1, POSTER);
      return;
    }
    const tip = !this.tracker ? "PRESS START TO TURN ON YOUR CAMERA"
      : this.tracker.ready ? "MOVE YOUR FIST TO START AND BUMP IT" : this.tracker.status;
    drawText(tip, MIDDLE, 158, WHITE, 1, POSTER);
  }

  drawOver() {
    const line = this.prize >= 0 ? "YOU WON: " + PRIZES[this.prize].name
      : `${PRIZES[0].score - this.score} MORE FOR ${PRIZES[0].name}`;
    drawText("TIME UP!", MIDDLE, 8, WHITE, 3, POSTER);
    drawText(String(this.score), MIDDLE, 28, GOLD, 7, POSTER);
    drawText(line, MIDDLE, 69, WHITE, biggestSize(line, BOARD_WIDTH - 12, 2), POSTER);
    drawText(`HITS ${this.hits}   MISSED ${this.missed}   GREEN HITS ${this.greenHits}`,
             MIDDLE, 85, WHITE, 1, { center: true });
    drawText(`ACCURACY ${this.accuracy()}%   BONUS +${this.bonus}   BEST COMBO ${this.bestCombo}`,
             MIDDLE, 95, WHITE, 1, { center: true });
    if (this.newRecord) drawText("NEW HIGH SCORE!", MIDDLE, 106, WHITE, 1, POSTER);
    this.drawButton("AGAIN");
    drawText(this.useMouse ? "PRESS AGAIN TO PLAY" : "MOVE YOUR FIST TO AGAIN AND BUMP IT", MIDDLE, 158,
             WHITE, 1, POSTER);
  }

  drawHammer() {
    if (this.swing > 0) {
      ctx.drawImage(hammerDown, this.swingSpot.x - 8, this.swingSpot.y - 16);
    } else if (this.finger) {
      const x = Math.min(BOARD_WIDTH - 16, Math.round(this.finger.x)), y = Math.round(this.finger.y);
      ctx.drawImage(hammerUp, x - 12, y - 36);
      fill(INK, x - 3, y - 3, 6, 6);   // this dot is your aim
      fill(WHITE, x - 2, y - 2, 4, 4);
    }
  }
}

// ------------------------------------------------------------ buttons, mouse, keys
const game = new Game();
globalThis.whack = game;               // so you can look at it in the browser console

const cameraButton = document.getElementById("camera");
const message = document.getElementById("message");

// Why the camera did not start: [short text for the game screen, help below it]
const PROBLEMS = {
  NotAllowedError: ["THE CAMERA IS BLOCKED",
    "Click the icon at the left of the address bar, set Camera to Allow, then press Try camera again."],
  NotFoundError: ["NO CAMERA WAS FOUND", "Connect a camera, then press Try camera again."],
  NotReadableError: ["ANOTHER APP IS USING THE CAMERA",
    "Close the other app or tab that uses the camera (such as Zoom, Teams, OBS or another copy of this game), then press Try camera again."],
  NoCamera: ["THIS BROWSER CAN'T USE THE CAMERA",
    "Open this link in Chrome, Edge or Safari instead of inside another app."],
  other: ["HAND TRACKING COULD NOT START", "Check your internet connection, then press Try camera again."],
};

async function turnOnCamera() {
  turnOnSound();
  const tracker = new HandTracker();
  Object.assign(game, { tracker, useMouse: false, problem: "", finger: null });
  cameraButton.disabled = true;
  message.textContent = "Allow the camera when your browser asks. The first load is about 20 MB.";
  try {
    if (!navigator.mediaDevices?.getUserMedia) throw Object.assign(new Error("No camera support"), { name: "NoCamera" });
    await tracker.start();
    cameraButton.textContent = "Turn camera off";
    message.textContent = "Move your fist to aim. Bump it towards the camera to hit, then pull back.";
  } catch (error) {
    console.error(error);
    tracker.stop();
    const [short, help] = PROBLEMS[error.name] ?? PROBLEMS.other;
    Object.assign(game, { tracker: null, useMouse: true, problem: short });
    cameraButton.textContent = "Try camera again";
    message.textContent = help;
  }
  cameraButton.disabled = false;
}

function turnOffCamera() {
  game.tracker.stop();
  Object.assign(game, { tracker: null, finger: null, state: "title" });
  game.resetRound();
  cameraButton.textContent = "Turn on camera";
  message.textContent = "The camera is off. Press START to turn it on again.";
}

cameraButton.addEventListener("click", () => {
  if (game.tracker) return turnOffCamera();
  if (game.state !== "title") { game.state = "title"; game.resetRound(); }
  turnOnCamera();
});

// ---- the instructions box
const help = document.getElementById("help");
const bump = document.getElementById("bump");

const playButton = document.getElementById("play");
document.getElementById("open-help").addEventListener("click", () => {
  if (game.tracker || game.useMouse) playButton.textContent = "Back to the game";
  help.showModal();
});
document.getElementById("close-help").addEventListener("click", () => help.close());
playButton.addEventListener("click", () => {
  help.close();
  if (!game.tracker && !game.useMouse) turnOnCamera();
});
help.addEventListener("click", event => {        // a click outside the box closes it too
  if (event.target === help) help.close();
});
help.showModal();

const calm = matchMedia("(prefers-reduced-motion: reduce)");
function drawBump(seconds) {                     // the moving fist in the box
  const old = ctx;
  ctx = bump.getContext("2d");
  fill(BOARD, 0, 0, bump.width, bump.height);
  const push = calm.matches ? 1 : bumpAt(seconds);
  if (push > 0.8) {
    for (let i = 0; i < 12; i++) {
      const angle = i * Math.PI / 6;
      for (let far = 52; far < 66; far += 4) fill(WHITE, 80 + Math.cos(angle) * far, 48 + Math.sin(angle) * far * 0.75, 3, 3);
    }
  }
  drawFist(80, 48, 2 + Math.round(push * 3));
  ctx = old;
}

function pointerSpot(event) {
  const box = canvas.getBoundingClientRect();
  return { x: (event.clientX - box.left) * WIDTH / box.width,
           y: (event.clientY - box.top) * HEIGHT / box.height };
}
canvas.addEventListener("pointermove", event => { game.pointer = pointerSpot(event); });
canvas.addEventListener("pointerdown", event => {
  turnOnSound();
  game.pointer = pointerSpot(event);
  // On a touch screen each tap is a new place, not a slide from the last one.
  if (event.pointerType !== "mouse" && game.useMouse) game.finger = null;
  if (game.state === "prize" || game.onButton(game.pointer) && game.state !== "playing") game.press();
  else if (game.useMouse) game.hit(game.pointer);
});
addEventListener("keydown", event => {
  if (event.code !== "Space" || help.open || event.target.tagName === "BUTTON") return;
  event.preventDefault();
  turnOnSound();
  if (!event.repeat) game.press();
});

let last = performance.now(), screenFps = 60;
const speed = document.getElementById("speed");
setInterval(() => { speed.textContent = game.tracker?.speedReport(screenFps) ?? ""; }, 1000);
function frame(time) {
  const dt = Math.min(Math.max(0, time - last) / 1000, 0.05);
  if (time > last) screenFps += (1000 / (time - last) - screenFps) * 0.03;
  last = time;
  if (help.open) drawBump(time / 1000);          // the game waits while you read
  else game.update(dt);
  game.draw();
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
