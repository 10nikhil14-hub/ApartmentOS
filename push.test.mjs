// Self-check for src/push.js: decrypt as a browser would (RFC 8291) and verify the VAPID signature.
// Run: node test/push.test.mjs
import assert from 'node:assert/strict';
import { encryptPayload, vapidAuth, b64url, fromB64url } from '../src/push.js';

const { subtle } = crypto;
const enc = new TextEncoder();
const hkdf = async (salt, ikm, info, n) => new Uint8Array(await subtle.deriveBits(
  { name: 'HKDF', hash: 'SHA-256', salt, info }, await subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']), n * 8));
const cat = (...a) => { const o = new Uint8Array(a.reduce((n, x) => n + x.length, 0)); let i = 0; for (const x of a) { o.set(x, i); i += x.length; } return o; };

// 1. A "browser" subscription: its own key pair plus an auth secret.
const ua = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
const uaPublic = new Uint8Array(await subtle.exportKey('raw', ua.publicKey));
const authSecret = crypto.getRandomValues(new Uint8Array(16));
const message = JSON.stringify({ title: '🍳 Kitchen duty', body: 'Today: Kai' });

const body = await encryptPayload(message, b64url(uaPublic), b64url(authSecret));

// 2. Decrypt the way the receiving browser does.
const salt = body.slice(0, 16);
const rs = new DataView(body.buffer, body.byteOffset).getUint32(16);
const idlen = body[20];
const asPublic = body.slice(21, 21 + idlen);
const cipher = body.slice(21 + idlen);
assert.equal(rs, 4096);
assert.equal(idlen, 65);
const asKey = await subtle.importKey('raw', asPublic, { name: 'ECDH', namedCurve: 'P-256' }, false, []);
const shared = new Uint8Array(await subtle.deriveBits({ name: 'ECDH', public: asKey }, ua.privateKey, 256));
const ikm = await hkdf(authSecret, shared, cat(enc.encode('WebPush: info\0'), uaPublic, asPublic), 32);
const cek = await hkdf(salt, ikm, enc.encode('Content-Encoding: aes128gcm\0'), 16);
const nonce = await hkdf(salt, ikm, enc.encode('Content-Encoding: nonce\0'), 12);
const plain = new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv: nonce },
  await subtle.importKey('raw', cek, 'AES-GCM', false, ['decrypt']), cipher));
assert.equal(plain.at(-1), 2, 'last-record delimiter');
assert.equal(new TextDecoder().decode(plain.slice(0, -1)), message);

// 3. VAPID: header format and a signature that verifies with the public key.
const vk = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const vPub = b64url(await subtle.exportKey('raw', vk.publicKey));
const auth = await vapidAuth('https://push.example.net/send/abc', JSON.stringify(await subtle.exportKey('jwk', vk.privateKey)), vPub, 'https://house.example');
const m = auth.match(/^vapid t=([\w-]+)\.([\w-]+)\.([\w-]+), k=([\w-]+)$/);
assert.ok(m, 'vapid header shape');
assert.equal(m[4], vPub);
const claims = JSON.parse(new TextDecoder().decode(fromB64url(m[2])));
assert.equal(claims.aud, 'https://push.example.net');
assert.ok(claims.exp > Date.now() / 1000);
assert.ok(await subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, vk.publicKey, fromB64url(m[3]), enc.encode(`${m[1]}.${m[2]}`)));

console.log('push.js self-check passed');

// 4. Reminders for the real schedule.
const { commonAssignee, bath1Assignee, remindersFor, romeToday } = await import('../src/reminders.js');
assert.equal(romeToday(new Date('2026-11-24T23:30:00Z')).iso, '2026-11-25', 'Italy is already on the next day');
// Common area: fixed days, plus picked days
assert.equal(commonAssignee('2026-11-29'), 'Kai');            // Sunday
assert.equal(commonAssignee('2026-11-30'), 'Mia');              // Monday
assert.equal(commonAssignee('2026-12-04'), 'Ava');               // Friday
assert.equal(commonAssignee('2026-12-05'), 'Leo');              // Saturday
assert.equal(commonAssignee('2026-12-01'), null);                  // Tuesday, nobody picked
assert.equal(commonAssignee('2026-12-01', { Sam: 2 }), 'Sam');
// Bathroom 1: Sundays from 29 Nov, Mia → Leo → Zoe, steady across the March clock change
assert.equal(bath1Assignee('2026-11-22'), null, 'before the start');
assert.equal(bath1Assignee('2026-11-30'), null, 'not a Sunday');
assert.deepEqual(['2026-11-29', '2026-12-06', '2026-12-13', '2026-12-20'].map(bath1Assignee), ['Mia', 'Leo', 'Zoe', 'Mia']);
assert.equal(bath1Assignee('2027-04-04'), 'Mia', '18 weeks later, after the clock change, back to Mia');
// Sunday 29 Nov: morning = common area (Kai) + Bathroom 1 (Mia) + a booked Bathroom 2 day
const sun = remindersFor('morning', '2026-11-29', { bath2Schedule: [{ date: '2026-11-29', resident: 'Ava', done: false }] });
assert.deepEqual(sun.map(r => r.names[0] + ':' + r.tag), ['Kai:common', 'Mia:bath1', 'Ava:bath2']);
// Old index-based Bathroom 1 ticks must not crash or count
assert.equal(remindersFor('morning', '2026-11-29', { bath1Done: [true] }).filter(r => r.tag === 'bath1').length, 1);
assert.equal(remindersFor('morning', '2026-11-29', { bath1Done: { '2026-11-29': true } }).filter(r => r.tag === 'bath1').length, 0);
// Friday evening: two garbage people + Ava's common-area nudge (not done)
const fri = remindersFor('evening', '2026-12-04', {});
assert.deepEqual(fri.map(r => r.names[0] + ':' + r.title), ['Kai:🗑️ Garbage tonight: organic', 'Omar:🗑️ Garbage tonight: vetro', 'Ava:🧹 Common area still to do']);
// Tuesday evening once Sam picked Tuesday and marked it done: just the garbage (Sam, carta)
assert.deepEqual(remindersFor('evening', '2026-12-01', { commonPicks: { Sam: 2 }, kitchenDone: { '2026-12-01': true } }).map(r => r.names[0] + ':' + r.tag), ['Sam:garbage']);
// Saturday evening: no garbage
assert.equal(remindersFor('evening', '2026-12-05', { kitchenDone: { '2026-12-05': true } }).length, 0);
console.log('reminders self-check passed');
