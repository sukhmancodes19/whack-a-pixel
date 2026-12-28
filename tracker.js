// tracker.js - the "eyes" of the game.
// Sends webcam pictures to hand-worker.js, then works out two things:
// where the palm is (to aim) and whether the hand has just punched (to hit).
// A punch = the hand comes closer to the camera, so it quickly looks bigger.

const HAND_LOST_AFTER = 0.4;   // seconds without a hand before we say "no hand"

// The reach box is the part of the camera picture that covers the whole board.
// It fits itself to each player (see fitReach), measured in palm lengths, so it
// feels the same whether you sit close or stand far away.
const REACH_WIDE = 5.0, REACH_HIGH = 3.4;
const SMALLEST_REACH = 0.25;   // any smaller and camera noise would shake the hammer

const STEADY = 0.8;            // how much we follow a hand that is nearly still
const QUICK = 9;               // how much extra we follow a hand that moves fast

// Punch
const PUNCH = 0.13;            // the hand must look this much bigger (0.13 = 13%)...
const PUNCH_TIME = 0.45;       // ...within this many seconds, so slow drifting is no hit
const LOCK_AT = 0.05;          // from this much growth on, the aim is held still
const PULL_BACK = 0.06;        // pull back this much to be ready for the next punch

// Locking on to one hand
const SAME_HAND = 0.28;        // a hand cannot jump further than this between pictures
const WAIT_FOR_HAND = 1.0;     // seconds to wait for a lost hand before taking another

const MODEL_BYTES = 7819105;
const PALM = [0, 5, 9, 13, 17];                              // wrist and the knuckles

const now = () => performance.now() / 1000;
const clamp = (n, low, high) => Math.min(high, Math.max(low, n));
const average = list => list.reduce((sum, n) => sum + n, 0) / list.length;

// Length of the palm in the picture: wrist to knuckles, or across the knuckles.
// The larger one counts, because a tilted hand makes one of them look short.
// aspect = picture width / height.
function palmLength(points, aspect) {
  const length = (a, b) => Math.hypot((points[a].x - points[b].x) * aspect, points[a].y - points[b].y);
  const along = average([length(0, 5), length(0, 9), length(0, 13), length(0, 17)]);
  return Math.max(along, length(5, 17) * 1.2);               // 1 = full picture height
}

// A folded finger has its tip nearer to the wrist than its middle joint.
const isFist = points => [[8, 6], [12, 10], [16, 14], [20, 18]].filter(([tip, joint]) => {
  const far = i => Math.hypot(points[i].x - points[0].x, points[i].y - points[0].y);
  return far(tip) < far(joint) * 1.05;
}).length >= 3;

// Hand still -> smooth a lot (no shaking). Hand moving -> smooth little (no lag).
class SmoothNumber {
  value = null;
  speed = 0;

  reset() { this.value = null; this.speed = 0; }

  update(newValue, dt) {
    if (this.value === null) { this.value = newValue; return; }
    const follow = strength => 1 - Math.exp(-2 * Math.PI * strength * dt);
    this.speed += ((newValue - this.value) / dt - this.speed) * follow(3);
    // Tiny speeds are only camera noise, so they do not count as moving.
    const realSpeed = Math.max(0, Math.abs(this.speed) - 0.12);
    this.value += (newValue - this.value) * follow(STEADY + QUICK * realSpeed);
  }
}

export class HandTracker {
  status = "STARTING";
  ready = false;
  fps = 0;                     // pictures handled per second
  delay = 0;                   // milliseconds from picture to answer
  push = 0;                    // how far into a punch we are: 0 = not at all, 1 = hit
  palm = null;                 // palm in the camera picture (0 to 1), for the preview
  video = document.createElement("video");
  reach = null;                // the reach box: { left, top, w, h }, each from 0 to 1
  #size = 0;                   // palm length, smoothed
  #history = [];               // the last moments: { time, size, x, y }
  #held = null;                // the aim from just before the punch, while punching
  #locked = null;              // the hand we follow: { x, y, side, time }
  #noise = 0.01;               // how much the size flickers by itself (dark room = more)
  #punched = null;             // after a hit: { time, biggest }, until the hand pulls back
  #x = new SmoothNumber();
  #y = new SmoothNumber();
  #lastSeen = -9;
  #pictureTime = 0;
  #hit = null;                 // a new punch that the game has not used yet
  #worker = null;
  #busy = false;
  #stream = null;

