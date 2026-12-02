import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  CompaniesSchema,
  GroupsSchema,
  MembersSchema,
  GroupMembershipsSchema,
  Company,
  Group,
  Member,
  GroupMembership,
  SHADE_HEX
} from '../schemas/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '../..');
const DATA_DIR = path.join(ROOT_DIR, 'src/data');
const DIST_V1_DIR = path.join(ROOT_DIR, 'dist/v1');
const EXPORT_DIR = path.join(DIST_V1_DIR, 'export');

console.log('--- Starting ThaiDoru Core Build Pipeline ---');

// 1. Load Raw JSON Data
const rawCompanies = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'companies.json'), 'utf-8'));
const rawGroups = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'groups.json'), 'utf-8'));
const rawMembers = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'members.json'), 'utf-8'));
const rawMemberships = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'memberships.json'), 'utf-8'));

// 2. Validate with Zod
console.log(' Validating schemas with Zod...');
const companies: Company[] = CompaniesSchema.parse(rawCompanies);
const groups: Group[] = GroupsSchema.parse(rawGroups);
const members: Member[] = MembersSchema.parse(rawMembers);
const memberships: GroupMembership[] = GroupMembershipsSchema.parse(rawMemberships);

// 3. Check Referential Integrity
console.log(' Checking referential integrity...');
const companyMap = new Map<string, Company>(companies.map(c => [c.id, c]));
const groupMap = new Map<string, Group>(groups.map(g => [g.id, g]));
const memberMap = new Map<string, Member>(members.map(m => [m.id, m]));

for (const g of groups) {
  if (!companyMap.has(g.company_id)) {
    throw new Error(`Referential integrity error: Group "${g.id}" references non-existent company "${g.company_id}"`);
  }
}

for (const m of memberships) {
  if (!groupMap.has(m.group_id)) {
    throw new Error(`Referential integrity error: Membership "${m.id}" references non-existent group "${m.group_id}"`);
  }
  if (!memberMap.has(m.member_id)) {
    throw new Error(`Referential integrity error: Membership "${m.id}" references non-existent member "${m.member_id}"`);
  }
}

// 4. Create Output Directories and Copy Assets
const DIST_DIR = path.join(ROOT_DIR, 'dist');
fs.mkdirSync(EXPORT_DIR, { recursive: true });

const SRC_ASSETS_DIR = path.join(ROOT_DIR, 'assets/avatars');
const DIST_ASSETS_ROOT = path.join(DIST_DIR, 'assets/avatars');
const DIST_ASSETS_V1 = path.join(DIST_V1_DIR, 'assets/avatars');
if (fs.existsSync(SRC_ASSETS_DIR)) {
  console.log(' Copying cached avatar assets to dist/assets/avatars and dist/v1/assets/avatars...');
  fs.mkdirSync(DIST_ASSETS_ROOT, { recursive: true });
  fs.mkdirSync(DIST_ASSETS_V1, { recursive: true });
  fs.cpSync(SRC_ASSETS_DIR, DIST_ASSETS_ROOT, { recursive: true });
  fs.cpSync(SRC_ASSETS_DIR, DIST_ASSETS_V1, { recursive: true });
}

// 5. Write Normalized JSONs to dist/v1
console.log(' Generating normalized endpoints...');
fs.writeFileSync(path.join(DIST_V1_DIR, 'companies.json'), JSON.stringify(companies, null, 2));
fs.writeFileSync(path.join(DIST_V1_DIR, 'groups.json'), JSON.stringify(groups, null, 2));
fs.writeFileSync(path.join(DIST_V1_DIR, 'members.json'), JSON.stringify(members, null, 2));
fs.writeFileSync(path.join(DIST_V1_DIR, 'memberships.json'), JSON.stringify(memberships, null, 2));

// X link check result from the weekly bot (read by the site's admin panel).
const X_LINK_STATUS = path.join(DATA_DIR, 'x-link-status.json');
if (fs.existsSync(X_LINK_STATUS)) {
  fs.copyFileSync(X_LINK_STATUS, path.join(DIST_V1_DIR, 'x-link-status.json'));
}

