// Learns idol faces from logged chekis and adds them to src/data/face-extra.json,
// which build.mjs merges into the face index. Cheki photos are what Cheki
// Tracker's "Identify from photo" sees, so they help far more than avatars.
//
//   node learn.mjs --photos photos.json [--dry-run]
//
// photos.json is [{ url, members: [member ids] }] (or { file } for a local photo): one entry per cheki photo
// with the idols logged on it (cheki-tracker-v2 scripts/exportChekiPhotos.mjs,
// workflow "Learn idol faces"). Photos are downloaded in memory only. The
// output holds embeddings only, keyed by a hash of the photo and face number:
// no links, no photos, and faces read as male (the fan) are never kept.
//
// Which face is which idol:
//   - one idol logged: every face that matches her index refs well enough
//     (a single face is taken as hers if she has no refs yet);
//   - several idols: faces are paired with idols by best score, each pair
//     needing a clear lead over the face's next-best idol on that photo;
//     extra faces (several polaroids) go to their best idol if it clearly wins.
// It runs twice, so faces learned in the first round help place the rest.
import fs from 'fs';
import path from 'path';
import {
  DATA, MODEL_ID, normalize, dot, center, encode, decode, scaleFor, keyOf, loadModels, embedFaces, download,
} from './lib.mjs';

const INDEX_PATH = path.join(DATA, 'face-index.json');
const EXTRA_PATH = path.join(DATA, 'face-extra.json');
const MIN_FACE_SCORE = 0.4;   // same as the browser: chekis are harder photos
const SOLO_SCORE = 0.3;       // one idol logged: face must score this against her refs
const PAIR_SCORE = 0.3;       // several idols: pair score...
const PAIR_MARGIN = 0.05;     // ...and lead over the face's next idol on the photo
const EXTRA_SCORE = 0.4;      // a face beyond one per idol
const EXTRA_MARGIN = 0.1;
const MAX_PER_MEMBER = 20;    // cheki faces kept per idol
const PARALLEL = 6;           // downloads in flight

const args = process.argv.slice(2);
const optVal = (n) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined; };
const PHOTOS = optVal('--photos');
const DRY_RUN = args.includes('--dry-run');
if (!PHOTOS) {
  console.error('usage: node learn.mjs --photos photos.json [--dry-run]');
  process.exit(1);
}

const photos = JSON.parse(fs.readFileSync(PHOTOS, 'utf-8'));
const index = JSON.parse(fs.readFileSync(INDEX_PATH, 'utf-8'));
if (index.model !== MODEL_ID) throw new Error(`face-index.json is "${index.model}", expected "${MODEL_ID}": rebuild it first.`);
const known = new Set(JSON.parse(fs.readFileSync(path.join(DATA, 'members.json'), 'utf-8')).map((m) => m.id));
const mean = index.mean;

// Existing cheki faces (kept), then the index's own refs, centred, as the pool to match against.
const previous = fs.existsSync(EXTRA_PATH) ? JSON.parse(fs.readFileSync(EXTRA_PATH, 'utf-8')) : null;
const learned = new Map(); // id -> Map(key -> uncentred unit vec)
if (previous?.model === MODEL_ID) {
  for (const [id, m] of Object.entries(previous.members || {})) {
    learned.set(id, new Map(m.keys.map((k, i) => [k, normalize(decode(m.refs[i], previous.scale))])));
  }
}
const pool = new Map(); // id -> centred vecs
for (const [id, m] of Object.entries(index.members)) {
  pool.set(id, m.refs.filter((r, i) => !m.keys[i].startsWith('c:')).map((b) => center(decode(b, index.scale), mean)));
}
const addToPool = (id, vec) => pool.set(id, [...(pool.get(id) || []), center(vec, mean)]);
for (const [id, faces] of learned) for (const v of faces.values()) addToPool(id, v);
const score = (vec, id) => {
  const refs = pool.get(id) || [];
  return refs.length ? Math.max(...refs.map((r) => dot(vec, r))) : -1;
};

await loadModels({ gender: true });

