// tracker.js - the "eyes" of the game.
// Sends webcam pictures to hand-worker.js, then works out two things:
// where the tip of the index finger is, and which place on the board that means.

const HAND_LOST_AFTER = 0.6;   // seconds without a hand before we say "no hand"

// The reach box is the part of the camera picture that covers the whole board.
// It fits itself to each player (see fitReach), measured in palm lengths, so it
// feels the same whether you sit close or stand far away.
const REACH_WIDE = 4.2, REACH_HIGH = 2.9;
const SETTLE_TIME = 0.8;       // seconds the box takes to settle around a hand that has just arrived
const NEW_PLAYER = 3;          // seconds without a hand before the box settles again
const SMALLEST_REACH = 0.25;   // any smaller and camera noise would shake the hammer

// How the hammer follows the hand (tuned against simulated natural hand movements)
const FOLLOW_STILL = 0.3;      // 0 to 1: how much we trust each picture when the hand rests...
const FOLLOW_MOVING = 0.875;   // ...and when it moves
const MOVING = 0.9;            // boards per second that count as fully moving
const SURPRISE = 0.06;         // a jump this big (in boards) also counts as moving
const LEARN_SPEED = 1.27;      // how quickly a change of speed is believed
const CURVE_TIME = 1.38;       // length of each curve, in camera pictures
const GAP = 0.08;              // seconds without a hand that count as losing sight of it
const GLIDE_TIME = 0.14;       // after that, glide to the new place this long instead of jumping
const MOST_AHEAD = 0.035;      // seconds we may guess forward to hide the camera's delay

// Locking on to one hand
const SAME_HAND = 0.28;        // a hand cannot jump further than this between pictures
const WAIT_FOR_HAND = 0.5;     // seconds to look for a lost hand before taking another

const DOUBT_AFTER = 0.12;      // seconds of a hand that is not clearly pointing before we look around
const LOOK_AGAIN = [0.2, 2];   // seconds between those looks: soon at first, then less often

const MODEL_BYTES = 7819105;
const FINGERTIP = 8;           // MediaPipe numbers the 21 hand points 0 to 20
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

// Pointing: the index finger is stretched and the others are folded.
function isPointing(points) {
  const far = i => Math.hypot(points[i].x - points[0].x, points[i].y - points[0].y);
  return far(8) > far(6) * 1.1 && [[12, 10], [16, 14], [20, 18]].filter(([tip, joint]) => far(tip) < far(joint) * 1.1).length >= 2;
}

// Follows one coordinate the way a hand moves: it speeds up and slows down.
// The camera gives only about 30 positions a second. For each one we work out the
// hand's position and speed, then draw a curve to there that starts with the speed
// the hammer already has. So its speed never jumps, and it never moves in even steps.
class HandMotion {
  value = null;                // where the hand is, as far as we know
  speed = 0;
  #moving = 0;                 // 0 = resting, 1 = moving
  #curve = null;               // from place a (speed va) to place b (speed vb)
  #glide = null;               // after a gap: how far we still are from the hand, shrinking to 0

