// Classify a MARTA *rail* service alert as a single-departure cancellation and
// pull the rider-facing facts out of its prose. This is the MARTA analog of
// cta-insights src/metra/cancellationAlert.js — but where Metra resolves an
// annulled train against the GTFS timetable, MARTA gives us no per-train
// schedule: the cancellation lives only in editorial prose on the OTP alert
// ("...the 3:59 p.m. Blue line departure from Indian Creek is cancelled.").
// So we parse the prose instead of a schedule index.
//
// A "single-departure cancellation" is one that names a SPECIFIC cancelled
// departure — a clock time tied to cancellation language. That point-in-time
// fact is what lets the website model it as a terminal cancellation (upcoming →
// cancelled) instead of an open ongoing→resolved disruption. Vague notices
// ("Green line single-tracking", "reduced service due to police activity") name
// no specific departure and return null — the caller keeps the ordinary
// ongoing→resolved model for those, even though they may loosely imply missing
// trains.
//
// Pure: no feed, no DB. `anchorTs` (the alert's service-day anchor) is injected
// so the parsed wall-clock time resolves to an absolute epoch ms; `line` is
// injected for the title label. Mirrors the inject-everything style of the
// schedule/significance modules.

// Cancellation/annulment language — a sentence must match one of these (and
// carry a clock time) to count as a single-departure cancellation. Mirrors the
// CTA CANCELLATION_PATTERNS set.
const CANCEL_RE = /\b(?:cancell?ed|cancellations?|will\s+not\s+operate|annull?ed|not\s+running)\b/i;

// Collapse the dots in "a.m."/"p.m." so they don't masquerade as sentence
// terminators when we split on periods ("the 3:59 p.m. Blue line departure"
// must NOT break after "p."). TIME_RE matches the dotless form too.
function normalizeMeridiem(text) {
  return String(text || '').replace(/\b([ap])\.\s*m\.?/gi, '$1m');
}

