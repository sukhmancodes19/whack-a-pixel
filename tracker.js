// tracker.js - the "eyes" of the game.
// Sends webcam pictures to hand-worker.js, then works out two things:
// where the palm is (to aim) and whether the hand has just become a fist (to hit).

const HAND_LOST_AFTER = 0.25;  // seconds without a hand before we say "no hand"

// The reach box is the part of the camera picture that covers the whole board.
// It fits itself to each player (see fitReach), measured in palm lengths, so it
// feels the same whether you sit close or stand far away.
const REACH_WIDE = 3.0, REACH_HIGH = 2.2;
const SMALLEST_REACH = 0.16;   // any smaller and camera noise would shake the hammer

const STEADY = 0.8;            // how much we follow a hand that is nearly still
const QUICK = 9;               // how much extra we follow a hand that moves fast

// Fist: how far the fingertips are from the wrist, compared with the middle joints.
// It is compared with this player's own open hand (usually about 1.3). Two different
// limits, so a hand that is half closed cannot flicker and hit twice.
const FIST_BELOW = 0.77;
const OPEN_ABOVE = 0.86;
const AIM_MEMORY = 0.2;        // closing the hand moves it, so use the aim from before

const MODEL_BYTES = 7819105;
const PALM = [0, 5, 9, 13, 17];                              // wrist and the knuckles
const FINGERS = [[8, 6], [12, 10], [16, 14], [20, 18]];      // [tip, middle joint]

const now = () => performance.now() / 1000;
const clamp = (n, low, high) => Math.min(high, Math.max(low, n));
const average = list => list.reduce((sum, n) => sum + n, 0) / list.length;

// Length of the palm in the picture. Two measurements, because a tilted hand
// makes one of them look short. aspect = picture width / height.
function palmLength(points, aspect) {
  const length = (a, b) => Math.hypot((points[a].x - points[b].x) * aspect, points[a].y - points[b].y);
  return Math.max(length(0, 9), length(5, 17) * 1.3);        // 1 = full picture height
}

export function openness(points) {
  const fromWrist = p => Math.hypot(p.x - points[0].x, p.y - points[0].y, p.z - points[0].z);
  return average(FINGERS.map(([tip, joint]) => fromWrist(points[tip]) / fromWrist(points[joint])));
}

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
  fist = false;
  palm = null;                 // palm in the camera picture (0 to 1), for the preview
  video = document.createElement("video");
  reach = null;                // the reach box: { left, top, w, h }, each from 0 to 1
  #size = 0;                   // palm length, smoothed
  #openLevel = 1.3;            // how open this player's open hand looks
  #x = new SmoothNumber();
  #y = new SmoothNumber();
  #lastSeen = -9;
  #pictureTime = 0;
  #openAim = null;             // where we aimed when the hand was last clearly open
  #hit = null;                 // a new fist that the game has not used yet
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
          this.#worker?.postMessage({ picture, time }, [picture]);
        } catch { this.#busy = false; }
      }
      requestAnimationFrame(look);
    };
    look();
  }

  #useAnswer({ points, points3d, time }) {
    this.#busy = false;
    const pictureTime = time / 1000;
    const dt = clamp(pictureTime - this.#pictureTime, 0.001, 0.2);
    if (this.#pictureTime) {
      this.fps += (1 / dt - this.fps) * 0.1;
      this.delay += (performance.now() - time - this.delay) * 0.1;
    }
    this.#pictureTime = pictureTime;
    if (points) this.useHand(points, points3d, dt);
  }

  useHand(points, points3d, dt) {
    const isNewHand = !this.handVisible();
    if (isNewHand) { this.#x.reset(); this.#y.reset(); this.#openAim = null; this.#size = 0; }

    // The middle of the palm stays still when the fingers close, a fingertip does not.
    const x = 1 - average(PALM.map(i => points[i].x));       // 1 - x: like a mirror
    const y = average(PALM.map(i => points[i].y));
    this.#fitReach(points, x, y, dt);
    this.#x.update((x - this.reach.left) / this.reach.w, dt);
    this.#y.update((y - this.reach.top) / this.reach.h, dt);
    this.palm = { x, y };
    const time = now();
    this.#lastSeen = time;

    const looks = openness(points3d);
    this.#openLevel = clamp(looks > this.#openLevel ? this.#openLevel + (looks - this.#openLevel) * 0.1
                                                    : this.#openLevel - 0.02 * dt, 1.15, 1.5);
    const open = looks / this.#openLevel;                    // 1 = this player's open hand
    const aim = this.aim();
    if (open > OPEN_ABOVE) this.#openAim = { ...aim, time };
    if (isNewHand) this.fist = open < FIST_BELOW;            // arriving as a fist: no hit
    else if (!this.fist && open < FIST_BELOW) {
      this.fist = true;
      const before = this.#openAim;
      this.#hit = before && time - before.time < AIM_MEMORY ? before : aim;
    } else if (this.fist && open > OPEN_ABOVE) this.fist = false;
  }

  // Fit the reach box to this player, on every picture:
  // 1. Size: a hand far away looks small, so its box is small too.
  // 2. Place: if the hand goes past an edge, the box slides along with it. So it
  //    does not matter where you sit, how tall you are or how the screen is tilted.
  // 3. Limit: the box never goes where the hand would leave the camera's view.
  #fitReach(points, x, y, dt) {
    const aspect = (this.video.videoWidth || 16) / (this.video.videoHeight || 9);
    const size = palmLength(points, aspect);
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
    return { x: clamp(this.#x.value, 0, 1), y: clamp(this.#y.value, 0, 1) };
  }

  // Each fist is handed over once: one fist = one hit, however long it stays closed.
  takeHit() {
    const hit = this.#hit;
    this.#hit = null;
    return hit;
  }
}
