// Builds src/data/face-index.json: face embeddings per idol, used by Cheki
// Tracker's "Identify from photo" (the browser embeds the uploaded cheki with
// the same model and compares). Only embeddings are stored, never photos.
//
// Sources per member:
//   1. assets/avatars/{id}.webp and every assets/avatars/history/{id}/*.webp
//   2. extra photo URLs from src/data/face-refs.json ({ "<member id>": [url, ...] }),
//      downloaded in memory only. A photo with several faces keeps the face that
//      best matches the member's avatars, and only if it clearly does.
//
// Results are cached by source key inside face-index.json, so a run only
// downloads/embeds what is new. Run from this folder:
//   npm ci && node build.mjs [--only id1,id2] [--dry-run] [--eval-only]
//
// The recogniser in the browser (cheki-tracker-v2 lib/faceRecognizer.ts) must
// use the same model version, detector options and flip-averaging as below.

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import { createRequire } from 'module';
import sharp from 'sharp';

const require = createRequire(import.meta.url);
const tf = require('@tensorflow/tfjs-node');
const faceapi = require('@vladmandic/face-api');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
const DATA = path.join(ROOT, 'src/data');
const INDEX_PATH = path.join(DATA, 'face-index.json');
const REFS_PATH = path.join(DATA, 'face-refs.json');
const MODEL_DIR = path.join(__dirname, 'node_modules/@vladmandic/face-api/model');

export const MODEL_ID = '@vladmandic/face-api@1.7.15 ssd_mobilenetv1+face_landmark_68+face_recognition flip-avg';
const MIN_FACE_SCORE = 0.5;     // detector confidence for reference photos
const MAX_URL_REFS = 10;        // extra photos kept per member
const ACCEPT_SCORE = 0.3;       // centred cosine to the member's avatars
const ACCEPT_MARGIN = 0.1;      // ...and this far ahead of the next face in a group photo
const MAX_SIDE = 1280;          // downscale big photos before detection

const args = process.argv.slice(2);
const flag = (n) => args.includes(n);
const optVal = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
const DRY_RUN = flag('--dry-run');
const EVAL_ONLY = flag('--eval-only');
const ONLY = new Set((optVal('--only') || process.env.ONLY_IDS || '').split(',').map((s) => s.trim()).filter(Boolean));

// ---------- vector helpers (mirrored in cheki-tracker-v2 lib/faceMatch.ts) ----------
const normalize = (v) => { const n = Math.hypot(...v) || 1; return v.map((x) => x / n); };
const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };
const center = (v, mean) => normalize(v.map((x, i) => x - mean[i]));
function encode(v, scale) {
  const q = Int8Array.from(v, (x) => Math.max(-127, Math.min(127, Math.round(x * scale))));
  return Buffer.from(q.buffer).toString('base64');
}
function decode(b64, scale) {
  const buf = Buffer.from(b64, 'base64');
  return Array.from(new Int8Array(buf.buffer, buf.byteOffset, buf.length), (x) => x / scale);
}
const keyOf = (prefix, data) => `${prefix}:${crypto.createHash('sha1').update(data).digest('hex').slice(0, 12)}`;

// ---------- model ----------
const detectorOptions = new faceapi.SsdMobilenetv1Options({ minConfidence: MIN_FACE_SCORE, maxResults: 20 });

async function loadModels() {
  await faceapi.nets.ssdMobilenetv1.loadFromDisk(MODEL_DIR);
  await faceapi.nets.faceLandmark68Net.loadFromDisk(MODEL_DIR);
  await faceapi.nets.faceRecognitionNet.loadFromDisk(MODEL_DIR);
}

/** Every face in the image, largest first: { score, area, vec } (vec = unit, uncentred). */
async function embedFaces(input) {
  const { data, info } = await sharp(input)
    .rotate() // honour EXIF orientation
    .resize({ width: MAX_SIDE, height: MAX_SIDE, fit: 'inside', withoutEnlargement: true })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const img = tf.tensor3d(data, [info.height, info.width, 3]);
  try {
    const faces = await faceapi.detectAllFaces(img, detectorOptions).withFaceLandmarks();
    const out = [];
    for (const f of faces) {
      const [crop] = await faceapi.extractFaceTensors(img, [f.alignedRect]);
      const flipped = tf.reverse(crop, 1);
      const a = await faceapi.computeFaceDescriptor(crop);
      const b = await faceapi.computeFaceDescriptor(flipped);
      tf.dispose([crop, flipped]);
      out.push({ score: f.detection.score, area: f.detection.box.area, vec: normalize(Array.from(a, (x, i) => x + b[i])) });
    }
    return out.sort((x, y) => y.area - x.area);
  } finally {
    img.dispose();
  }
}