// Split prose into sentence-ish clauses so a trailing aside ("Delays continuing
// on the Blue line.") can't pull a time into the cancellation sentence. Run on
// meridiem-normalized text so clock times stay intact.
//
// Don't break after a single-letter initial like "H." or "E.": MARTA names
// stations such as "H. E. Holmes", and splitting there would strand the clock
// time ("the 2:10 p.m. … departure from H.") in one fragment and the
// "cancelled" keyword ("Holmes is cancelled.") in another — so the sentence
// that needs BOTH never forms and the cancellation silently fails to classify.
function sentences(text) {
  return normalizeMeridiem(text)
    .split(/(?<=[.!?])(?<!\b[A-Z]\.)\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

// Canonicalize the origin station as MARTA's prose spells it, so the same stop
// doesn't show up as two rows in downstream per-station breakdowns. MARTA's
// editorial copy is inconsistent in exactly two ways we've observed:
//   - a leading article: "the Airport" vs "Airport"
//   - spacing inside initials: "H.E. Holmes" vs "H. E. Holmes"
// Collapse both to one form (no article; a space after each initial's period)
// while otherwise leaving the rider-facing short name untouched — we don't
// remap to the all-caps GTFS roster name, which would be uglier and can't even
// match abbreviations like "H. E. Holmes" → "Hamilton E Holmes".
function normalizeOrigin(raw) {
  if (!raw) return null;
  const s = String(raw)
    .trim()
    .replace(/^the\s+/i, '')
    .replace(/\b([A-Za-z])\.(?=[A-Za-z])/g, '$1. ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return s || null;
}

// Title-case a rail line key/name for display: "blue"/"BLUE" → "Blue".
function titleCaseLine(line) {
  const s = String(line || '').trim();
  if (!s) return s;
  return s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();
}

// "3:59 p.m." (h, m, meridiem) → { depLabel: "3:59 PM", secOfDay } in ET
// wall-clock seconds-since-midnight. Returns null on an impossible time.
function parseClock(h, m, mer) {
  let hour = Number(h);
  const min = Number(m);
  if (!Number.isFinite(hour) || !Number.isFinite(min) || min > 59) return null;
  const pm = String(mer).toLowerCase() === 'p';
  if (hour === 12) hour = pm ? 12 : 0;
  else if (pm) hour += 12;
  if (hour > 23) return null;
  const depLabel = `${((hour + 11) % 12) + 1}:${String(min).padStart(2, '0')} ${pm ? 'PM' : 'AM'}`;
  return { depLabel, secOfDay: hour * 3600 + min * 60 };
}

// Epoch ms of midnight on `ts`'s calendar day in America/New_York. Pure
// reimplementation of the startOfDayET pattern in src/marta/shared/incidents.js
// (kept inline so this module carries no storage/DB dependency).
function etMidnightMs(ts) {
  // Whole seconds: the formatter drops milliseconds, so keeping them would leak
  // the anchor's into the offset and make reposts of one departure differ.
  const d = new Date(ts - (ts % 1000));
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(d);
  const get = (t) => Number(parts.find((p) => p.type === t).value);
  const asUtc = Date.UTC(
    get('year'),
    get('month') - 1,
    get('day'),
    get('hour'),
    get('minute'),
    get('second'),
  );
  const offsetMs = d.getTime() - asUtc;
  return Date.UTC(get('year'), get('month') - 1, get('day')) + offsetMs;
}

const HALF_DAY_MS = 12 * 60 * 60 * 1000;

// Every departure time a cancellation sentence names, in order. A meridiem is
// optional only when the sentence plainly talks about a departure or trip.
function departureTimes(sentence, anchorTs) {
  const aboutTrips = /\b(departures?|trips?)\b/i.test(sentence);
  const midnight = etMidnightMs(anchorTs);
  const out = [];
  const re =
    /\b(\d{1,2}):\s?(\d{2})(?!\d)(?:\s*([ap])\.?\s*m\b\.?)?|\bthe\s+(\d{1,2})\s*([ap])m\b/gi;
  for (const m of sentence.matchAll(re)) {
    const hour = m[1] ?? m[4];
    const min = m[2] ?? '00';
    let mer = m[3] ?? m[5];
    let h24 = null;
    if (!mer) {
      if (!aboutTrips) continue;
      if (Number(hour) > 12) h24 = Number(hour);
      else {
        // No meridiem: whichever reading is nearer the alert.
        const am = parseClock(hour, min, 'a');
        const pm = parseClock(hour, min, 'p');
        if (!am || !pm) continue;
        const near = (c) => Math.abs(midnight + c.secOfDay * 1000 - anchorTs);
        mer = near(am) <= near(pm) ? 'a' : 'p';
      }
    }
    if (h24 != null) {
      if (h24 > 23) continue;
      mer = h24 >= 12 ? 'p' : 'a';
    }
    const clock = parseClock(h24 == null ? hour : ((h24 + 11) % 12) + 1, min, mer);
    if (!clock) continue;
    let scheduledDepMs = midnight + clock.secOfDay * 1000;
    // A just-after-midnight departure announced late the evening before.
    if (anchorTs - scheduledDepMs > HALF_DAY_MS) scheduledDepMs += 2 * HALF_DAY_MS;
    out.push({ index: m.index, depLabel: clock.depLabel, scheduledDepMs });
  }
  return out;
}

const FROM_RE = /\b[Ff]rom\s+(?:the\s+)?([A-Z][\w.'-]*(?:\s+[A-Z][\w.'-]*)*)/g;
const LINE_RE = /\b(red|gold|blue|green)\s+line\b/gi;

// Classify a rail alert's text as cancelling specific departures, or null.
// Returns the TIME-INDEPENDENT descriptor; the caller derives upcoming/cancelled
// state from `now` vs scheduledDepMs.
//   { line, scheduledDepMs, depLabel, origin, title, departures }
// The top-level fields describe the first departure; `departures` lists all.
//
// The caller is responsible for ensuring the alert is rail-scoped (the website
// only models rail cancellations this way); we focus on the prose.
function classifyRailCancellation({ headline, description, line, anchorTs = Date.now() } = {}) {
  const departures = [];
  // The headline repeats the description at most, so read them separately.
  for (const text of [description, headline]) {
    for (const sentence of sentences(text || '')) {
      if (!CANCEL_RE.test(sentence)) continue;
      const times = departureTimes(sentence, anchorTs);
      const origins = [...sentence.matchAll(FROM_RE)];
      const lines = [...sentence.matchAll(LINE_RE)];
      for (const t of times) {
        // "6:12 a.m. & 6:20 a.m. from Candler Park": the next "from" covers both.
        const from =
          origins.find((o) => o.index > t.index) ?? (times.length === 1 ? origins[0] : null);
        // The line named between this time and its origin is this train's.
        const named = lines.find(
          (l) =>
            l.index > t.index && l.index < (from && from.index > t.index ? from.index : Infinity),
        );
        const lineLabel = titleCaseLine(named?.[1] ?? line);
        const origin = from ? normalizeOrigin(from[1].replace(/\.$/, '')) : null;
        const dup = departures.some(
          (d) => d.scheduledDepMs === t.scheduledDepMs && d.origin === origin,
        );
        if (dup) continue;
        departures.push({
          line: lineLabel || null,
          scheduledDepMs: t.scheduledDepMs,
          depLabel: t.depLabel,
          origin,
        });
      }
    }
    if (departures.length > 0) break;
  }
  if (departures.length === 0) return null;

  const [first] = departures;
  const linePart = first.line ? `${first.line} Line ` : '';
  const fromPart = first.origin ? ` from ${first.origin}` : '';
  const title =
    departures.length === 1
      ? `${first.depLabel} ${linePart}departure${fromPart} cancelled`
      : `${departures.length} departures cancelled: ${departures.map((d) => d.depLabel).join(', ')}`;
  return { ...first, title, departures };
}

module.exports = { classifyRailCancellation };