  // Must be called from a click, because the browser asks for permission here.
  async start() {
    this.status = "ALLOW THE CAMERA";
    // Most laptop cameras are 16:9. Smaller sizes often cut off the sides, and
    // resizeMode "none" tells the browser not to cut either: the widest view.
    this.#stream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 },
               resizeMode: { ideal: "none" }, facingMode: "user" },
      audio: false,
    });
    await this.#zoomOut();
    this.video.muted = true;
    this.video.playsInline = true;
    this.video.srcObject = this.#stream;
    await this.video.play();
    await this.#startWorker(await this.#downloadModel());
    this.ready = true;
    this.status = "CAMERA READY";
    this.#watch();
  }

  stop() {
    this.ready = false;
    this.#stream?.getTracks().forEach(track => track.stop());
    this.#worker?.terminate();
    this.#worker = null;
  }

  // A few cameras can zoom. If this one can, use its widest setting.
  async #zoomOut() {
    try {
      const track = this.#stream.getVideoTracks()[0];
      const zoom = track.getCapabilities?.().zoom;
      if (zoom) await track.applyConstraints({ advanced: [{ zoom: zoom.min }] });
    } catch { /* this camera has no zoom */ }
  }

  async #downloadModel() {
    this.status = "LOADING HAND TRACKER";
    const reply = await fetch("lib/hand_landmarker.task");
    if (!reply.ok) throw new Error("Hand model: " + reply.status);
    const model = new Uint8Array(MODEL_BYTES);
    const reader = reply.body.getReader();
    let got = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return model;
      model.set(value, got);
      got += value.length;
      this.status = `LOADING HAND TRACKER ${Math.round(100 * got / MODEL_BYTES)}%`;
    }
  }

  #startWorker(model) {
    this.status = "STARTING HAND TRACKER";
    this.#worker = new Worker("hand-worker.js");
    return new Promise((resolve, reject) => {
      this.#worker.onerror = event => reject(new Error(event.message || "Worker failed"));
      this.#worker.onmessage = ({ data }) => {
        if (data.ready) resolve();
        else if (data.error) reject(new Error(data.error));
        else this.#useAnswer(data);
      };
      this.#worker.postMessage({ model }, [model.buffer]);
    });
  }

  // Send each new camera picture, but never while the last one is being studied.
  // Waiting pictures would pile up, and the hammer would fall further behind.
  #watch() {
    let lastVideoTime = -1;
    const look = async () => {
      if (!this.#worker) return;
      const { video } = this;
      if (!this.#busy && video.videoWidth && video.currentTime !== lastVideoTime) {
        lastVideoTime = video.currentTime;
        this.#busy = true;
        const time = performance.now();
        try {
          const picture = await createImageBitmap(video, {
            resizeWidth: 640, resizeHeight: Math.round(640 * video.videoHeight / video.videoWidth) });
          this.#worker?.postMessage({ picture, time, near: this.#nearHand() }, [picture]);
        } catch { this.#busy = false; }
      }
      requestAnimationFrame(look);
    };
    look();
  }

  #useAnswer({ hands, time }) {
    this.#busy = false;
    const pictureTime = time / 1000;
    const dt = clamp(pictureTime - this.#pictureTime, 0.001, 0.2);
    if (this.#pictureTime) {
      this.fps += (1 / dt - this.fps) * 0.1;
      this.delay += (performance.now() - time - this.delay) * 0.1;
    }
    this.#pictureTime = pictureTime;
    const points = this.pickHand(hands);
    if (points) this.useHand(points, dt);
  }

  #following() { return this.#locked && now() - this.#locked.time < WAIT_FOR_HAND; }

  // The part of the picture around the hand we follow, with room to move and punch.
  // The worker hides the rest. null = no hand picked yet, look everywhere.
  #nearHand() {
    if (!this.#following()) return null;
    const { x, y, size } = this.#locked;
    const wide = Math.max(0.2, 1.6 * size), high = Math.max(0.35, 2.6 * size);
    return { left: Math.max(0, x - wide), right: Math.min(1, x + wide),
             top: Math.max(0, y - high), bottom: Math.min(1, y + high) };
  }

  // Follow one hand only. The other hand, or someone else's, is ignored.
  pickHand(hands) {
    const time = now();
    const seen = hands.map(({ points, side }) => ({
      points, side, x: average(PALM.map(i => points[i].x)), y: average(PALM.map(i => points[i].y)) }));
    let best = null;
    if (this.#following()) {
      // Still following a hand: take the one closest to where it just was.
      const { x, y, side } = this.#locked;
      const cost = hand => Math.hypot(hand.x - x, hand.y - y) + (hand.side === side ? 0 : 0.08);
      best = seen.filter(hand => cost(hand) < SAME_HAND).sort((a, b) => cost(a) - cost(b))[0];
    } else {
      // Choosing a new hand: the closest one to the camera, and fists come first.
      const score = hand => palmLength(hand.points, 16 / 9) * (isFist(hand.points) ? 2 : 1);
      best = seen.sort((a, b) => score(b) - score(a))[0];
    }
    if (!best) return null;
    this.#locked = { x: best.x, y: best.y, side: best.side, time,
                     size: palmLength(best.points, 16 / 9) };
    return best.points;
  }

  useHand(points, dt) {
    if (!this.handVisible()) {           // a new hand: forget the old one
      this.#x.reset(); this.#y.reset();
      this.#size = 0; this.#history = []; this.#held = this.#punched = null;
    }
    // The middle of the palm is steadier than a fingertip.
    const x = 1 - average(PALM.map(i => points[i].x));       // 1 - x: like a mirror
    const y = average(PALM.map(i => points[i].y));
    this.palm = { x, y };
    this.#lastSeen = now();

    const aspect = (this.video.videoWidth || 16) / (this.video.videoHeight || 9);
    const size = palmLength(points, aspect);
    if (!this.#held) this.#fitReach(size, aspect, x, y, dt);
    this.#x.update((x - this.reach.left) / this.reach.w, dt);
    this.#y.update((y - this.reach.top) / this.reach.h, dt);
    this.#watchForPunch(size, dt);
  }

  // Compare the hand's size now with its smallest size in the last half second.
  #watchForPunch(size, dt) {
    const time = now(), history = this.#history, last = history.at(-1);
    if (last && !this.#held && !this.#punched) {
      this.#noise += (Math.abs(size / last.size - 1) - this.#noise) * Math.min(1, dt);
    }
    const punch = clamp(6 * this.#noise, PUNCH, 0.24);       // noisy picture: ask for more
    size = last ? last.size + (size - last.size) * (1 - Math.exp(-35 * dt)) : size;
    history.push({ time, size, x: this.#x.value, y: this.#y.value });
    while (time - history[0].time > PUNCH_TIME) history.shift();
    const smallest = Math.min(...history.map(h => h.size));
    const growth = size / smallest - 1;
    const growing = last && size > last.size;

    if (this.#punched) {                 // one punch = one hit: wait for the pull back
      this.#punched.biggest = Math.max(this.#punched.biggest, size);
      const waited = time - this.#punched.time;
      const back = size < this.#punched.biggest * (1 - PULL_BACK);
      if (waited > 0.15 && (back || waited > 0.6 && growth < LOCK_AT)) {
        this.#punched = this.#held = null;
        this.#history = [history.at(-1)];
      }
      this.push = 0;
      return;
    }

    // Punching also shifts the hand sideways, so hold the aim from before it began.
    if (growth > LOCK_AT && growing) {
      this.#held ??= history.findLast(h => h.size < smallest * 1.02);
    } else if (growth < LOCK_AT) this.#held = null;

    this.push = Math.min(1, growth / punch);
    if (growth > punch && growing && time - history[0].time > 0.06) {
      this.#hit = this.aim();
      this.#punched = { time, biggest: size };
    }
  }

  // Fit the reach box to this player, on every picture:
  // 1. Size: a hand far away looks small, so its box is small too.
  // 2. Place: if the hand goes past an edge, the box slides along with it. So it
  //    does not matter where you sit, how tall you are or how the screen is tilted.
  // 3. Limit: the box never goes where the hand would leave the camera's view.
  #fitReach(size, aspect, x, y, dt) {
    this.#size = this.#size ? this.#size + (size - this.#size) * (1 - Math.exp(-2 * dt)) : size;
    const sideX = Math.min(0.3, 0.75 * this.#size / aspect);               // half a hand
    const above = Math.min(0.4, 1.35 * this.#size), below = Math.min(0.2, 0.55 * this.#size);
    const w = clamp(REACH_WIDE * this.#size / aspect, SMALLEST_REACH, 1 - 2 * sideX);
    const h = clamp(REACH_HIGH * this.#size, SMALLEST_REACH, 1 - above - below);

    const old = this.reach ?? { left: 0.5 - w / 2, top: 0.55 - h / 2, w, h };
    // Resize around the hand, so that changing the size never moves the hammer.
    let left = x - clamp((x - old.left) / old.w, 0, 1) * w;
    let top = y - clamp((y - old.top) / old.h, 0, 1) * h;
    left = clamp(left, sideX, 1 - sideX - w);
    top = clamp(top, above, 1 - below - h);
    this.reach = { left, top, w, h };
  }

  handVisible() {
    // On a slow device pictures come rarely, so wait for a few of them first.
    const patience = Math.max(HAND_LOST_AFTER, 3 / Math.max(this.fps, 2));
    return now() - this.#lastSeen <= patience;
  }

  // Where the hammer points on the board, from 0 to 1, or null if there is no hand.
  aim() {
    if (!this.handVisible() || this.#x.value === null) return null;
    const { x, y } = this.#held ?? { x: this.#x.value, y: this.#y.value };
    return { x: clamp(x, 0, 1), y: clamp(y, 0, 1) };
  }

  // Each punch is handed over once.
  takeHit() {
    const hit = this.#hit;
    this.#hit = null;
    return hit;
  }
}
