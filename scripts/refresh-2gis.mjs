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

// A demo key returns at most 50 results per query (page_size ≤ 10, page ≤ 5), so a category
// with more objects than that is swept district by district and the results deduped by firm id.
const CITY = { lon: 74.5698, lat: 42.8746, radius: 20000 };
const GRID = [];
for (const lat of [42.835, 42.875, 42.915])
  for (const lon of [74.50, 74.56, 74.62, 74.68]) GRID.push({ lat, lon, radius: 5000 });

const PER_CAT = 250;
const PAGE_SIZE = 10;
const MAX_PAGE = 5;

// A demo key gets blocked outright — not throttled — if you lean on it, so the run stays
// slow and bounded. Progress is remembered, so a few short runs beat one greedy one.
const BUDGET = Number(process.env.DGIS_BUDGET || 350);
const DELAY_MS = 400;
let spent = 0;

const OUT = new URL('../public/leads.json', import.meta.url);
const PROGRESS = new URL('../.refresh-progress.json', import.meta.url);
const prev = JSON.parse(readFileSync(OUT, 'utf8'));

// Demo-key quota rarely covers every category in one go, so finished categories are
// remembered and skipped next run. `--all` starts over.
let done = [];
if (!process.argv.includes('--all')) {
  try { done = JSON.parse(readFileSync(PROGRESS, 'utf8')).done || []; } catch (e) {}
}
const CATEGORIES = [...new Set(prev.map((d) => d.cat))].sort().filter((c) => !done.includes(c));
if (done.length) console.log(`пропускаю ${done.length} уже обновлённых категорий (--all чтобы заново)`);
const TIER_BY_CAT = Object.fromEntries([...new Set(prev.map((d) => d.cat))].map((c) => {
  const counts = {};
  for (const d of prev) if (d.cat === c) counts[d.tier] = (counts[d.tier] || 0) + 1;
  return [c, Object.entries(counts).sort((a, b) => b[1] - a[1])[0]?.[0] || 'B'];
}));

let contactsAllowed = true;