// Face embeddings for Cheki Tracker's "Identify from photo" (built by the
// Build Face Index workflow), only for current members, with what the result
// card shows (the tracker may not have every member in its own lists).
const FACE_INDEX = path.join(DATA_DIR, 'face-index.json');
if (fs.existsSync(FACE_INDEX)) {
  const fi = JSON.parse(fs.readFileSync(FACE_INDEX, 'utf-8'));
  const cdn = process.env.CDN_BASE_URL || 'https://pavinss2.github.io/thaidoru-core';
  const faceMembers: Record<string, string[]> = {};
  const people: Record<string, { name: string; groups: string[]; avatar: string | null }> = {};
  for (const [id, m] of Object.entries(fi.members as Record<string, { refs: string[] }>)) {
    const mem = memberMap.get(id);
    if (!mem || m.refs.length === 0) continue;
    faceMembers[id] = m.refs;
    const tenures = memberships
      .filter(ms => ms.member_id === id)
      .sort((a, b) => Number(b.status === 'active') - Number(a.status === 'active') || String(b.joined_date ?? '').localeCompare(String(a.joined_date ?? '')));
    people[id] = {
      name: mem.stage_name,
      groups: tenures.map(ms => groupMap.get(ms.group_id)?.name).filter((g): g is string => Boolean(g)),
      avatar: mem.avatar_cached_path ? `${cdn}/${mem.avatar_cached_path}${mem.avatar_history?.length ? `?v=${mem.avatar_history.length}` : ''}` : null,
    };
  }
  const { members: _omit, ...meta } = fi;
  fs.writeFileSync(path.join(DIST_V1_DIR, 'face-index.json'), JSON.stringify({ ...meta, members: faceMembers, people }));
}

// 6. Build Denormalized "all.json" Bundle
console.log(' Generating combined "all.json" bundle...');
const cdnBase = process.env.CDN_BASE_URL || 'https://pavinss2.github.io/thaidoru-core';

const denormalizedGroups = groups.map(g => {
  const comp = companyMap.get(g.company_id);
  const grpMemberships = memberships.filter(ms => ms.group_id === g.id);
  const activeMembers = grpMemberships.map(ms => {
    const mem = memberMap.get(ms.member_id)!;
    // ?v= changes whenever the avatar changes (same file name), so caches refresh.
    const cachedUrl = mem.avatar_cached_path ? `${cdnBase}/${mem.avatar_cached_path}${mem.avatar_history?.length ? `?v=${mem.avatar_history.length}` : ''}` : null;
    const xSns = mem.sns.find(s => s.platform === 'x');
    const fallbackUrl = xSns?.avatar_url || mem.sns.find(s => s.avatar_url)?.avatar_url || null;

    return {
      membership_id: ms.id,
      member_id: mem.id,
      stage_name: mem.stage_name,
      status: ms.status,
      role: ms.role,
      color: ms.color,
      birthday: mem.birthday,
      avatar_url: cachedUrl || fallbackUrl,
      sns: mem.sns
    };
  });
  return {
    ...g,
    company: comp ? { id: comp.id, name: comp.name } : null,
    members: activeMembers
  };
});

const allBundle = {
  version: '1.0.0',
  generated_at: new Date().toISOString(),
  stats: {
    total_companies: companies.length,
    total_groups: groups.length,
    total_members: members.length,
    total_memberships: memberships.length
  },
  companies,
  groups: denormalizedGroups,
  members: members.map(m => ({
    ...m,
    memberships: memberships.filter(ms => ms.member_id === m.id)
  })),
  memberships
};
fs.writeFileSync(path.join(DIST_V1_DIR, 'all.json'), JSON.stringify(allBundle, null, 2));

// 7. Build Cheki-Tracker Adapter (/v1/export/cheki-tracker.json)
console.log(' Generating Cheki Tracker export adapter...');
const dimCompanies = companies.map(c => ({ company: c.name }));

const dimGroups = groups.map(g => {
  const comp = companyMap.get(g.company_id);
  return {
    group: g.name,
    company: comp ? comp.name : 'Individual',
    country: g.country,
    is_active: g.status === 'active',
    // Canonical id for clean relational linking / matching in Cheki Tracker
    thaidoru_group_id: g.id
  };
});