  reset() { this.value = null; this.speed = 0; this.#moving = 0; this.#glide = null; }

  // seen = the new position, dt = seconds since the last picture, age = how old it is
  update(seen, dt, age) {
    const time = now();
    if (this.value === null) {
      this.value = seen;
      this.#curve = { start: time, length: 0.001, a: seen, va: 0, b: seen, vb: 0 };
      return;
    }
    if (dt > GAP && Math.abs(seen - this.value) > SURPRISE) {
      // A fast hand can blur and be lost for a moment. We don't know its speed then,
      // so start again from the new place, and let the hammer glide over to it.
      this.#glide = { start: time, from: this.at(time) - seen };
      this.value = seen;
      this.speed = 0;
      this.#moving = 1;
      this.#curve = { start: time, length: 0.001, a: seen, va: 0, b: seen, vb: 0 };
      return;
    }
    const expected = this.value + this.speed * dt, surprise = seen - expected;
    this.#moving = Math.max(Math.min(1, Math.max(Math.abs(this.speed) / MOVING, (surprise / SURPRISE) ** 2)),
                            this.#moving * Math.exp(-dt / 0.06));
    const trust = FOLLOW_STILL + (FOLLOW_MOVING - FOLLOW_STILL) * this.#moving;
    this.value = expected + trust * surprise;
    this.speed += LEARN_SPEED * trust * trust / (2 - trust) * surprise / dt;
    this.speed *= Math.sqrt(Math.min(1, this.#moving / 0.3));    // a resting hand has no speed

    const length = clamp(dt, 0.016, 0.05) * CURVE_TIME;
    const ahead = Math.min(age * 0.47 + length, MOST_AHEAD);
    this.#curve = { start: time, length, a: this.#onCurve(time), va: this.#speedAt(time),
                    b: this.value + this.speed * ahead, vb: this.speed };
  }

  // Where the hammer is at a moment.
  at(time) { return this.#onCurve(time) + this.#stillToGlide(time); }

  #stillToGlide(time) {
    if (!this.#glide) return 0;
    const s = (time - this.#glide.start) / GLIDE_TIME;
    return s >= 1 ? 0 : this.#glide.from * (1 - s * s * (3 - 2 * s));
  }

  // The place on the curve. After its end, roll on a little and stop.
  #onCurve(time) {
    const { start, length, a, va, b, vb } = this.#curve, s = (time - start) / length;
    if (s >= 1) return b + vb * 0.05 * (1 - Math.exp(-(s - 1) * length / 0.05));
    const s2 = s * s, s3 = s2 * s;
    return (2 * s3 - 3 * s2 + 1) * a + (s3 - 2 * s2 + s) * length * va
         + (3 * s2 - 2 * s3) * b + (s3 - s2) * length * vb;
  }

  #speedAt(time) {
    const { start, length, a, va, b, vb } = this.#curve, s = (time - start) / length;
    if (s >= 1) return vb * Math.exp(-(s - 1) * length / 0.05);
    const s2 = s * s;
    return (6 * s2 - 6 * s) * (a - b) / length + (3 * s2 - 4 * s + 1) * va + (3 * s2 - 2 * s) * vb;
  }
}

export class HandTracker {
  status = "STARTING";
  ready = false;
  fps = 0;                     // pictures handled per second
  delay = 0;                   // milliseconds from picture to answer
  cameraFps = 0;               // pictures per second that the camera really gives
  took = 0;                    // milliseconds to find the hand in one picture
  chip = "";
  seen = null;                 // exactly where the camera saw the fingertip, on the board (0 to 1)
  tip = null;                  // fingertip in the camera picture (0 to 1), for the preview
  video = document.createElement("video");
  reach = null;                // the reach box: { left, top, w, h }, each from 0 to 1
  #size = 0;                   // palm length, smoothed
  #doubtSince = null;          // since when the hand we follow does not look right
  #lookAt = 0;                 // when to look around next
  #lookGap = LOOK_AGAIN[0];
  #misses = 0;                 // pictures in a row without the hand we follow
  #locked = null;              // the hand we follow: { x, y, side, time }
  #x = new HandMotion();
  #y = new HandMotion();
  #lastSeen = -9;
  #firstSeen = -9;             // when this player's hand arrived
  #pictureTime = 0;
  #worker = null;
  #busy = false;
  #waiting = null;             // when the newest unsent picture was taken
  #lastSent = 0;
  #lastVideoTime = -1;
  #handTime = 0;               // when the last picture with our hand in it was taken
  #stream = null;
  #manualLight = false;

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
    this.#automaticLight();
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
    const { video } = this;
    // Ask to be told about each new picture at once, where the browser can do that.
    const next = () => video.requestVideoFrameCallback
      ? video.requestVideoFrameCallback(look) : requestAnimationFrame(look);
    const look = (time, details) => {
      if (!this.#worker) return;
      next();
      if (!video.videoWidth || video.currentTime === this.#lastVideoTime) return;
      this.#lastVideoTime = video.currentTime;
      // When was it really taken? Pictures reach us at uneven moments, and using those
      // would make the hand look as if it kept changing speed.
      const taken = details?.captureTime, here = performance.now();
      this.#waiting = taken > here - 300 && taken <= here ? taken : here;
      if (!this.#busy) this.#send();
    };
    look();
    this.#checkCamera();
  }

  // Send the newest picture to the worker. If the worker is busy, only the newest one
  // waits, and it goes out the moment the worker is free.
  async #send() {
    const { video } = this, time = Math.max(this.#waiting, this.#lastSent + 1);
    this.#waiting = null;
    this.#lastSent = time;
    this.#busy = true;
    try {
      const picture = await createImageBitmap(video, {
        resizeWidth: 640, resizeHeight: Math.round(640 * video.videoHeight / video.videoWidth) });
      this.#worker?.postMessage({ picture, time, near: this.#nearHand(), look: this.#wantsLook() }, [picture]);
    } catch { this.#busy = false; }
  }

  // Count camera pictures for a while: how many per second?
  async #measureCamera(seconds) {
    const count = () => this.video.getVideoPlaybackQuality?.().totalVideoFrames ?? 0;
    const before = count(), start = now();
    await new Promise(resolve => setTimeout(resolve, seconds * 1000));
    return (count() - before) / (now() - start);
  }

  // In a dim room a camera takes each picture slowly, so it gives only 10 to 15 per
  // second and everything lags. Ask for short pictures; hand-worker.js brightens them.
  async #shortPictures() {
    const track = this.#stream.getVideoTracks()[0];
    const can = track.getCapabilities?.() ?? {};
    if (!can.exposureMode?.includes("manual") || !can.exposureTime) return false;
    const { min, max } = can.exposureTime;                   // in steps of 0.1 milliseconds
    this.#manualLight = true;
    await track.applyConstraints({ advanced: [{ exposureMode: "manual", exposureTime: clamp(250, min, max) }] });
    return true;
  }

  // Give the camera its normal light setting back, or other apps would look dark.
  async #automaticLight() {
    if (!this.#manualLight) return;
    this.#manualLight = false;
    try {
      await this.#stream.getVideoTracks()[0].applyConstraints({ advanced: [{ exposureMode: "continuous" }] });
    } catch { /* the camera is already off */ }
  }

  // If the camera is slow, try to speed it up, and undo whatever does not help.
  async #checkCamera() {
    addEventListener("pagehide", () => this.#automaticLight());
    try {
      await new Promise(resolve => setTimeout(resolve, 1000));
      let fps = this.cameraFps = await this.#measureCamera(1.5);
      if (fps && fps < 24 && await this.#shortPictures()) {
        await new Promise(resolve => setTimeout(resolve, 500));
        const faster = await this.#measureCamera(1.5);
        if (faster < fps * 1.2) await this.#automaticLight(); else fps = faster;
      }
      if (fps && fps < 24) {
        const track = this.#stream.getVideoTracks()[0];
        await track.applyConstraints({ width: 640, height: 360, frameRate: { ideal: 30 } });
        if (await this.#measureCamera(1.5) < fps * 1.2) {
          await track.applyConstraints({ width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } });
        }
      }
    } catch (error) { console.warn(error); }
    while (this.#worker) this.cameraFps = await this.#measureCamera(2);
  }

  #useAnswer({ hands, others, looked, time, took, chip }) {
    this.#busy = false;
    if (this.#waiting) this.#send();
    if (!looked) this.took += (took - this.took) * 0.1;
    this.chip = chip;
    const pictureTime = time / 1000;
    const dt = clamp(pictureTime - this.#pictureTime, 0.001, 0.2);
    if (this.#pictureTime) {
      this.fps += (1 / dt - this.fps) * 0.1;
      this.delay += (performance.now() - time - this.delay) * 0.1;
    }
    this.#pictureTime = pictureTime;
    if (looked) this.#lookAround(others);
    const points = this.pickHand(looked && !this.#locked ? others : hands);
    if (points) this.useHand(points, dt);
  }

  // A good hand to follow: it points, and its wrist is in the picture. A resting hand,
  // or one that is half cut off, is not.
  #looksRight(points) { return isPointing(points) && points[0].y < 1 && points[0].y > 0; }

  // Look around in the whole picture? Only if the hand we follow has looked wrong for a
  // moment, because it takes time.
  #wantsLook() {
    const time = now();
    if (this.#doubtSince === null || time - this.#doubtSince < DOUBT_AFTER || time < this.#lookAt) return false;
    // A hand that lies still is probably not playing: keep looking often.
    const still = Math.hypot(this.#x.speed, this.#y.speed) < 0.15;
    this.#lookGap = still ? LOOK_AGAIN[0] : Math.min(LOOK_AGAIN[1], this.#lookGap * 1.6);
    this.#lookAt = time + this.#lookGap;
    return true;
  }

  // Found a hand that points properly, while ours still does not? Then follow that one.
  #lookAround(others) {
    if (!this.#locked || this.#doubtSince === null) return;
    if (!others.some(({ points }) => this.#looksRight(points))) return;
    this.#locked = null;                                       // pickHand now chooses again
    this.#x.reset(); this.#y.reset();
    this.#size = 0;
    this.#firstSeen = now();                                   // the box settles around the new hand
  }

  #following() { return this.#locked && now() - this.#locked.time < WAIT_FOR_HAND; }

  // The part of the picture around the hand we follow, with room to move.
  // The worker hides the rest. null = no hand picked yet, look everywhere.
  #nearHand() {
    if (!this.#following()) return null;
    const { x, y, size } = this.#locked;
    // Just missed it? It moved fast, so look in a bigger area straight away.
    const more = 1 + this.#misses;
    const wide = Math.max(0.2, 1.6 * size) * more, high = Math.max(0.35, 2.6 * size) * more;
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
      const cost = hand => Math.hypot(hand.x - x, hand.y - y) + (hand.side === side ? 0 : 0.15);
      const limit = Math.min(0.42, SAME_HAND + 0.05 * this.#misses);
      best = seen.filter(hand => cost(hand) < limit).sort((a, b) => cost(a) - cost(b))[0];
    } else {
      // Choosing a new hand: the closest one to the camera, and a pointing one comes first.
      const score = hand => palmLength(hand.points, 16 / 9) * (isPointing(hand.points) ? 2 : 1);
      best = seen.sort((a, b) => score(b) - score(a))[0];
    }
    if (!best) { this.#misses++; return null; }
    this.#misses = 0;
    if (this.#looksRight(best.points)) {
      this.#doubtSince = null;
      this.#lookGap = LOOK_AGAIN[0];
    } else this.#doubtSince ??= time;
    this.#locked = { x: best.x, y: best.y, side: best.side, time,
                     size: palmLength(best.points, 16 / 9) };
    return best.points;
  }

  useHand(points, dt) {
    if (!this.handVisible()) {           // a new hand: forget the old one
      this.#x.reset(); this.#y.reset();
      this.#size = 0;
    }
    const x = 1 - points[FINGERTIP].x;                       // 1 - x: like a mirror
    const y = points[FINGERTIP].y;
    this.tip = { x, y };
    if (!this.reach || now() - this.#lastSeen > NEW_PLAYER) this.#firstSeen = now();
    this.#lastSeen = now();
    // Seconds since we last saw this hand, also counting pictures without it.
    dt = clamp(this.#pictureTime - this.#handTime, 0.001, 0.6);
    this.#handTime = this.#pictureTime;

    const aspect = (this.video.videoWidth || 16) / (this.video.videoHeight || 9);
    const size = palmLength(points, aspect);
    this.#fitReach(size, aspect, x, y, dt);
    this.seen = { x: clamp((x - this.reach.left) / this.reach.w, 0, 1),
                  y: clamp((y - this.reach.top) / this.reach.h, 0, 1) };
    const age = clamp(now() - this.#pictureTime, 0, 0.2);
    this.#x.update((x - this.reach.left) / this.reach.w, dt, age);
    this.#y.update((y - this.reach.top) / this.reach.h, dt, age);
  }

  // Fit the reach box to this player, on every picture:
  // 1. Start: for the first moment, the box settles around the finger.
  // 2. Size: a hand far away looks small, so its box is small too.
  // 3. Place: if the finger goes past an edge, the box slides along with it. So the
  //    finger is always inside, however you sit and however the screen is tilted.
  // 4. Limit: by itself, the box never grows to where the hand would leave the picture.
  #fitReach(size, aspect, x, y, dt) {
    const settling = now() - this.#firstSeen < SETTLE_TIME;
    const speed = settling ? 6 : 0.7;
    this.#size = this.#size ? this.#size + (size - this.#size) * (1 - Math.exp(-speed * dt)) : size;
    const sideX = Math.min(0.3, 0.75 * this.#size / aspect);               // half a hand
    // Above the fingertip there is nothing; below it is the rest of the hand.
    const above = 0.05, below = Math.min(0.42, 1.5 * this.#size);
    const w = clamp(REACH_WIDE * this.#size / aspect, SMALLEST_REACH, 1 - 2 * sideX);
    const h = clamp(REACH_HIGH * this.#size, SMALLEST_REACH, 1 - above - below);

    const old = settling || !this.reach ? { left: x - w / 2, top: y - h / 2, w, h } : this.reach;
    // One direction at a time: from = the old start of the box, long = its old length.
    const place = (at, from, long, newLong, first, last) => {
      // Resize around the finger, so that changing the size never moves the hammer.
      let start = at - clamp((at - from) / long, 0, 1) * newLong;
      // Where the finger has already been is fine too, even outside the limits.
      if (!settling) { first = Math.min(first, from); last = Math.max(last, from + long); }
      start = clamp(start, first, Math.max(first, last - newLong));
      return clamp(clamp(start, at - newLong, at), 0, 1 - newLong);        // the finger is always inside
    };
    this.reach = { left: place(x, old.left, old.w, w, sideX, 1 - sideX),
                   top: place(y, old.top, old.h, h, above, 1 - below), w, h };
  }

  handVisible() {
    // On a slow device pictures come rarely, so wait for a few of them first.
    const patience = Math.max(HAND_LOST_AFTER, 3 / Math.max(this.fps, 2));
    return now() - this.#lastSeen <= patience;
  }

  // Where the hammer is on the board, from 0 to 1, or null if there is no hand.
  aim() {
    if (!this.handVisible() || this.#x.value === null) return null;
    const time = now();
    return { x: clamp(this.#x.at(time), 0, 1), y: clamp(this.#y.at(time), 0, 1) };
  }

  // Which part is slow, in plain words. For the line under the game.
  speedReport(screenFps) {
    if (!this.ready || !this.cameraFps) return "";
    const numbers = `Camera ${Math.round(this.cameraFps)} pictures/s, hand finder ${Math.round(this.took)} ms `
      + `(${this.chip}), screen ${Math.round(screenFps)}/s.`;
    const verdict = this.cameraFps < 22 ? "Slow part: the camera. Turn on a bright light in front of you."
      : this.took > 45 ? "Slow part: the hand finder. Plug in the charger and close other tabs."
      : screenFps < 45 ? "Slow part: the screen. Close other tabs and videos."
      : "Speed is good.";
    return `${verdict} ${numbers}`;
  }

  // A short tip if the hand is badly placed or was lost, or "" if all is well.
  advice() {
    if (!this.tip) return "SHOW YOUR HAND";
    const { x, y } = this.tip, lost = !this.handVisible() || this.#misses > 5;
    if (this.#size > 0.36) return "TOO CLOSE - MOVE BACK";
    if (!lost) return "";
    if (x < 0.25) return "MOVE YOUR HAND RIGHT";
    if (x > 0.75) return "MOVE YOUR HAND LEFT";
    if (y > 0.6) return "HOLD YOUR HAND HIGHER";
    if (y < 0.15) return "HOLD YOUR HAND LOWER";
    return "SHOW YOUR HAND";
  }
}
