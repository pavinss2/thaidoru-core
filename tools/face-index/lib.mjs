// Shared by build.mjs and learn.mjs: the model, embedding and vector helpers.
// The recogniser in the browser (cheki-tracker-v2 lib/faceRecognizer.ts) must
// use the same model version, detector options and flip-averaging as below.
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
import sharp from 'sharp';

const require = createRequire(import.meta.url);
export const tf = require('@tensorflow/tfjs-node');
export const faceapi = require('@vladmandic/face-api');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(__dirname, '../..');
export const DATA = path.join(ROOT, 'src/data');
const MODEL_DIR = path.join(__dirname, 'node_modules/@vladmandic/face-api/model');

export const MODEL_ID = '@vladmandic/face-api@1.7.15 ssd_mobilenetv1+face_landmark_68+face_recognition flip-avg';
const MAX_SIDE = 1280; // downscale big photos before detection
/** face-api is at least this sure the face is a man's: the fan (the library's idols are women). */
export const FAN_MALE_PROBABILITY = 0.85;

// ---------- vector helpers (mirrored in cheki-tracker-v2 lib/faceMatch.ts) ----------
export const normalize = (v) => { const n = Math.hypot(...v) || 1; return v.map((x) => x / n); };
export const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };
export const center = (v, mean) => normalize(v.map((x, i) => x - mean[i]));
export function encode(v, scale) {
  const q = Int8Array.from(v, (x) => Math.max(-127, Math.min(127, Math.round(x * scale))));
  return Buffer.from(q.buffer).toString('base64');
}
export function decode(b64, scale) {
  const buf = Buffer.from(b64, 'base64');
  return Array.from(new Int8Array(buf.buffer, buf.byteOffset, buf.length), (x) => x / scale);
}
/** int8 scale that fits every value of these vectors. */
// A loop, not Math.max(...all values): thousands of refs x 128 overflow the call stack.
export const scaleFor = (vecs) => {
  let max = 0.01;
  for (const v of vecs) for (const x of v) if (Math.abs(x) > max) max = Math.abs(x);
  return Math.floor(127 / max);
};
export const keyOf = (prefix, data) => `${prefix}:${crypto.createHash('sha1').update(data).digest('hex').slice(0, 12)}`;

// ---------- model ----------
export async function loadModels({ gender = false } = {}) {
  await faceapi.nets.ssdMobilenetv1.loadFromDisk(MODEL_DIR);
  await faceapi.nets.faceLandmark68Net.loadFromDisk(MODEL_DIR);
  await faceapi.nets.faceRecognitionNet.loadFromDisk(MODEL_DIR);
  if (gender) await faceapi.nets.ageGenderNet.loadFromDisk(MODEL_DIR);
}

/**
 * Every face in the image, largest first: { score, area, vec, likelyFan } (vec =
 * unit, uncentred). likelyFan needs loadModels({ gender: true }).
 */
export async function embedFaces(input, { minScore = 0.5, gender = false } = {}) {
  const { data, info } = await sharp(input)
    .rotate() // honour EXIF orientation
    .resize({ width: MAX_SIDE, height: MAX_SIDE, fit: 'inside', withoutEnlargement: true })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const img = tf.tensor3d(data, [info.height, info.width, 3]);
  try {
    const options = new faceapi.SsdMobilenetv1Options({ minConfidence: minScore, maxResults: 20 });
    const found = faceapi.detectAllFaces(img, options).withFaceLandmarks();
    const faces = gender ? await found.withAgeAndGender() : await found;
    const out = [];
    for (const f of faces) {
      const [crop] = await faceapi.extractFaceTensors(img, [f.alignedRect]);
      const flipped = tf.reverse(crop, 1);
      const a = await faceapi.computeFaceDescriptor(crop);
      const b = await faceapi.computeFaceDescriptor(flipped);
      tf.dispose([crop, flipped]);
      out.push({
        score: f.detection.score,
        area: f.detection.box.area,
        x: Math.round(f.detection.box.x),
        vec: normalize(Array.from(a, (x, i) => x + b[i])),
        likelyFan: gender && f.gender === 'male' && f.genderProbability >= FAN_MALE_PROBABILITY,
      });
    }
    return out.sort((x, y) => y.area - x.area);
  } finally {
    img.dispose();
  }
}

export async function download(url) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 20000);
  try {
    const res = await fetch(url, { signal: ctrl.signal, headers: { 'User-Agent': 'thaidoru-face-index/1.0' } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return Buffer.from(await res.arrayBuffer());
  } finally {
    clearTimeout(timer);
  }
}
