// hand-worker.js - finds the hand, in a background thread of its own.
// The game keeps drawing smoothly even while a picture is being studied.
//
// Two finders share the work:
//   chooser  - sees up to two hands, but is slower. Used only until a hand is picked.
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
let makeFollower = null;                 // set while we find out which chip is faster

async function load(model) {
  const { HandLandmarker } = await import("./lib/vision_bundle.mjs");
  const files = {
    wasmLoaderPath: new URL("lib/vision_wasm_internal.js", location.href).href,
    wasmBinaryPath: new URL("lib/vision_wasm_internal.wasm", location.href).href,
  };
  const make = (delegate, numHands) => HandLandmarker.createFromOptions(files, {
    baseOptions: { modelAssetBuffer: model.slice(), delegate },
    runningMode: "VIDEO",
    numHands,
    // The follower only sees the area around a hand we already know is there,
    // so it can be less strict. That keeps hold of blurred or dim hands.
    minHandDetectionConfidence: numHands === 1 ? 0.35 : 0.5,
    minHandPresenceConfidence: numHands === 1 ? 0.35 : 0.5,
    minTrackingConfidence: numHands === 1 ? 0.35 : 0.5,
  });
  chooser = await make("CPU", 2);
  try {
    follower = await make("GPU", 1);     // the graphics chip is usually fastest
    makeFollower = () => make("CPU", 1);
  } catch {
    follower = await make("CPU", 1);
  }
}

// On some laptops the graphics chip is slower than the processor. If following is
// slow, try the processor for a moment and keep whichever is quicker.
const SLOW = 22;                         // milliseconds for one picture
const WARM_UP = 10, SAMPLE = 20;         // pictures to skip, pictures to measure
let times = [], graphics = null, graphicsTime = 0;

async function keepTheFaster(time) {
  times.push(time);
  if (times.length < WARM_UP + SAMPLE) return;
  const typical = times.slice(WARM_UP).sort((a, b) => a - b)[SAMPLE / 2];
  times = [];
  if (graphics) {                        // the processor has had its turn
    const slower = typical < graphicsTime ? graphics : follower;
    if (slower === follower) follower = graphics;
    slower.close();
    graphics = makeFollower = null;
  } else if (typical > SLOW) {
    try {
      const processor = await makeFollower();
      graphics = follower;
      graphicsTime = typical;
      follower = processor;
      times = [];
    } catch { makeFollower = null; }
  } else makeFollower = null;            // fast enough: nothing to do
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
  const { picture, time, near } = data;  // near = area around the picked hand, or null
  let hands = [];
  const started = performance.now();
  try {
    measureLight(picture, time);
    const result = (near ? follower : chooser).detectForVideo(onlyNear(picture, near), time);
    hands = result.landmarks.map((points, i) => ({
      points,                                                    // places in the picture, 0 to 1
      side: result.handednesses[i]?.[0]?.categoryName ?? "",     // "Left" or "Right"
    }));
  } catch (error) {
    console.warn(error);
  }
  picture.close();
  const took = performance.now() - started;
  self.postMessage({ hands, time });
  if (makeFollower && near && hands.length) await keepTheFaster(took);
};
