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
    landmarker = await make("GPU");      // the graphics chip is fastest
  } catch {
    landmarker = await make("CPU");
  }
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
  try {
    const result = landmarker.detectForVideo(picture, time);
    points = result.landmarks[0] ?? null;            // places in the picture, 0 to 1
    points3d = result.worldLandmarks[0] ?? null;     // real 3D shape of the hand
  } catch (error) {
    console.warn(error);
  }
  picture.close();
  self.postMessage({ points, points3d, time });
};