const inactiveWithoutEndDate = memberships.filter(ms => ms.status !== 'active' && !ms.end_date);
if (inactiveWithoutEndDate.length > 0) {
  console.warn(`⚠️  ${inactiveWithoutEndDate.length} inactive membership(s) have no end_date (exported as open-ended 9999-12-31):`);
  for (const ms of inactiveWithoutEndDate) console.warn(`   - ${ms.id}`);
}

const dimMembers = memberships.map(ms => {
  const grp = groupMap.get(ms.group_id)!;
  const comp = companyMap.get(grp.company_id);
  const mem = memberMap.get(ms.member_id)!;

  // Prefer permanently cached WebP avatar on CDN, fallback to scraped URL
  const cachedUrl = mem.avatar_cached_path ? `${cdnBase}/${mem.avatar_cached_path}${mem.avatar_history?.length ? `?v=${mem.avatar_history.length}` : ''}` : '';
  const xSns = mem.sns.find(s => s.platform === 'x');
  const fallbackUrl = xSns?.avatar_url || mem.sns.find(s => s.avatar_url)?.avatar_url || '';
  const avatarUrl = cachedUrl || fallbackUrl;
  const xProfileUrl = xSns?.url || '';

  return {
    member_name: mem.stage_name,
    member_image: avatarUrl,
    // Standard main shade (e.g. "Cream" -> "Yellow") so Cheki Tracker can
    // group by color; the original name is kept in color_name.
    color: ms.color.shade ?? 'N/A',
    color_name: ms.color.name,
    group: grp.name,
    country: grp.country,
    company: comp ? comp.name : 'Individual',
    start_date: ms.joined_date || '1001-01-01',
    end_date: ms.end_date || '9999-12-31',
    is_active: ms.status === 'active',
    x_profile: xProfileUrl,
    // Canonical ids for clean relational linking / matching in Cheki Tracker
    thaidoru_member_id: mem.id,
    thaidoru_group_id: grp.id,
    // Foreign keys for clean relational linking in Cheki Tracker
    _metadata: {
      canonical_member_id: mem.id,
      canonical_group_id: grp.id,
      canonical_membership_id: ms.id,
      color_hex: ms.color.hex,
      color_shade_hex: ms.color.shade ? SHADE_HEX[ms.color.shade] : null,
      role: ms.role,
      status: ms.status,
      cached_avatar_url: cachedUrl || null,
      original_avatar_url: fallbackUrl || null
    }
  };
});

const chekiTrackerExport = {
  version: '1.0.0',
  updated_at: new Date().toISOString(),
  dim_company: dimCompanies,
  dim_group: dimGroups,
  dim_member: dimMembers
};
fs.writeFileSync(path.join(EXPORT_DIR, 'cheki-tracker.json'), JSON.stringify(chekiTrackerExport, null, 2));

// 8. Compile Web Directory (dist/index.html)
const SITE_SRC = path.join(ROOT_DIR, 'src/site/index.html');
const SITE_DIST = path.join(DIST_DIR, 'index.html');
if (fs.existsSync(SITE_SRC)) {
  console.log(' Compiling Web Directory to dist/index.html...');
  let html = fs.readFileSync(SITE_SRC, 'utf-8');
  const bundleJson = JSON.stringify(allBundle);
  html = html.replace('/* __INJECT_DATA__ */', `window.__THAIDORU_DATA__ = ${bundleJson};`);
  fs.writeFileSync(SITE_DIST, html, 'utf-8');
}

console.log(' Build completed successfully!');
console.log(` Output artifacts in: ${DIST_DIR}`);
console.log(`   - index.html (Interactive Connected Directory)`);
console.log(`   - v1/companies.json (${companies.length} records)`);
console.log(`   - v1/groups.json (${groups.length} records)`);
console.log(`   - v1/members.json (${members.length} records)`);
console.log(`   - v1/memberships.json (${memberships.length} records)`);
console.log(`   - v1/all.json (Consolidated bundle)`);
console.log(`   - v1/export/cheki-tracker.json (${dimMembers.length} Cheki Tracker records)`);

