import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  CompaniesSchema,
  GroupsSchema,
  MembersSchema,
  GroupMembershipsSchema,
  guessShade
} from '../schemas/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '../..');
const DATA_DIR = path.join(ROOT_DIR, 'src/data');

console.log(' Running Automated Validation Suite...');

let passed = 0;
let failed = 0;

function assert(condition: boolean, msg: string) {
  if (condition) {
    console.log(`  PASS: ${msg}`);
    passed++;
  } else {
    console.error(`❌ FAIL: ${msg}`);
    failed++;
  }
}

try {
  const companies = CompaniesSchema.parse(JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'companies.json'), 'utf-8')));
  const groups = GroupsSchema.parse(JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'groups.json'), 'utf-8')));
  const members = MembersSchema.parse(JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'members.json'), 'utf-8')));
  const memberships = GroupMembershipsSchema.parse(JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'memberships.json'), 'utf-8')));

  // Test 1: Schema validation
  assert(companies.length >= 3, `Companies count (${companies.length}) >= 3`);
  assert(groups.length >= 8, `Groups count (${groups.length}) >= 8`);
  assert(members.length >= 40, `Members count (${members.length}) >= 40`);
  assert(memberships.length >= members.length, `Memberships count (${memberships.length}) >= members count (${members.length})`);

  // Test 2: Uniqueness of IDs
  const companyIds = new Set(companies.map(c => c.id));
  assert(companyIds.size === companies.length, 'All company IDs are unique');

  const groupIds = new Set(groups.map(g => g.id));
  assert(groupIds.size === groups.length, 'All group IDs are unique');

  const memberIds = new Set(members.map(m => m.id));
  assert(memberIds.size === members.length, 'All member IDs are unique');

  const membershipIds = new Set(memberships.map(ms => ms.id));
  assert(membershipIds.size === memberships.length, 'All membership IDs are unique');

  // Test 3: Referential integrity
  let allGroupRefsValid = true;
  for (const g of groups) {
    if (!companyIds.has(g.company_id)) allGroupRefsValid = false;
  }
  assert(allGroupRefsValid, 'All groups reference valid companies');

  let allMembershipRefsValid = true;
  for (const ms of memberships) {
    if (!groupIds.has(ms.group_id) || !memberIds.has(ms.member_id)) {
      allMembershipRefsValid = false;
    }
  }
  assert(allMembershipRefsValid, 'All memberships reference valid groups and members');

  // Test 4: Check Yiwha has multiple group memberships
  const yiwhaMemberships = memberships.filter(ms => ms.member_id === 'yiwha');
  assert(yiwhaMemberships.length === 2, `Yiwha has 2 group memberships (found: ${yiwhaMemberships.length})`);
  const soraYiwha = yiwhaMemberships.find(ms => ms.group_id === 'sora-sora');
  const noxYiwha = yiwhaMemberships.find(ms => ms.group_id === 'nox-0ff');
  assert(soraYiwha?.color.name === 'Black' && soraYiwha?.status === 'graduated', 'Yiwha in Sora Sora is Black and Graduated');
  assert(noxYiwha?.color.name === 'White' && noxYiwha?.status === 'active', 'Yiwha in Nox:0ff is White and Active');

  // Test 5: Hex Colors
  const hexRegex = /^#[0-9a-fA-F]{6}$/;
  let allHexValid = true;
  for (const ms of memberships) {
    if (!hexRegex.test(ms.color.hex)) allHexValid = false;
  }
  assert(allHexValid, 'All membership colors have valid 6-char hex codes');

  // Test 5a: Every known color has a main shade (fancy names roll up to a
  // fixed palette for Cheki Tracker). Fix with `npm run fill:shades`.
  const missingShade = memberships.filter(ms => ms.color.shade === null && guessShade(ms.color.name) !== null);
  assert(missingShade.length === 0, `Every named member color has a main shade${missingShade.length ? ` (missing: ${missingShade.map(ms => ms.id).join(', ')})` : ''}`);
  const shadeCases: [string, string | null][] = [
    ['Cream', 'Yellow'], ['Sky Blue', 'Blue'], ['SkyBlue', 'Blue'], ['Blue Cream Soda', 'Blue'],
    ['Matcha Latte Green', 'Green'], ['Bloody Cherry Red', 'Red'], ['Serene White', 'White'],
    ['Midnight Violet', 'Purple'], ['Sakura Warabi', 'Pink'], ['N/A', null]
  ];
  const badGuesses = shadeCases.filter(([name, want]) => guessShade(name) !== want);
  assert(badGuesses.length === 0, `Shade guesses map fancy names to main shades${badGuesses.length ? ` (wrong: ${badGuesses.map(([n]) => n).join(', ')})` : ''}`);

  // Test 5b: status + end_date are the only membership state (is_active and
  // graduated_date were duplicates and were removed)
  const activeHaveNoEndDate = memberships.every(ms => ms.status === 'active' ? !ms.end_date : true);
  assert(activeHaveNoEndDate, 'Active memberships have no end_date');
  const rawMemberships = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'memberships.json'), 'utf8'));
  const noDuplicateKeys = rawMemberships.every((ms: Record<string, unknown>) => !('is_active' in ms) && !('graduated_date' in ms));
  assert(noDuplicateKeys, 'memberships.json has no is_active / graduated_date keys');

  // Test 6: Country format (clean text, no emojis)
  // Plain country names only. Korea was added 2026-11-30 for the Korean idols
  // Pavin follows; cheki-tracker maps these to "🇹🇭 TH" / "🇰🇷 KR".
  const ALLOWED_COUNTRIES = ['Thailand', 'Korea'];
  const allCompaniesCleanCountry = companies.every(c => ALLOWED_COUNTRIES.includes(c.country));
  assert(allCompaniesCleanCountry, `All companies have a plain country name (${ALLOWED_COUNTRIES.join(' / ')})`);

  const allGroupsCleanCountry = groups.every(g => ALLOWED_COUNTRIES.includes(g.country));
  assert(allGroupsCleanCountry, `All groups have a plain country name (${ALLOWED_COUNTRIES.join(' / ')})`);

  // Test 7: Ensure blood_type, height_cm, and raw_text are removed
  const rawMembersJson = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'members.json'), 'utf-8'));
  const hasRemovedFields = rawMembersJson.some((m: any) => 
    'blood_type' in m || 'height_cm' in m || (m.birthday && 'raw_text' in m.birthday)
  );
  assert(!hasRemovedFields, 'No members contain blood_type, height_cm, or birthday.raw_text');

  // Test 8: Avatar cache completeness
  const membersWithAvatar = members.filter(m => Boolean(m.avatar_cached_path));
  assert(membersWithAvatar.length > 0, `At least some members (${membersWithAvatar.length}) have cached avatars`);

  const allGroupsHaveAvatar = groups.every(g => Boolean(g.avatar_cached_path));
  assert(allGroupsHaveAvatar, `All ${groups.length} groups have avatar_cached_path populated`);

  const allMemberFilesExist = membersWithAvatar.every(m => m.avatar_cached_path && fs.existsSync(path.join(ROOT_DIR, m.avatar_cached_path)));
  assert(allMemberFilesExist, `All ${membersWithAvatar.length} cached member WebP avatar files physically exist on disk`);

  const allGroupFilesExist = groups.every(g => g.avatar_cached_path && fs.existsSync(path.join(ROOT_DIR, g.avatar_cached_path)));
  assert(allGroupFilesExist, 'All group WebP avatar files physically exist on disk');

  const historyEntries = members.flatMap(m => m.avatar_history ?? []);
  const allHistoryFilesExist = historyEntries.every(h => fs.existsSync(path.join(ROOT_DIR, h.path)));
  assert(allHistoryFilesExist, `All ${historyEntries.length} archived avatar history WebP files physically exist on disk`);

  // Test 9: Company avatar cache completeness
  const allCompaniesHaveAvatar = companies.every(c => Boolean(c.avatar_cached_path));
  assert(allCompaniesHaveAvatar, `All ${companies.length} companies have avatar_cached_path populated`);

  const allCompanyFilesExist = companies.every(c => c.avatar_cached_path && fs.existsSync(path.join(ROOT_DIR, c.avatar_cached_path)));
  assert(allCompanyFilesExist, 'All company WebP avatar files physically exist on disk');

  // Test 10: Member birthdays. A brand-new idol may not have a known birthday
  // yet, so a missing one is only a warning; a half-filled one is an error.
  const hasMonth = (m: any) => typeof m.birthday?.month === 'number';
  const hasDay = (m: any) => typeof m.birthday?.day === 'number';
  const halfBirthdays = members.filter(m => hasMonth(m) !== hasDay(m));
  assert(halfBirthdays.length === 0, `No member has only a birthday month or only a day${halfBirthdays.length ? ` (found: ${halfBirthdays.map(m => m.id).join(', ')})` : ''}`);
  const noBirthday = members.filter(m => !hasMonth(m) && !hasDay(m));
  if (noBirthday.length) console.warn(`  WARN: ${noBirthday.length} member(s) have no birthday yet: ${noBirthday.map(m => m.id).join(', ')}`);

  // Test 11: Group SNS coverage (X and Instagram for every Thai group).
  // Korean groups were added from cheki-tracker without group accounts, so
  // they only warn until someone fills them in.
  const missingGroupSns = groups.filter(g => {
    const platforms = g.sns.map(s => s.platform);
    return !(platforms.includes('x') && platforms.includes('instagram'));
  });
  const thaiGroups = groups.filter(g => g.country === 'Thailand');
  const thaiMissing = missingGroupSns.filter(g => g.country === 'Thailand');
  assert(thaiMissing.length === 0, `All ${thaiGroups.length} Thai groups have both X and Instagram SNS channels${thaiMissing.length ? ` (missing: ${thaiMissing.map(g => g.id).join(', ')})` : ''}`);
  const otherMissing = missingGroupSns.filter(g => g.country !== 'Thailand');
  if (otherMissing.length) console.warn(`  WARN: ${otherMissing.length} non-Thai group(s) have no X/Instagram yet: ${otherMissing.map(g => g.id).join(', ')}`);

  // Test 12: Face recognition data (Cheki Tracker "Identify from photo").
  // face-refs.json = extra photo URLs per member; face-index.json = embeddings
  // built from them by tools/face-index (Build Face Index workflow). Ids of
  // deleted members only warn: the next index build drops them.
  const faceRefsPath = path.join(DATA_DIR, 'face-refs.json');
  if (fs.existsSync(faceRefsPath)) {
    const faceRefs = JSON.parse(fs.readFileSync(faceRefsPath, 'utf-8'));
    const badRefs = Object.entries(faceRefs).filter(([, urls]) =>
      !Array.isArray(urls) || urls.some(u => typeof u !== 'string' || !u.startsWith('https://')));
    assert(badRefs.length === 0, `face-refs.json lists only https URLs per member${badRefs.length ? ` (bad: ${badRefs.map(([id]) => id).join(', ')})` : ''}`);
    const unknownRefIds = Object.keys(faceRefs).filter(id => !memberIds.has(id));
    if (unknownRefIds.length) console.warn(`  WARN: face-refs.json has unknown member ids: ${unknownRefIds.join(', ')}`);
  }
  const faceIndexPath = path.join(DATA_DIR, 'face-index.json');
  if (fs.existsSync(faceIndexPath)) {
    const fi = JSON.parse(fs.readFileSync(faceIndexPath, 'utf-8'));
    const entries = Object.values(fi.members ?? {}) as { keys: string[]; refs: string[] }[];
    const shapeOk = fi.version === 1 && fi.dim === 128 && Array.isArray(fi.mean) && fi.mean.length === 128 && fi.scale > 0 &&
      entries.every(m => Array.isArray(m.refs) && Array.isArray(m.keys) && m.refs.length === m.keys.length &&
        m.refs.every(r => Buffer.from(r, 'base64').length === 128));
    assert(shapeOk, `face-index.json is well formed (${entries.length} members, ${entries.reduce((n, m) => n + m.refs.length, 0)} faces)`);
    const unknownIndexIds = Object.keys(fi.members ?? {}).filter(id => !memberIds.has(id));
    if (unknownIndexIds.length) console.warn(`  WARN: face-index.json has unknown member ids (dropped from the site build): ${unknownIndexIds.join(', ')}`);
  }
  // face-extra.json = faces learned from logged chekis (tools/face-index/learn.mjs).
  const faceExtraPath = path.join(DATA_DIR, 'face-extra.json');
  if (fs.existsSync(faceExtraPath)) {
    const fx = JSON.parse(fs.readFileSync(faceExtraPath, 'utf-8'));
    const entries = Object.values(fx.members ?? {}) as { keys: string[]; refs: string[] }[];
    const shapeOk = fx.version === 1 && fx.scale > 0 &&
      entries.every(m => Array.isArray(m.refs) && Array.isArray(m.keys) && m.refs.length === m.keys.length &&
        m.keys.every(k => /^c:[0-9a-f]{12}$/.test(k)) && m.refs.every(r => Buffer.from(r, 'base64').length === 128));
    assert(shapeOk, `face-extra.json is well formed (${entries.length} members, ${entries.reduce((n, m) => n + m.refs.length, 0)} faces)`);
  }

} catch (err) {
  console.error('Test Suite Threw Exception:', err);
  failed++;
}

console.log(`\nResults: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
