// Who gets which reminder on a given day. Server-side copy of the schedules in public/index.html:
// keep COMMON_FIXED, BATH1_* and GARBAGE_WEEK in sync with the app if you change them there.

export const RESIDENTS = ['Ava', 'Leo', 'Mia', 'Sam', 'Omar', 'Kai', 'Zoe'];
// Day numbers: 0 = Sunday … 6 = Saturday.
const COMMON_FIXED = { 0: 'Kai', 1: 'Mia', 5: 'Ava', 6: 'Leo' }; // others pick a day in the app (commonPicks)
const BATH1_ORDER = ['Mia', 'Leo', 'Zoe'];
const BATH1_START = '2026-11-29'; // a Sunday, Mia's first turn
const GARBAGE_WEEK = [
  [['Leo', 'organic']], [['Mia', 'indifferenziato']], [['Sam', 'carta']], [['Zoe', 'organic']],
  [['Ava', 'plastica']], [['Kai', 'organic'], ['Omar', 'vetro']], [],
];

// Date and weekday in Italy, whatever timezone the server runs in.
export function romeToday(now = new Date()) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Europe/Rome', year: 'numeric', month: '2-digit', day: '2-digit', weekday: 'short',
  }).formatToParts(now).map(p => [p.type, p.value]));
  return { iso: `${parts.year}-${parts.month}-${parts.day}`, weekday: parts.weekday };
}

const dayOf = iso => new Date(iso + 'T12:00:00Z').getUTCDay();

// Common area person for a date: fixed day, or whoever picked that weekday.
export function commonAssignee(iso, picks = {}) {
  const d = dayOf(iso);
  return COMMON_FIXED[d] || Object.keys(picks).find(n => picks[n] === d) || null;
}

export function bath1Assignee(iso) {
  if (dayOf(iso) !== 0 || iso < BATH1_START) return null;
  const weeks = Math.round((Date.parse(iso) - Date.parse(BATH1_START)) / (7 * 86400000));
  return BATH1_ORDER[weeks % BATH1_ORDER.length];
}

// Returns [{ names, title, body, tag }] for the morning or evening run.
// `data` holds the shared app keys: kitchenDone (common-area ticks), commonPicks, bath1Done, bath2Schedule.
export function remindersFor(kind, iso, data) {
  const out = [];
  const common = commonAssignee(iso, data.commonPicks || {});
  const commonDone = !!(data.kitchenDone || {})[iso];

  if (kind === 'evening') {
    GARBAGE_WEEK[dayOf(iso)].forEach(([name, type]) => out.push({ names: [name], title: `🗑️ Garbage tonight: ${type}`,
      body: `It's your night to put out the ${type}.`, tag: 'garbage' }));
    if (common && !commonDone) out.push({ names: [common], title: '🧹 Common area still to do',
      body: "Today's common area isn't marked done yet. Tap the circle in Tasks when you've finished.", tag: 'common' });
    return out;
  }

  if (common && !commonDone) out.push({ names: [common], title: '🧹 Common area today',
    body: "It's your day to clean the kitchen, living room and hallway.", tag: 'common' });

  const b1 = bath1Assignee(iso);
  const b1Done = data.bath1Done && !Array.isArray(data.bath1Done) && data.bath1Done[iso];
  if (b1 && !b1Done) out.push({ names: [b1], title: '🚿 Bathroom 1 today', body: "It's your turn to clean Bathroom 1 today.", tag: 'bath1' });

  (data.bath2Schedule || []).forEach(s => {
    if (s.date === iso && !s.done) out.push({ names: [s.resident], title: '🚿 Bathroom 2 today',
      body: "You booked today to clean Bathroom 2.", tag: 'bath2' });
  });
  return out;
}
