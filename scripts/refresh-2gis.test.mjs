// node scripts/refresh-2gis.test.mjs
// Guards the one rule that can destroy data: a lead disappears only if its category was
// swept to the end. Everything else must survive a truncated or rate-limited run.
import assert from 'node:assert';

process.env.DGIS_KEY = 'test';
process.argv.push('--dry', '--selftest');
const { mergeLeads } = await import('./refresh-2gis.mjs');

const prev = [
  { id: '1', cat: 'оптика', name: 'Оптика 1', tier: 'A', phone: '+996700', wa: '+996700', ig: 'ig1' },
  { id: '2', cat: 'оптика', name: 'Оптика 2', tier: 'B', phone: '+996701', wa: '', ig: '' },
  { id: '3', cat: 'парковка', name: 'Парковка 1', tier: 'C', phone: '+996702', wa: '', ig: '' },
];
const freshLead = (id, cat, name) => [id, { id, cat, name, tier: 'B', phone: '', wa: '', ig: '' }];

// оптика swept fully: #2 is gone for real. парковка untouched: #3 must survive.
{
  const fresh = new Map([freshLead('1', 'оптика', 'Оптика 1 обн.'), freshLead('4', 'оптика', 'Новая оптика')]);
  const { merged, gone, kept, added } = mergeLeads(prev, fresh, new Set(['оптика']));
  assert.deepEqual(gone.map((d) => d.id), ['2'], 'закрытым считается только объект из полностью обойдённой категории');
  assert.deepEqual(kept.map((d) => d.id), ['3'], 'парковка не обходилась — её объект сохраняется');
  assert.deepEqual(added.map((d) => d.id), ['4']);
  assert.deepEqual(merged.map((d) => d.id).sort(), ['1', '3', '4']);

  const one = merged.find((d) => d.id === '1');
  assert.equal(one.name, 'Оптика 1 обн.', 'название берётся свежее');
  assert.equal(one.phone, '+996700', 'телефон сохраняется, когда ключ не отдаёт контакты');
  assert.equal(one.wa, '+996700');
  assert.equal(one.ig, 'ig1');
  assert.equal(one.tier, 'A', 'выставленный руками tier не затирается');
}

// Nothing swept (blocked key on the first request): the base must come out untouched.
{
  const { merged, gone } = mergeLeads(prev, new Map(), new Set());
  assert.equal(gone.length, 0);
  assert.deepEqual(merged.map((d) => d.id).sort(), ['1', '2', '3'], 'пустой прогон не удаляет ничего');
}

console.log('ok');
