const STAGES = ['new', 'visited', 'contact', 'talks', 'client', 'lost'];

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);

    if (!authorized(request, url, env)) return json({ error: 'unauthorized' }, 401);

    try {
      return await route(request, url, env, ctx);
    } catch (e) {
      return json({ error: String(e.message || e) }, 500);
    }
  },
};

function authorized(request, url, env) {
  const header = request.headers.get('Authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : url.searchParams.get('t');
  return !!env.APP_TOKEN && token === env.APP_TOKEN;
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
  });
}

const now = () => new Date().toISOString();

async function route(request, url, env, ctx) {
  const { pathname } = url;
  const method = request.method;
  let m;

  if (pathname === '/api/state' && method === 'GET') {
    const [states, custom] = await Promise.all([
      env.DB.prepare('SELECT * FROM lead_state').all(),
      env.DB.prepare('SELECT * FROM custom_leads').all(),
    ]);
    const byId = {};
    for (const r of states.results) {
      byId[r.lead_id] = {
        stage: r.stage,
        contacts: JSON.parse(r.contacts),
        note: r.note,
        updated_at: r.updated_at,
      };
    }
    return json({ states: byId, custom: custom.results.map((r) => JSON.parse(r.data)) });
  }

  if (pathname === '/api/leads' && method === 'POST') {
    const body = await request.json();
    if (!body.name || typeof body.lat !== 'number' || typeof body.lon !== 'number') {
      return json({ error: 'name, lat, lon required' }, 400);
    }
    const id = 'm-' + Date.now().toString(36);
    const data = {
      id,
      name: body.name,
      cat: body.cat || 'другое',
      tier: body.tier || 'B',
      lat: body.lat,
      lon: body.lon,
      addr: body.addr || '',
      phone: body.phone || '',
      wa: body.wa || '',
      ig: body.ig || '',
      org: body.org || '',
      link: '',
      rubrics: '',
      manual: true,
    };
    await env.DB.prepare('INSERT INTO custom_leads (id, data, created_at) VALUES (?, ?, ?)')
      .bind(id, JSON.stringify(data), now())
      .run();
    await addEvent(env, id, 'created', { name: body.name });
    return json({ lead: data });
  }

  if ((m = pathname.match(/^\/api\/leads\/([^/]+)\/state$/)) && method === 'PUT') {
    const id = decodeURIComponent(m[1]);
    const body = await request.json();
    if (body.stage && !STAGES.includes(body.stage)) return json({ error: 'bad stage' }, 400);

    const prev = await env.DB.prepare('SELECT * FROM lead_state WHERE lead_id = ?').bind(id).first();
    const next = {
      stage: body.stage ?? prev?.stage ?? 'new',
      contacts: JSON.stringify(body.contacts ?? (prev ? JSON.parse(prev.contacts) : [])),
      note: body.note ?? prev?.note ?? '',
    };
    await env.DB.prepare(
      `INSERT INTO lead_state (lead_id, stage, contacts, note, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(lead_id) DO UPDATE SET stage=excluded.stage, contacts=excluded.contacts, note=excluded.note, updated_at=excluded.updated_at`
    )
      .bind(id, next.stage, next.contacts, next.note, now())
      .run();
    if (body.stage && body.stage !== (prev?.stage ?? 'new')) {
      await addEvent(env, id, 'stage', { from: prev?.stage ?? 'new', to: body.stage });
    }
    return json({ ok: true });
  }

  if ((m = pathname.match(/^\/api\/leads\/([^/]+)\/events$/))) {
    const id = decodeURIComponent(m[1]);
    if (method === 'GET') {
      const rows = await env.DB.prepare(
        'SELECT id, ts, type, payload FROM events WHERE lead_id = ? ORDER BY ts DESC, id DESC LIMIT 200'
      )
        .bind(id)
        .all();
      return json({
        events: rows.results.map((r) => ({ id: r.id, ts: r.ts, type: r.type, ...JSON.parse(r.payload) })),
      });
    }
    if (method === 'POST') {
      const body = await request.json();
      if (!body.type) return json({ error: 'type required' }, 400);
      const { type, ...payload } = body;
      const ev = await addEvent(env, id, type, payload);
      return json({ event: ev });
    }
  }

  if ((m = pathname.match(/^\/api\/leads\/([^/]+)\/recordings$/)) && method === 'POST') {
    return handleRecording(request, env, ctx, decodeURIComponent(m[1]));
  }

  if ((m = pathname.match(/^\/api\/recordings\/(.+)$/)) && method === 'GET') {
    const obj = env.RECORDINGS && (await env.RECORDINGS.get(decodeURIComponent(m[1])));
    if (!obj) return json({ error: 'not found' }, 404);
    return new Response(obj.body, {
      headers: { 'Content-Type': obj.httpMetadata?.contentType || 'audio/mp4' },
    });
  }

  if (pathname === '/api/import' && method === 'POST') {
    const body = await request.json();
    const states = body.states || {};
    let imported = 0;
    for (const [id, s] of Object.entries(states)) {
      const exists = await env.DB.prepare('SELECT 1 FROM lead_state WHERE lead_id = ?').bind(id).first();
      if (exists) continue;
      await env.DB.prepare(
        'INSERT INTO lead_state (lead_id, stage, contacts, note, updated_at) VALUES (?, ?, ?, ?, ?)'
      )
        .bind(id, s.stage || 'visited', '[]', s.note || '', s.updatedAt || now())
        .run();
      imported++;
    }
    return json({ imported });
  }

  return json({ error: 'not found' }, 404);
}