async function search(q, page, area) {
  if (spent >= BUDGET) {
    console.warn(`\n! бюджет ${BUDGET} запросов исчерпан — остальное на следующий запуск (DGIS_BUDGET чтобы поднять)`);
    return { items: [], total: 0, exhausted: true };
  }
  spent++;
  const fields = ['items.point', 'items.address', 'items.rubrics', 'items.external_content']
    .concat(contactsAllowed ? ['items.contact_groups'] : []);
  const url = new URL('https://catalog.api.2gis.com/3.0/items');
  url.search = new URLSearchParams({
    q, page: String(page), page_size: String(PAGE_SIZE),
    point: `${area.lon},${area.lat}`, radius: String(area.radius),
    fields: fields.join(','), key: KEY,
  });
  const res = await fetch(url);
  const body = await res.json();
  const code = body.meta?.code;
  const msg = body.meta?.error?.message || '';
  // A demo key that runs out of quota comes back "blocked", not 429 — that is exhaustion, not a bad key.
  if (/blocked|limit|quota/i.test(msg) || code === 429) {
    console.warn(`\n! квота ключа исчерпана (${msg}) — сохраняю собранное, остальное на следующий запуск`);
    return { items: [], total: 0, exhausted: true };
  }
  if (code === 403 && /key/i.test(msg) && !/field/i.test(msg)) {
    throw new Error(`2GIS rejected the key: ${msg}`);       // bad key, not a field permission
  }
  if (code === 403 && contactsAllowed) {
    console.warn('! ключ без разрешения на contact_groups — контакты берутся из текущего снепшота');
    contactsAllowed = false;
    spent--;                                                   // the retry pays for this request
    return search(q, page, area);
  }
  if (code === 404) return { items: [], total: 0 };            // 2GIS returns 404 for "nothing found"
  if (code !== 200) throw new Error(`2GIS ${code}: ${msg}`);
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
const complete = new Set();          // categories swept to the end — only these may report closures
let exhausted = false;

// Returns how many of `area`'s results were reachable; `hitCap` means the area held more
// than the key can page through, so the sweep there is incomplete.
async function sweep(cat, area) {
  let seen = 0, total = 0;
  for (let page = 1; page <= MAX_PAGE; page++) {
    const res = await search(cat, page, area);
    if (res.exhausted) { exhausted = true; break; }
    if (!res.items.length) break;
    total = res.total;
    for (const it of res.items) {
      if (!it.point) continue;
      const lead = toLead(it, cat);
      if (!fresh.has(lead.id)) fresh.set(lead.id, lead);   // first category wins
    }
    seen += res.items.length;
    if (seen >= total) break;
    await new Promise((r) => setTimeout(r, DELAY_MS));          // stay under the demo-key rate limit
  }
  return { seen, hitCap: seen < total };
}

// Whatever was collected is written even if the run dies mid-way — a blocked key or a
// network drop must not throw away an hour of quota.
export function mergeLeads(prev, fresh, complete) {
  const prevById = new Map(prev.map((d) => [d.id, d]));
  const merged = [];
  for (const [, lead] of fresh) {
    const old = prevById.get(lead.id);
    if (old) {
      lead.wa = lead.wa || old.wa;
      lead.phone = lead.phone || old.phone;
      lead.ig = lead.ig || old.ig;
      lead.tier = old.tier;                                 // hand-tuned tiers stay
    }
    merged.push(lead);
  }
  // A lead counts as closed only when its whole category was swept; otherwise it survives
  // untouched, so a truncated or rate-limited run can never silently wipe the map.
  const gone = prev.filter((d) => !fresh.has(d.id) && complete.has(d.cat));
  const kept = prev.filter((d) => !fresh.has(d.id) && !complete.has(d.cat));
  merged.push(...kept);
  return { merged, gone, kept, added: merged.filter((d) => !prevById.has(d.id)) };
}

function finalize() {
  const { merged, gone, kept, added } = mergeLeads(prev, fresh, complete);

  console.log(`\nбыло ${prev.length} → стало ${merged.length} (новых ${added.length}, закрылось ${gone.length}, не проверено ${kept.length})`);
  console.log(`категорий обновлено полностью: ${complete.size}/${CATEGORIES.length}`);
  if (gone.length) console.log('закрылись:', gone.slice(0, 5).map((d) => d.name).join(' | '));
  if (added.length) console.log('новые:', added.slice(0, 5).map((d) => d.name).join(' | '));

  if (DRY) { console.log('\n--dry: ничего не записано'); return; }
  if (merged.length < prev.length * 0.5) {
    console.error('\n! результат вдвое меньше текущей базы — не записываю, разбирайся руками');
    return;
  }
  writeFileSync(OUT, JSON.stringify(merged));
  writeFileSync(new URL('../gone-leads.json', import.meta.url), JSON.stringify(gone, null, 2));
  writeFileSync(PROGRESS, JSON.stringify({ done: [...done, ...complete] }, null, 2));
  console.log('записано: public/leads.json, gone-leads.json');
}

if (!process.argv.includes('--selftest')) {                  // the test imports mergeLeads only
  try {
    for (const cat of CATEGORIES) {
      if (exhausted) break;
      const before = fresh.size;
      const city = await sweep(cat, CITY);
      let full = !city.hitCap;
      if (city.hitCap) {                                   // too many for one query — go district by district
        full = true;
        for (const area of GRID) {
          if (exhausted || fresh.size - before >= PER_CAT) { full = false; break; }
          const r = await sweep(cat, area);
          if (r.hitCap) full = false;                      // even this district overflowed
        }
      }
      if (full && !exhausted) complete.add(cat);
      console.log(`${cat}: ${fresh.size - before}${complete.has(cat) ? '' : ' (неполно)'}`);
    }
  } finally {
    finalize();
  }
}
