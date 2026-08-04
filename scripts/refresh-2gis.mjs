#!/usr/bin/env node
// Refresh public/leads.json from the 2GIS Places API.
//   DGIS_KEY=... node scripts/refresh-2gis.mjs [--dry]
// Key: platform.2gis.ru → demo key (free) or subscription.
// Contacts (phones/WhatsApp/Instagram) need the paid contact_groups permission;
// without it the script keeps the contacts already in leads.json (matched by firm id).

import { readFileSync, writeFileSync } from 'node:fs';

const KEY = process.env.DGIS_KEY;
if (!KEY) { console.error('DGIS_KEY is not set'); process.exit(1); }
const DRY = process.argv.includes('--dry');

const BISHKEK = { lon: 74.5698, lat: 42.8746, radius: 20000 };
const PER_CAT = 200;               // ponytail: 4 pages/category is plenty for door-to-door
const PAGE_SIZE = 50;

const OUT = new URL('../public/leads.json', import.meta.url);
const prev = JSON.parse(readFileSync(OUT, 'utf8'));
const CATEGORIES = [...new Set(prev.map((d) => d.cat))].sort();
const TIER_BY_CAT = Object.fromEntries(CATEGORIES.map((c) => {
  const counts = {};
  for (const d of prev) if (d.cat === c) counts[d.tier] = (counts[d.tier] || 0) + 1;
  return [c, Object.entries(counts).sort((a, b) => b[1] - a[1])[0]?.[0] || 'B'];
}));

let contactsAllowed = true;

async function search(q, page) {
  const fields = ['items.point', 'items.address', 'items.rubrics', 'items.external_content']
    .concat(contactsAllowed ? ['items.contact_groups'] : []);
  const url = new URL('https://catalog.api.2gis.com/3.0/items');
  url.search = new URLSearchParams({
    q, page: String(page), page_size: String(PAGE_SIZE),
    point: `${BISHKEK.lon},${BISHKEK.lat}`, radius: String(BISHKEK.radius),
    fields: fields.join(','), key: KEY,
  });
  const res = await fetch(url);
  const body = await res.json();
  const code = body.meta?.code;
  const msg = body.meta?.error?.message || '';
  if (code === 403 && /key/i.test(msg) && !/field/i.test(msg)) {
    throw new Error(`2GIS rejected the key: ${msg}`);       // bad key, not a field permission
  }
  if (code === 403 && contactsAllowed) {
    console.warn('! key has no contact_groups permission — keeping contacts from the old snapshot');
    contactsAllowed = false;
    return search(q, page);
  }
  if (code === 404) return { items: [], total: 0 };            // 2GIS returns 404 for "nothing found"
  if (code !== 200) throw new Error(`2GIS ${code}: ${body.meta?.error?.message || ''}`);
  return { items: body.result?.items || [], total: body.result?.total || 0 };
}

const pickContact = (item, type) =>
  item.contact_groups?.flatMap((g) => g.contacts || []).find((c) => c.type === type)?.value || '';

function toLead(item, cat) {
  const ig = item.contact_groups?.flatMap((g) => g.contacts || [])
    .find((c) => c.type === 'instagram' || /instagram/i.test(c.url || ''));
  return {
    id: item.id?.split('_')[0] || item.id,
    lat: item.point?.lat, lon: item.point?.lon,
    tier: TIER_BY_CAT[cat] || 'B',
    cat,
    name: item.name,
    org: item.full_name || item.name,
    addr: item.address_name || item.address?.name || '',
    wa: pickContact(item, 'whatsapp'),
    phone: pickContact(item, 'phone'),
    ig: ig ? (ig.url || ig.value) : '',
    link: item.id ? `https://2gis.kg/bishkek/firm/${item.id.split('_')[0]}` : '',
    rubrics: (item.rubrics || []).map((r) => r.name).join(', '),
  };
}

const fresh = new Map();
for (const cat of CATEGORIES) {
  let got = 0;
  for (let page = 1; got < PER_CAT; page++) {
    const { items, total } = await search(cat, page);
    if (!items.length) break;
    for (const it of items) {
      if (!it.point) continue;
      const lead = toLead(it, cat);
      if (!fresh.has(lead.id)) fresh.set(lead.id, lead);   // first category wins
    }
    got += items.length;
    if (got >= total) break;
    await new Promise((r) => setTimeout(r, 120));          // stay under the demo-key rate limit
  }
  console.log(`${cat}: ${got}`);
}

// --- merge: fresh data wins, old contacts and manual rows survive ---
const prevById = new Map(prev.map((d) => [d.id, d]));
const merged = [];
for (const [id, lead] of fresh) {
  const old = prevById.get(id);
  if (old) {
    lead.wa = lead.wa || old.wa;
    lead.phone = lead.phone || old.phone;
    lead.ig = lead.ig || old.ig;
    lead.tier = old.tier;                                   // hand-tuned tiers stay
  }
  merged.push(lead);
}
const gone = prev.filter((d) => !fresh.has(d.id));
const added = merged.filter((d) => !prevById.has(d.id));

console.log(`\nwas ${prev.length} → now ${merged.length} (new ${added.length}, gone ${gone.length})`);
console.log('gone sample:', gone.slice(0, 5).map((d) => d.name).join(' | '));
console.log('new sample:', added.slice(0, 5).map((d) => d.name).join(' | '));

if (DRY) { console.log('\n--dry: leads.json not written'); process.exit(0); }
writeFileSync(OUT, JSON.stringify(merged));
writeFileSync(new URL('../gone-leads.json', import.meta.url), JSON.stringify(gone, null, 2));
console.log('written: public/leads.json, gone-leads.json');