// Download + embed every photo once (in memory), PARALLEL downloads at a time.
const stats = { photos: photos.length, failed: 0, noFace: 0, fans: 0, faces: 0 };
const embedded = []; // { members, faces: [{ key, vec, c }] }
const usable = photos.filter((p) => (p?.url || p?.file) && Array.isArray(p.members) && p.members.length && p.members.every((id) => known.has(id)));
stats.unknownMember = photos.length - usable.length;
for (let i = 0; i < usable.length; i += PARALLEL) {
  const batch = usable.slice(i, i + PARALLEL);
  const bytes = await Promise.all(batch.map((p) => (p.file ? fs.promises.readFile(p.file) : download(p.url)).catch(() => null)));
  for (let j = 0; j < batch.length; j++) {
    if (!bytes[j]) { stats.failed++; continue; }
    let faces;
    try {
      faces = await embedFaces(bytes[j], { minScore: MIN_FACE_SCORE, gender: true });
    } catch {
      stats.failed++; // not an image
      continue;
    }
    const photoKey = keyOf('c', bytes[j]);
    const idols = faces.filter((f) => !f.likelyFan);
    stats.fans += faces.length - idols.length;
    stats.faces += idols.length;
    if (!idols.length) { stats.noFace++; continue; }
    embedded.push({
      members: [...new Set(batch[j].members)],
      faces: idols.map((f, n) => ({ key: keyOf('c', `${photoKey}:${n}`), vec: f.vec, c: center(f.vec, mean), x: f.x })),
    });
  }
  if ((i / PARALLEL) % 10 === 0) console.log(`  ${Math.min(i + PARALLEL, usable.length)}/${usable.length} photos`);
}

/** Which face goes to which idol on one photo: [faceIndex, id][] */
function assign({ members, faces }) {
  if (members.length === 1) {
    const [id] = members;
    if (!(pool.get(id) || []).length) return faces.length === 1 ? [[0, id]] : [];
    return faces.map((f, i) => [i, id]).filter(([i]) => score(faces[i].c, id) >= SOLO_SCORE);
  }
  const s = faces.map((f) => members.map((id) => score(f.c, id)));
  const lead = (fi, mi) => s[fi][mi] - Math.max(-1, ...s[fi].filter((_, k) => k !== mi));
  const pairs = s.flatMap((row, fi) => row.map((v, mi) => [v, fi, mi])).sort((a, b) => b[0] - a[0]);
  const out = [];
  const usedF = new Set(), usedM = new Set();
  for (const [v, fi, mi] of pairs) {
    if (usedF.has(fi) || usedM.has(mi) || v < PAIR_SCORE || lead(fi, mi) < PAIR_MARGIN) continue;
    usedF.add(fi); usedM.add(mi);
    out.push([fi, members[mi]]);
  }
  for (let fi = 0; fi < faces.length; fi++) {
    if (usedF.has(fi)) continue;
    const mi = s[fi].indexOf(Math.max(...s[fi]));
    if (s[fi][mi] >= EXTRA_SCORE && lead(fi, mi) >= EXTRA_MARGIN) out.push([fi, members[mi]]);
  }
  return out;
}

const taken = new Set([...learned.values()].flatMap((m) => [...m.keys()]));
let added = 0;
for (const round of [1, 2]) {
  let n = 0;
  for (const photo of embedded) {
    for (const [fi, id] of assign(photo)) {
      const f = photo.faces[fi];
      if (process.env.LEARN_DEBUG) console.log(`  ${photo.members.join('+')}: face at x=${f.x} -> ${id} (${score(f.c, id).toFixed(2)})`);
      if (taken.has(f.key)) continue;
      const mine = learned.get(id) || new Map();
      if (mine.size >= MAX_PER_MEMBER) continue;
      mine.set(f.key, f.vec);
      learned.set(id, mine);
      taken.add(f.key);
      addToPool(id, f.vec);
      n++;
    }
  }
  console.log(`Round ${round}: ${n} faces learned`);
  added += n;
}

const entries = [...learned.entries()].filter(([id, m]) => m.size && known.has(id)).sort(([a], [b]) => a.localeCompare(b));
console.log(JSON.stringify(stats));
console.log(`Learned ${added} new faces; ${entries.length} idols have cheki faces:`);
console.log(entries.map(([id, m]) => `${id} ${m.size}`).join(', '));
if (DRY_RUN) {
  console.log('Dry run: nothing written.');
  process.exit(0);
}
const scale = scaleFor(entries.flatMap(([, m]) => [...m.values()]));
const out = {
  version: 1,
  model: MODEL_ID,
  scale,
  members: Object.fromEntries(entries.map(([id, m]) => [id, { keys: [...m.keys()], refs: [...m.values()].map((v) => encode(v, scale)) }])),
};
fs.writeFileSync(EXTRA_PATH, JSON.stringify(out) + '\n');
console.log(`Wrote ${path.relative(process.cwd(), EXTRA_PATH)} (${(fs.statSync(EXTRA_PATH).size / 1024).toFixed(0)} KB)`);