async function addEvent(env, leadId, type, payload) {
  const ts = now();
  const res = await env.DB.prepare('INSERT INTO events (lead_id, ts, type, payload) VALUES (?, ?, ?, ?)')
    .bind(leadId, ts, type, JSON.stringify(payload))
    .run();
  return { id: res.meta.last_row_id, ts, type, ...payload };
}

// --- recording: R2 + Gemini (Files API upload avoids base64 CPU cost on the free tier) ---

// The audio is banked in R2 and the event row written before transcription starts, so a
// 30-minute visit can't lose its recording to an edge timeout. Gemini runs in waitUntil
// and patches the same row; the client polls the timeline until `processing` clears.
async function handleRecording(request, env, ctx, leadId) {
  const mime = request.headers.get('Content-Type') || 'audio/mp4';
  const bytes = await request.arrayBuffer();
  if (bytes.byteLength < 1000) return json({ error: 'empty recording' }, 400);

  const key = `${leadId}/${Date.now().toString(36)}.${mime.includes('webm') ? 'webm' : 'm4a'}`;
  const base = { r2_key: env.RECORDINGS ? key : '', mime, size: bytes.byteLength };

  if (!env.RECORDINGS) {
    // ponytail: R2 not enabled on the account — no durable copy, so transcribe inline.
    // A failure then reaches the client, which still holds the blob and offers a retry.
    const analysis = await transcribe(env, bytes, mime);
    return json({ event: await addEvent(env, leadId, 'recording', { ...base, ...analysis }) });
  }

  await env.RECORDINGS.put(key, bytes, { httpMetadata: { contentType: mime } });
  const ev = await addEvent(env, leadId, 'recording', { ...base, processing: true });

  ctx.waitUntil(
    transcribe(env, bytes, mime)
      .catch((e) => ({
        transcript: '', summary: 'Ошибка транскрибации: ' + (e.message || e),
        key_points: [], contacts: [], next_step: '', suggested_stage: null,
      }))
      .then((analysis) =>
        env.DB.prepare('UPDATE events SET payload = ? WHERE id = ?')
          .bind(JSON.stringify({ ...base, ...analysis }), ev.id)
          .run()
      )
  );
  return json({ event: ev });
}

const GEMINI_BASE = 'https://generativelanguage.googleapis.com';
const GEMINI_MODEL = 'gemini-2.5-flash';

const ANALYSIS_PROMPT = `Это диктофонная запись переговоров с потенциальным клиентом GoPay (платёжный сервис в Кыргызстане: приём платежей, подписки/абонементы, биллинг для малого бизнеса — фитнес, образование, салоны и т.п.). Язык: русский и/или кыргызский.
Верни JSON:
{
 "transcript": "полная расшифровка (говорящих помечай П: продавец, К: клиент, если различимо)",
 "summary": "2-4 предложения: суть разговора и настрой клиента",
 "key_points": ["важные моменты: возражения, цифры, договорённости, боли клиента"],
 "contacts": [{"name": "", "role": "", "phone": ""}],
 "next_step": "конкретный следующий шаг",
 "suggested_stage": "visited|contact|talks|client|lost или null если непонятно"
}
Если запись пустая или не переговоры — transcript всё равно заполни, остальное по возможности.`;

async function transcribe(env, bytes, mime) {
  const fileUri = await geminiUpload(env, bytes, mime);

  const res = await fetch(`${GEMINI_BASE}/v1beta/models/${GEMINI_MODEL}:generateContent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY },
    body: JSON.stringify({
      contents: [
        {
          parts: [{ file_data: { file_uri: fileUri, mime_type: mime } }, { text: ANALYSIS_PROMPT }],
        },
      ],
      generationConfig: { response_mime_type: 'application/json' },
    }),
  });
  if (!res.ok) throw new Error(`Gemini ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const data = await res.json();
  const text = data.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '{}';
  const parsed = JSON.parse(text);
  return {
    transcript: parsed.transcript || '',
    summary: parsed.summary || '',
    key_points: parsed.key_points || [],
    contacts: parsed.contacts || [],
    next_step: parsed.next_step || '',
    suggested_stage: STAGES.includes(parsed.suggested_stage) ? parsed.suggested_stage : null,
  };
}

async function geminiUpload(env, bytes, mime) {
  const start = await fetch(`${GEMINI_BASE}/upload/v1beta/files`, {
    method: 'POST',
    headers: {
      'x-goog-api-key': env.GEMINI_API_KEY,
      'X-Goog-Upload-Protocol': 'resumable',
      'X-Goog-Upload-Command': 'start',
      'X-Goog-Upload-Header-Content-Length': String(bytes.byteLength),
      'X-Goog-Upload-Header-Content-Type': mime,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ file: { display_name: 'lead-recording' } }),
  });
  if (!start.ok) throw new Error(`Gemini upload start ${start.status}`);
  const uploadUrl = start.headers.get('X-Goog-Upload-URL');
  if (!uploadUrl) throw new Error('no upload url');

  const up = await fetch(uploadUrl, {
    method: 'POST',
    headers: {
      'X-Goog-Upload-Command': 'upload, finalize',
      'X-Goog-Upload-Offset': '0',
      'Content-Type': mime,
    },
    body: bytes,
  });
  if (!up.ok) throw new Error(`Gemini upload ${up.status}`);
  let file = (await up.json()).file;

  for (let i = 0; i < 15 && file.state === 'PROCESSING'; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    const check = await fetch(`${GEMINI_BASE}/v1beta/${file.name}`, {
      headers: { 'x-goog-api-key': env.GEMINI_API_KEY },
    });
    file = await check.json();
  }
  if (file.state !== 'ACTIVE') throw new Error(`Gemini file state ${file.state}`);
  return file.uri;
}
