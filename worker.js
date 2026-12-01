import { DurableObject } from 'cloudflare:workers';
import { sendPush } from './push.js';
import { RESIDENTS, romeToday, remindersFor } from './reminders.js';

// Keys the app may store; anything else is rejected.
const KEYS = new Set(['kitchenDone', 'commonPicks', 'bath1Done', 'bath2Schedule', 'garbageIndex', 'garbageHistory',
  'reports', 'purchases', 'alerts', 'meeting']);
const MAX_BYTES = 1_500_000; // Durable Object SQLite values max out at 2 MB
// Files the phone fetches without the login cookie (install manifest, icons, service worker). They hold no house data.
const PUBLIC_PATHS = /^\/(manifest\.webmanifest|robots\.txt|sw\.js|icons\/[\w-]+\.png)$/;

// One instance holds the whole house: key -> JSON value + version (for "someone else saved first" checks),
// plus the phones signed up for notifications.
export class House extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL, ver INTEGER NOT NULL)');
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS subs (endpoint TEXT PRIMARY KEY, name TEXT NOT NULL,
      p256dh TEXT NOT NULL, auth TEXT NOT NULL, created INTEGER NOT NULL)`);
    // Who has opened the app at least once (for the Joined badge). Only the first time is kept.
    ctx.storage.sql.exec('CREATE TABLE IF NOT EXISTS joined (name TEXT PRIMARY KEY, first INTEGER NOT NULL)');
  }
  markJoined(name) {
    this.ctx.storage.sql.exec('INSERT OR IGNORE INTO joined (name, first) VALUES (?, ?)', name, Date.now());
  }
  // { name: { joined, notifications } } for everyone who can log in.
  crewStatus(names) {
    const joined = new Set(this.ctx.storage.sql.exec('SELECT name FROM joined').toArray().map(r => r.name));
    const subs = {};
    for (const r of this.ctx.storage.sql.exec('SELECT name, COUNT(*) AS n FROM subs GROUP BY name').toArray()) subs[r.name] = r.n;
    return Object.fromEntries(names.map(n => [n, { joined: joined.has(n) || !!subs[n], notifications: !!subs[n] }]));
  }
  versions() {
    return Object.fromEntries(this.ctx.storage.sql.exec('SELECT k, ver FROM kv').toArray().map(r => [r.k, r.ver]));
  }
  get(k) {
    const r = this.ctx.storage.sql.exec('SELECT v, ver FROM kv WHERE k = ?', k).toArray()[0];
    return r ? { value: JSON.parse(r.v), version: r.ver } : { value: null, version: 0 };
  }
  getMany(keys) { return Object.fromEntries(keys.map(k => [k, this.get(k).value])); }
  // Writes only if the caller saw the latest version; otherwise returns the current value.
  put(k, json, base) {
    const cur = this.get(k);
    if (cur.version !== base) return { ok: false, ...cur };
    const ver = cur.version + 1;
    this.ctx.storage.sql.exec(
      'INSERT INTO kv (k, v, ver) VALUES (?, ?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v, ver = excluded.ver',
      k, json, ver);
    return { ok: true, version: ver, previous: cur.value };
  }
  addSub(name, endpoint, p256dh, auth) {
    this.ctx.storage.sql.exec(`INSERT INTO subs (endpoint, name, p256dh, auth, created) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(endpoint) DO UPDATE SET name = excluded.name, p256dh = excluded.p256dh, auth = excluded.auth`,
      endpoint, name, p256dh, auth, Date.now());
  }
  removeSub(endpoint) { this.ctx.storage.sql.exec('DELETE FROM subs WHERE endpoint = ?', endpoint); }
  subs() { return this.ctx.storage.sql.exec('SELECT endpoint, name, p256dh, auth FROM subs').toArray(); }

  // Live walking: each open 3D view keeps a WebSocket here; a walker's position is passed on to everyone else.
  // Hibernation API, so idle sockets cost nothing. The worker has already checked the login and sets x-name.
  async fetch(request) {
    const name = request.headers.get('x-name');
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ name, last: null });
    for (const ws of this.ctx.getWebSockets()) {                 // show the newcomer who is already walking
      const last = ws.deserializeAttachment()?.last;
      if (ws !== server && last) server.send(last);
    }
    return new Response(null, { status: 101, webSocket: client });
  }
  webSocketMessage(ws, msg) {
    if (typeof msg !== 'string' || msg.length > 300) return;
    let d; try { d = JSON.parse(msg); } catch { return; }
    const { name, last } = ws.deserializeAttachment();
    if (typeof d.say === 'string') {                             // chat line: plain text, one line, 80 characters
      const say = d.say.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80);
      if (say && last) this.broadcast(ws, JSON.stringify({ name, say }));   // only people who are walking can talk
      return;
    }
    const num = v => Number.isFinite(+v) ? Math.round(+v * 100) / 100 : 0;   // only numbers go out, never the raw message
    const out = JSON.stringify(d.gone ? { name, gone: true }
      : { name, x: num(d.x), y: num(d.y), z: num(d.z), r: num(d.r), bag: LIVE_BAGS.has(d.bag) ? d.bag : null });
    ws.serializeAttachment({ name, last: d.gone ? null : out });
    this.broadcast(ws, out);
  }
  webSocketClose(ws) { this.leave(ws); }
  webSocketError(ws) { this.leave(ws); }
  leave(ws) {
    const a = ws.deserializeAttachment();
    if (a?.last) this.broadcast(ws, JSON.stringify({ name: a.name, gone: true }));
    try { ws.close(1000); } catch {}
  }
  broadcast(from, text) {
    for (const ws of this.ctx.getWebSockets()) if (ws !== from) try { ws.send(text); } catch {}
  }
}
const LIVE_BAGS = new Set(['organic', 'indifferenziato', 'carta', 'plastica', 'vetro']);

const houseOf = env => env.HOUSE.get(env.HOUSE.idFromName('house'));

// Sends to every signed-up phone matching `filter`, and forgets phones the push service says are gone.
async function notify(env, filter, message) {
  if (!env.VAPID_PRIVATE_JWK) return;
  const house = houseOf(env);
  const targets = (await house.subs()).filter(filter);
  await Promise.all(targets.map(async sub => {
    try {
      const status = await sendPush(sub, message, env);
      if (status === 404 || status === 410) await house.removeSub(sub.endpoint);
      else if (status >= 400) console.warn('push failed', status);
    } catch (e) { console.warn('push error', e.message); }
  }));
}

// Pushes for things other people need to know right away: new sabotage alarms and newly called meetings.
function notifyChanges(env, key, before, after) {
  if (key === 'alerts') {
    const seen = new Set((before || []).map(a => a.id));
    return Promise.all((after || []).filter(a => !seen.has(a.id)).map(a =>
      notify(env, s => s.name !== a.by, { title: `🚨 Sabotage: ${a.text}`.slice(0, 120),
        body: `Reported by ${a.by}. Needs 2 people to confirm the fix.`, tag: `alert-${a.id}`, urgent: true })));
  }
  if (key === 'meeting' && after && !after.revealed && (!before || before.question !== after.question)) {
    return notify(env, s => s.name !== after.caller, { title: '📢 House meeting',
      body: `${after.caller} asks: ${after.question}`.slice(0, 200) + ' Open the app to vote.', tag: 'meeting', urgent: true });
  }
}

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

async function sha256(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
}

function sameText(a, b) {
  const x = new TextEncoder().encode(a), y = new TextEncoder().encode(b);
  return x.length === y.length && crypto.subtle.timingSafeEqual(x, y);
}

// Guests can log in and get alarms/meetings but have no chores (Muskan sublet her room to Zoe).
const LOGIN_NAMES = [...RESIDENTS, 'Muskan'];

// Each housemate has a personal code: the HOUSE_CODES secret is {"Ava": "code", ...}.
// Changing one person's code logs out only that person.
function houseCodes(env) {
  try { return JSON.parse(env.HOUSE_CODES || '{}'); } catch { return {}; }
}

// The cookie is "<name>.<hash of name + that person's code>", never the code itself.
// shortcut: no login rate limit; relies on long random codes. Add one if codes get shorter.
const tokenFor = (name, code) => sha256(`apartment-os:${name}:${code}`);

// Returns the logged-in housemate's name, or null.
async function whoIsLoggedIn(request, env) {
  const m = (request.headers.get('cookie') || '').match(/(?:^|;\s*)house=([^;.\s]+)\.([0-9a-f]{64})/);
  if (!m) return null;
  let name;
  try { name = decodeURIComponent(m[1]); } catch { return null; }
  const code = houseCodes(env)[name];
  return code && sameText(m[2], await tokenFor(name, code)) ? name : null;
}

// Returns whose code this is, or null. Checks every entry so timing doesn't hint at a partial match.
async function nameForCode(input, env) {
  const given = await sha256(input);
  let found = null;
  for (const [name, code] of Object.entries(houseCodes(env))) {
    if (sameText(given, await sha256(code)) && LOGIN_NAMES.includes(name)) found = name;
  }
  return found;
}

const loginPage = (message, status) => new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>House login</title>
<link rel="manifest" href="/manifest.webmanifest"><link rel="apple-touch-icon" href="/icons/apple-touch-icon.png">
<link rel="icon" href="/icons/icon-192.png">
<meta name="theme-color" content="#16213e">
<style>
  body { margin:0; min-height:100vh; display:grid; place-items:center; background:radial-gradient(ellipse at 50% 40%, #1b2440, #000 75%);
         font-family: system-ui, sans-serif; color:#fff; }
  form { background:#16213e; border:3px solid #000; border-radius:18px; box-shadow:0 6px 0 #000; padding:24px; width:min(320px, calc(100vw - 32px)); box-sizing:border-box; }
  h1 { margin:0 0 6px; font-size:1.3rem; } p { margin:0 0 16px; color:#aaa; font-size:0.85rem; }
  input, button { width:100%; box-sizing:border-box; padding:10px 12px; border-radius:8px; font-size:1rem; }
  input { border:2px solid #000; background:#0d1530; color:#fff; margin-bottom:10px; }
  button { border:2px solid #000; background:#00b4d8; font-weight:700; box-shadow:0 4px 0 #000; cursor:pointer; }
  .err { color:#ff6b75; }
</style></head><body>
<form method="post" action="/login">
  <h1>🚀 House login</h1>
  <p class="${message ? 'err' : ''}">${message || 'Enter your personal code.'}</p>
  <label for="code" style="position:absolute; left:-9999px;">Your personal code</label>
  <input id="code" name="code" type="password" autocomplete="current-password" required autofocus>
  <button type="submit">Enter</button>
</form></body></html>`, { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });

async function handle(request, env, ctx) {
  if (!Object.keys(houseCodes(env)).length) return new Response('HOUSE_CODES secret is not set.', { status: 500 });
  const url = new URL(request.url);

  if (PUBLIC_PATHS.test(url.pathname) && request.method === 'GET') return env.ASSETS.fetch(request);

  if (url.pathname === '/login' && request.method === 'POST') {
    const code = String((await request.formData()).get('code') || '').trim().toLowerCase();
    const name = await nameForCode(code, env);
    if (!name) return loginPage('Wrong code, try again.', 401);
    return new Response(null, { status: 303, headers: {
      location: '/',
      'set-cookie': `house=${encodeURIComponent(name)}.${await tokenFor(name, houseCodes(env)[name])}; Path=/; Max-Age=31536000; HttpOnly; Secure; SameSite=Lax`,
    } });
  }

  const me = await whoIsLoggedIn(request, env);
  if (!me) return url.pathname.startsWith('/api/') ? json({ error: 'Login required' }, 401) : loginPage('', 401);

  if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request);

  const house = houseOf(env);
  if (url.pathname === '/api/live') {
    if (request.headers.get('upgrade') !== 'websocket') return json({ error: 'Expected a WebSocket' }, 426);
    const origin = request.headers.get('origin');
    if (origin && new URL(origin).host !== url.host) return json({ error: 'Wrong origin' }, 403);   // no cross-site sockets
    return house.fetch(new Request('https://house/live', { headers: { upgrade: 'websocket', 'x-name': me } }));
  }
  // The app asks "who am I" once each time it opens, so that's when someone counts as joined.
  if (url.pathname === '/api/me' && request.method === 'GET') { await house.markJoined(me); return json({ name: me }); }
  if (url.pathname === '/api/crew-status' && request.method === 'GET') return json(await house.crewStatus(LOGIN_NAMES));
  if (url.pathname === '/api/versions' && request.method === 'GET') return json(await house.versions());

  // ---- Notifications ----
  if (url.pathname === '/api/push/key' && request.method === 'GET') return json({ key: env.VAPID_PUBLIC_KEY || null });
  if (url.pathname.startsWith('/api/push/') && request.method === 'POST') {
    let body;
    try { body = await request.json(); } catch { return json({ error: 'Bad JSON' }, 400); }
    const endpoint = String(body?.subscription?.endpoint || body?.endpoint || '');
    if (!/^https:\/\/[^\s]{10,2000}$/.test(endpoint)) return json({ error: 'Bad endpoint' }, 400);

    if (url.pathname === '/api/push/subscribe') {
      const { p256dh, auth } = body.subscription?.keys || {};
      if (!/^[\w-]{80,100}$/.test(p256dh || '') || !/^[\w-]{16,32}$/.test(auth || '')) return json({ error: 'Bad keys' }, 400);
      await house.addSub(me, endpoint, p256dh, auth); // always the logged-in person, never a picked name
      return json({ ok: true, name: me });
    }
    if (url.pathname === '/api/push/unsubscribe') { await house.removeSub(endpoint); return json({ ok: true }); }
    if (url.pathname === '/api/push/test') {
      await notify(env, s => s.endpoint === endpoint, { title: '✅ Notifications work', body: "You'll get reminders and house alarms here.", tag: 'test' });
      return json({ ok: true });
    }
  }

  // ---- Shared app data ----
  const key = url.pathname.match(/^\/api\/state\/([A-Za-z0-9]+)$/)?.[1];
  if (!key || !KEYS.has(key)) return json({ error: 'Not found' }, 404);
  if (request.method === 'GET') return json(await house.get(key));

  if (request.method === 'PUT') {
    const body = await request.text();
    if (body.length > MAX_BYTES) return json({ error: 'Too much data (too many photos?). Delete some old reports.' }, 413);
    let parsed;
    try { parsed = JSON.parse(body); } catch { return json({ error: 'Bad JSON' }, 400); }
    if (!Number.isInteger(parsed?.base) || !('value' in parsed)) return json({ error: 'Need value and base' }, 400);
    const result = await house.put(key, JSON.stringify(parsed.value), parsed.base);
    if (!result.ok) return json({ value: result.value, version: result.version }, 409);
    // The very first upload seeds the server from one phone's data; don't treat that as news.
    if (parsed.base > 0) ctx.waitUntil(notifyChanges(env, key, result.previous, parsed.value) || Promise.resolve());
    return json({ version: result.version });
  }
  return json({ error: 'Method not allowed' }, 405);
}

export default {
  async fetch(request, env, ctx) {
    const res = await handle(request, env, ctx);
    if (res.webSocket) return res;                           // a WebSocket upgrade can't be copied
    const out = new Response(res.body, res); // copy so headers are editable
    out.headers.set('x-robots-tag', 'noindex, nofollow'); // keep the app out of search engines
    return out;
  },

  // Cron: morning reminders (common area, bathrooms); evening: garbage night + nudge if the common area isn't done.
  async scheduled(event, env, ctx) {
    const { iso } = romeToday(new Date(event.scheduledTime));
    const kind = event.cron === env.EVENING_CRON ? 'evening' : 'morning';
    const data = await houseOf(env).getMany(['kitchenDone', 'commonPicks', 'bath1Done', 'bath2Schedule']);
    const list = remindersFor(kind, iso, data);
    ctx.waitUntil(Promise.all(list.map(r => notify(env, s => r.names.includes(s.name), { title: r.title, body: r.body, tag: r.tag }))));
  },
};