async function download(url) {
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

// ---------- main ----------
const members = JSON.parse(fs.readFileSync(path.join(DATA, 'members.json'), 'utf-8'));
const faceRefs = fs.existsSync(REFS_PATH) ? JSON.parse(fs.readFileSync(REFS_PATH, 'utf-8')) : {};
const previous = fs.existsSync(INDEX_PATH) ? JSON.parse(fs.readFileSync(INDEX_PATH, 'utf-8')) : null;
const sameModel = previous?.model === MODEL_ID;
if (previous && !sameModel) console.log('Model changed since the last index: rebuilding everything.');

// Previous vectors by member+key (dequantised), plus keys we already rejected.
const cache = new Map();
const rejected = new Map();
if (sameModel) {
  for (const [id, m] of Object.entries(previous.members || {})) {
    m.keys.forEach((k, i) => cache.set(`${id}|${k}`, decode(m.refs[i], previous.scale)));
    for (const k of m.skipped || []) rejected.set(`${id}|${k}`, true);
  }
}

function evaluate(entries, mean) {
  // Leave-one-out: each reference vs every member's other references.
  const byMember = entries.map(([id, r]) => [id, r.refs.map((x) => center(x.vec, mean))]);
  let total = 0, top1 = 0, top3 = 0;
  for (const [id, refs] of byMember) {
    if (refs.length < 2) continue;
    refs.forEach((q, qi) => {
      const scores = byMember.map(([other, ors]) => {
        const pool = other === id ? ors.filter((_, i) => i !== qi) : ors;
        return [other, pool.length ? Math.max(...pool.map((r) => dot(q, r))) : -1];
      }).sort((a, b) => b[1] - a[1]);
      const rank = scores.findIndex(([o]) => o === id);
      total++; if (rank === 0) top1++; if (rank < 3) top3++;
    });
  }
  const pct = (n) => (total ? `${Math.round((n / total) * 100)}%` : 'n/a');
  console.log(`Leave-one-out over ${total} references: top-1 ${pct(top1)}, top-3 ${pct(top3)}`);
}

await loadModels();
const stats = { avatarNew: 0, avatarCached: 0, urlNew: 0, urlCached: 0, urlRejected: 0, urlFailed: 0, noFace: [] };
const result = new Map(); // id -> { refs: [{key, vec}], skipped: [] }

// Pass 1: avatars + history (the anchors).
for (const m of members) {
  if (ONLY.size && !ONLY.has(m.id)) {
    // Keep untouched members exactly as they were.
    const prev = sameModel ? previous.members?.[m.id] : null;
    if (prev) result.set(m.id, { refs: prev.keys.map((k, i) => ({ key: k, vec: normalize(decode(prev.refs[i], previous.scale)) })), skipped: prev.skipped || [] });
    continue;
  }
  const files = [m.avatar_cached_path, ...(m.avatar_history || []).map((h) => h.path)]
    .filter((p) => p && !p.endsWith('default_avatar.webp') && fs.existsSync(path.join(ROOT, p)));
  const refs = [];
  const skipped = [];
  for (const p of files) {
    const bytes = fs.readFileSync(path.join(ROOT, p));
    const key = keyOf('a', bytes);
    if (refs.some((r) => r.key === key)) continue;
    const hit = cache.get(`${m.id}|${key}`);
    if (hit) { refs.push({ key, vec: normalize(hit) }); stats.avatarCached++; continue; }
    if (rejected.has(`${m.id}|${key}`)) { skipped.push(key); stats.noFace.push(p); continue; }
    const faces = await embedFaces(bytes);
    stats.avatarNew++;
    if (faces.length) refs.push({ key, vec: faces[0].vec });
    else { skipped.push(key); stats.noFace.push(p); }
  }
  result.set(m.id, { refs, skipped });
}

// Global mean of the anchors: centring around it is what makes cosine useful
// for this model (raw descriptors of any two faces score ~0.94).
const anchorVecs = [...result.values()].flatMap((r) => r.refs.filter((x) => x.key.startsWith('a:')).map((x) => x.vec));
const mean = anchorVecs.length
  ? normalize(anchorVecs.reduce((acc, v) => acc.map((x, i) => x + v[i]), new Array(128).fill(0)))
  : new Array(128).fill(0);

// Pass 2: extra photos from face-refs.json.
for (const m of members) {
  if (ONLY.size && !ONLY.has(m.id)) continue;
  const urls = (faceRefs[m.id] || []).filter((u) => typeof u === 'string' && u.startsWith('https://'));
  if (!urls.length) continue;
  const entry = result.get(m.id);
  const anchors = entry.refs.filter((r) => r.key.startsWith('a:')).map((r) => center(r.vec, mean));
  let kept = 0;
  for (const url of urls) {
    if (kept >= MAX_URL_REFS) break;
    const key = keyOf('u', url);
    const hit = cache.get(`${m.id}|${key}`);
    if (hit) { entry.refs.push({ key, vec: normalize(hit) }); kept++; stats.urlCached++; continue; }
    if (rejected.has(`${m.id}|${key}`)) { entry.skipped.push(key); continue; }
    let faces;
    try {
      faces = await embedFaces(await download(url));
    } catch (e) {
      console.warn(`  ${m.id}: could not load ${url} (${e.message})`);
      stats.urlFailed++;
      continue; // not cached as rejected: a network blip shouldn't stick
    }
    let pick = null;
    if (anchors.length) {
      const scored = faces
        .map((f) => ({ f, s: Math.max(...anchors.map((a) => dot(center(f.vec, mean), a))) }))
        .sort((a, b) => b.s - a.s);
      const [best, second] = scored;
      if (best && best.s >= ACCEPT_SCORE && (!second || best.s - second.s >= ACCEPT_MARGIN)) pick = best.f;
    } else if (faces.length === 1) {
      pick = faces[0]; // no avatar to compare with: only trust solo photos
    }
    if (pick) { entry.refs.push({ key, vec: pick.vec }); kept++; stats.urlNew++; }
    else { entry.skipped.push(key); stats.urlRejected++; }
  }
}

const entries = [...result.entries()].filter(([, r]) => r.refs.length || r.skipped.length).sort(([a], [b]) => a.localeCompare(b));
evaluate(entries, mean);
console.log(JSON.stringify({ ...stats, noFace: stats.noFace.length }, null, 0));
if (stats.noFace.length) console.log(`No face found in: ${stats.noFace.join(', ')}`);

if (EVAL_ONLY || DRY_RUN) {
  console.log(EVAL_ONLY ? 'Eval only: nothing written.' : 'Dry run: nothing written.');
  process.exit(0);
}

const maxAbs = Math.max(0.01, ...entries.flatMap(([, r]) => r.refs.flatMap((x) => x.vec.map(Math.abs))));
const scale = Math.floor(127 / maxAbs);
const index = {
  version: 1,
  model: MODEL_ID,
  generated_at: new Date().toISOString(),
  dim: 128,
  scale,
  mean: mean.map((x) => Number(x.toFixed(5))),
  members: Object.fromEntries(entries.map(([id, r]) => [id, {
    keys: r.refs.map((x) => x.key),
    refs: r.refs.map((x) => encode(x.vec, scale)),
    ...(r.skipped.length ? { skipped: r.skipped } : {}),
  }])),
};
// Keep the old timestamp when nothing changed, so scheduled runs don't commit noise.
const body = (x) => JSON.stringify({ ...x, generated_at: null });
if (previous && body(previous) === body(index)) index.generated_at = previous.generated_at;
fs.writeFileSync(INDEX_PATH, JSON.stringify(index) + '\n');
const refCount = entries.reduce((n, [, r]) => n + r.refs.length, 0);
console.log(`Wrote ${path.relative(ROOT, INDEX_PATH)}: ${entries.length} members, ${refCount} faces, ${(fs.statSync(INDEX_PATH).size / 1024).toFixed(0)} KB`);
