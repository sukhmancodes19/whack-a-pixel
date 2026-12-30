// hand-worker.js - finds the hand, in a background thread of its own.
// The game keeps drawing smoothly even while a picture is being studied.
//
// Two finders share the work:
//   chooser  - sees up to two hands in the whole picture, but is slower. Used until a
//              hand is picked, and for a quick look around when that hand looks wrong.
//   follower - fast, sees one hand. Everything away from the picked hand is painted
//              black first, so it cannot jump to another hand.

// MediaPipe tries to send a small usage log to Google. Only allow our own files.
const realFetch = self.fetch;
self.fetch = (address, options) => {
  const url = new URL(address.url ?? address, location.href);
  if (url.origin !== location.origin) return Promise.reject(new TypeError("Blocked: " + url.host));
  return realFetch(address, options);
};

let chooser = null, follower = null;
let tryGraphics = null;                  // set until we know which chip to use
let chip = "processor";

async function load(model) {
  const { HandLandmarker } = await import("./lib/vision_bundle.mjs");
  const files = {
    wasmLoaderPath: new URL("lib/vision_wasm_internal.js", location.href).href,
    wasmBinaryPath: new URL("lib/vision_wasm_internal.wasm", location.href).href,
  };
  const make = (delegate, numHands, runningMode = "VIDEO") => HandLandmarker.createFromOptions(files, {
    baseOptions: { modelAssetBuffer: model.slice(), delegate },
    runningMode,
    numHands,
    // The follower only sees the area around a hand we already know is there,
    // so it can be less strict. That keeps hold of blurred or dim hands.
    minHandDetectionConfidence: numHands === 1 ? 0.35 : 0.6,
    minHandPresenceConfidence: numHands === 1 ? 0.35 : 0.6,
    minTrackingConfidence: numHands === 1 ? 0.35 : 0.5,
  });
  chooser = await make("CPU", 2, "IMAGE");                    // studies every picture afresh
  // The processor is the calm choice: the graphics chip is also busy drawing the page,
  // so using it for hands as well can make everything stutter.
  follower = await make("CPU", 1);
  tryGraphics = () => make("GPU", 1);
  // The first few pictures are always slow. Get them over with before the game starts.
  const blank = new OffscreenCanvas(640, 360);
  blank.getContext("2d").fillRect(0, 0, 640, 360);
  for (let i = 1; i <= 3; i++) { chooser.detect(blank); follower.detectForVideo(blank, i); }
}

// Only if the processor is too slow, give the graphics chip a short try and keep it
// if it is clearly faster. The try stops at once if it is going badly.
const SLOW = 38;                         // milliseconds for one picture
let times = [], processor = null, processorTime = 0;
const middle = list => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)];

async function pickChip(time) {
  times.push(time);
  if (!processor) {
    if (times.length < 30) return;
    processorTime = middle(times);
    times = [];
    if (processorTime < SLOW) { tryGraphics = null; return; }
    try {
      const graphics = await tryGraphics();
      processor = follower;
      follower = graphics;
      chip = "graphics chip";
      times = [];
    } catch { tryGraphics = null; }
    return;
  }
  if (times.length < 6) return;          // skip its slow first pictures
  const typical = middle(times.slice(3));
  const bad = typical > processorTime * 0.8;
  if (!bad && times.length < 20) return;
  if (bad) {
    follower.close();
    follower = processor;
    chip = "processor";
  } else processor.close();
  processor = tryGraphics = null;
}

// Dark room: measure the brightness twice a second and brighten the picture to match.
const tiny = new OffscreenCanvas(16, 9), tinyPen = tiny.getContext("2d", { willReadFrequently: true });
let boost = 1, lastMeasured = -999;
function measureLight(picture, time) {
  if (time - lastMeasured < 500) return;
  lastMeasured = time;
  tinyPen.drawImage(picture, 0, 0, 16, 9);
  const { data } = tinyPen.getImageData(0, 0, 16, 9);
  let sum = 0;
  for (let i = 0; i < data.length; i += 4) sum += (data[i] + data[i + 1] + data[i + 2]) / 3;
  const light = sum / (data.length / 4);                         // 0 = black, 255 = white
  boost = light < 80 ? Math.min(4, 100 / Math.max(light, 1)) : 1;
}

// A copy of the picture that shows only the area around the picked hand.
const paper = new OffscreenCanvas(1, 1), pen = paper.getContext("2d");
function onlyNear(picture, near) {
  const { left, top, right, bottom } = near ?? { left: 0, top: 0, right: 1, bottom: 1 };
  const { width, height } = picture;
  if (paper.width !== width || paper.height !== height) { paper.width = width; paper.height = height; }
  pen.fillStyle = "black";
  pen.fillRect(0, 0, width, height);
  const x = left * width, y = top * height, w = (right - left) * width, h = (bottom - top) * height;
  pen.filter = boost > 1 ? `brightness(${boost})` : "none";
  pen.drawImage(picture, x, y, w, h, x, y, w, h);
  pen.filter = "none";
  return paper;
}

self.onmessage = async ({ data }) => {
  if (data.model) {
    try {
      await load(data.model);
      self.postMessage({ ready: true });
    } catch (error) {
      self.postMessage({ error: String(error) });
    }
    return;
  }
  // near = area around the picked hand, or null. look = also look around in the whole picture
  const { picture, time, near, look } = data;
  let hands = [], others = null;
  const started = performance.now();
  try {
    measureLight(picture, time);
    const list = result => result.landmarks.map((points, i) => ({
      points,                                                    // places in the picture, 0 to 1
      side: result.handednesses[i]?.[0]?.categoryName ?? "",     // "Left" or "Right"
    }));
    if (near) hands = list(follower.detectForVideo(onlyNear(picture, near), time));
    if (!near || look) others = list(chooser.detect(onlyNear(picture, null)));
    if (!near) hands = others;
  } catch (error) {
    console.warn(error);
  }
  picture.close();
  const took = performance.now() - started;
  self.postMessage({ hands, others, time, took, chip, looked: Boolean(look) });
  if (tryGraphics && near && !look && hands.length) await pickChip(took);
};
