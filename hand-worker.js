// hand-worker.js - finds the hand, in a background thread of its own.
// The game keeps drawing smoothly even while a picture is being studied.

// MediaPipe tries to send a small usage log to Google. Only allow our own files.
const realFetch = self.fetch;
self.fetch = (address, options) => {
  const url = new URL(address.url ?? address, location.href);
  if (url.origin !== location.origin) return Promise.reject(new TypeError("Blocked: " + url.host));
  return realFetch(address, options);
};

let landmarker = null;
let trySwitch = null;            // set while we are finding out which chip is faster
let times = [];                  // how long the last pictures took, in milliseconds

const SLOW = 45;                 // slower than this: see if the processor does better
const WARM_UP = 10, SAMPLE = 20;

async function load(model) {
  const { HandLandmarker } = await import("./lib/vision_bundle.mjs");
  const files = {
    wasmLoaderPath: new URL("lib/vision_wasm_internal.js", location.href).href,
    wasmBinaryPath: new URL("lib/vision_wasm_internal.wasm", location.href).href,
  };
  const make = delegate => HandLandmarker.createFromOptions(files, {
    baseOptions: { modelAssetBuffer: model.slice(), delegate },
    runningMode: "VIDEO",
    numHands: 1,
  });
  try {
    landmarker = await make("GPU");      // the graphics chip is usually fastest
    trySwitch = () => make("CPU");
  } catch {
    landmarker = await make("CPU");
  }
}

// On some laptops the graphics chip is slower than the processor. If tracking is
// slow, try the processor for a moment and keep whichever is quicker.
let graphics = null, graphicsTime = 0;
async function keepTheFaster(time) {
  times.push(time);
  if (times.length < WARM_UP + SAMPLE) return;
  const typical = times.slice(WARM_UP).sort((a, b) => a - b)[SAMPLE / 2];
  times = [];
  if (graphics) {                        // the processor has had its turn
    const slower = typical < graphicsTime ? graphics : landmarker;
    if (slower === landmarker) landmarker = graphics;
    slower.close();
    graphics = trySwitch = null;
  } else if (typical > SLOW) {
    try {
      const processor = await trySwitch();
      graphics = landmarker;
      graphicsTime = typical;
      landmarker = processor;
      times = [];
    } catch { trySwitch = null; }
  } else trySwitch = null;               // fast enough: nothing to do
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
  const { picture, time } = data;
  let points = null, points3d = null;
  const started = performance.now();
  try {
    const result = landmarker.detectForVideo(picture, time);
    points = result.landmarks[0] ?? null;            // places in the picture, 0 to 1
    points3d = result.worldLandmarks[0] ?? null;     // real 3D shape of the hand
  } catch (error) {
    console.warn(error);
  }
  picture.close();
  const took = performance.now() - started;
  self.postMessage({ points, points3d, time, took });
  if (trySwitch && points) await keepTheFaster(took);
};
