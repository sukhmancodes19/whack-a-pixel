// tracker.js - the "eyes" of the game.
// Reads the webcam, asks MediaPipe where the hand is, and smooths the fingertip.

const INDEX_FINGERTIP = 8;     // MediaPipe numbers the 21 hand points 0 to 20
const HAND_LOST_AFTER = 0.25;  // seconds without a hand before we say "no hand"

// Only this middle part of the camera picture is used, so a small hand
// movement covers the whole board. Smaller box = faster hammer.
const REACH = { left: 0.20, top: 0.15, right: 0.80, bottom: 0.72 };

const STEADY = 0.6;            // how much we follow a hand that is nearly still
const QUICK = 14;              // how much extra we follow a hand that moves fast
const LOOK_AHEAD = 0.02;       // seconds to guess forward, to cancel camera delay
const MODEL_BYTES = 7819105;

const now = () => performance.now() / 1000;
const clamp = (n, low, high) => Math.min(high, Math.max(low, n));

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
  fps = 0;
  video = document.createElement("video");
  crop = { x: 0, y: 0, w: 1, h: 1 };   // the 16:9 part of the camera picture we use
  rawFinger = null;                    // finger inside that part, for the preview
  #x = new SmoothNumber();
  #y = new SmoothNumber();
  #lastSeen = -9;
  #pictureTime = 0;
  #landmarker = null;
  #stream = null;

  // Must be called from a click, because the browser asks for permission here.
  async start() {
    this.status = "ALLOW THE CAMERA";
    this.#stream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 640 }, height: { ideal: 360 },
               frameRate: { ideal: 60 }, facingMode: "user" },
      audio: false,
    });
    this.video.muted = true;
    this.video.playsInline = true;
    this.video.srcObject = this.#stream;
    await this.video.play();
    this.#landmarker = await this.#loadModel();
    this.ready = true;
    this.status = "CAMERA READY";
    this.#watch();
  }

  stop() {
    this.ready = false;
    this.#stream?.getTracks().forEach(track => track.stop());
    this.#landmarker?.close();
    this.#landmarker = null;
  }

  async #loadModel() {
    this.status = "LOADING HAND TRACKER";
    const reply = await fetch("lib/hand_landmarker.task");
    if (!reply.ok) throw new Error("Hand model: " + reply.status);
    const model = new Uint8Array(MODEL_BYTES);
    const reader = reply.body.getReader();
    let got = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      model.set(value, got);
      got += value.length;
      this.status = `LOADING HAND TRACKER ${Math.round(100 * got / MODEL_BYTES)}%`;
    }
    this.status = "STARTING HAND TRACKER";
    const { HandLandmarker } = await import("./lib/vision_bundle.mjs");
    const files = {
      wasmLoaderPath: new URL("lib/vision_wasm_internal.js", document.baseURI).href,
      wasmBinaryPath: new URL("lib/vision_wasm_internal.wasm", document.baseURI).href,
    };
    const make = delegate => HandLandmarker.createFromOptions(files, {
      baseOptions: { modelAssetBuffer: model.slice(), delegate },
      runningMode: "VIDEO",
      numHands: 1,
    });
    try {
      return await make("GPU");        // the graphics chip is fastest
    } catch (error) {
      console.warn("No GPU, using the processor instead:", error);
      return await make("CPU");
    }
  }

  // Look at every new camera picture once.
  #watch() {
    let lastVideoTime = -1;
    const look = () => {
      if (!this.#landmarker) return;
      if (this.video.currentTime !== lastVideoTime && this.video.videoWidth) {
        lastVideoTime = this.video.currentTime;
        this.#findFinger();
      }
      requestAnimationFrame(look);
    };
    look();
  }

  #findFinger() {
    const time = now();
    const dt = clamp(time - this.#pictureTime, 0.001, 0.2);
    if (this.#pictureTime) this.fps += (1 / dt - this.fps) * 0.1;
    this.#pictureTime = time;

    // Which part of the picture has the same wide shape as the game?
    const { videoWidth: width, videoHeight: height } = this.video;
    const wide = width * 9 > height * 16;
    const w = wide ? height * 16 / 9 / width : 1;
    const h = wide ? 1 : width * 9 / 16 / height;
    this.crop = { x: (1 - w) / 2, y: (1 - h) / 2, w, h };

    const hand = this.#landmarker.detectForVideo(this.video, performance.now()).landmarks[0];
    if (!hand) return;
    const tip = hand[INDEX_FINGERTIP];
    const x = 1 - (tip.x - this.crop.x) / w;      // 1 - x makes it act like a mirror
    const y = (tip.y - this.crop.y) / h;
    if (!this.handVisible()) { this.#x.reset(); this.#y.reset(); }
    this.#x.update((x - REACH.left) / (REACH.right - REACH.left), dt);
    this.#y.update((y - REACH.top) / (REACH.bottom - REACH.top), dt);
    this.rawFinger = { x, y };
    this.#lastSeen = time;
  }

  handVisible() {
    // On a slow device pictures come rarely, so wait for a few of them first.
    const patience = Math.max(HAND_LOST_AFTER, 3 / Math.max(this.fps, 2));
    return now() - this.#lastSeen <= patience;
  }

  // Finger position on the board from 0 to 1, or null if there is no hand.
  finger() {
    if (!this.handVisible() || this.#x.value === null) return null;
    const ahead = Math.min(now() - this.#pictureTime, LOOK_AHEAD);
    const guess = number => clamp(
      number.value + number.speed * ahead * Math.min(1, Math.abs(number.speed) / 0.5), 0, 1);
    return { x: guess(this.#x), y: guess(this.#y) };
  }
}
