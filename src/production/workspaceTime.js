// Date-and-time fields are typed and shown in the workspace time zone; the server still gets UTC instants.
import React from 'react';

const formats = new Map();
function partsFormat(zone) {
  let format = formats.get(zone);
  if (!format) {
    format = new Intl.DateTimeFormat('en-US', {timeZone: zone, hourCycle: 'h23', era: 'short',
      year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric'});
    formats.set(zone, format);
  }
  return format;
}

// The configured zone when Intl knows it by name, otherwise UTC, which every label then says.
export function zoneOf(value) {
  if (typeof value !== 'string' || !/^[A-Za-z]/.test(value)) return 'UTC';
  try {partsFormat(value); return value;} catch {return 'UTC';}
}

// A wall clock is held as the milliseconds it would be if it were UTC. Date.UTC misreads years below 100.
function wallClock(year, month, day, hour, minute, second, millisecond) {
  const date = new Date(Date.UTC(2000, month - 1, day, hour, minute, second, millisecond));
  date.setUTCFullYear(year, month - 1, day);
  return date.getTime();
}
function wallAt(time, zone) {
  const part = {};
  for (const {type, value} of partsFormat(zone).formatToParts(time)) part[type] = value;
  const year = part.era.startsWith('B') ? 1 - Number(part.year) : Number(part.year);
  return wallClock(year, Number(part.month), Number(part.day), Number(part.hour) % 24, Number(part.minute), Number(part.second),
    new Date(time).getUTCMilliseconds());
}
const pad = (number, size = 2) => String(number).padStart(size, '0');
function wallText(wall) {
  const date = new Date(wall), seconds = date.getUTCSeconds(), fraction = date.getUTCMilliseconds();
  return `${pad(date.getUTCFullYear(), 4)}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}T${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}`
    + (seconds || fraction ? `:${pad(seconds)}${fraction ? `.${pad(fraction, 3)}` : ''}` : '');
}
function parseWall(value) {
  const found = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/.exec(value || '');
  if (!found) return null;
  const [, year, month, day, hour, minute, second = '00', fraction = ''] = found;
  const wall = wallClock(Number(year), Number(month), Number(day), Number(hour), Number(minute), Number(second), Number(fraction.padEnd(3, '0')));
  return wallText(wall).slice(0, 16) === `${year}-${month}-${day}T${hour}:${minute}` && Number(second) < 60 ? wall : null;
}
// Every instant whose clock in the zone reads this wall time, earliest first: none, one or two.
function instants(wall, zone) {
  const offsets = [-36, 0, 36].map(hours => {const time = wall + hours * 3600000; return wallAt(time, zone) - time;});
  return [...new Set(offsets.map(offset => wall - offset))].filter(time => wallAt(time, zone) === wall).sort((a, b) => a - b);
}
const readable = value => value.replace('T', ' ');
const skipped = (value, zone) => `${readable(value)} does not exist in ${zone} because the clocks go forward. Choose another time.`;

export function toLocal(instant, timeZone) {
  const time = Date.parse(instant || '');
  return Number.isFinite(time) ? wallText(wallAt(time, zoneOf(timeZone))) : '';
}

// `original` is the saved instant of an existing record: an untouched field gives it back exactly.
// Limit: the second pass of a repeated hour cannot be typed; only an untouched saved value keeps it.
export function fromLocal(value, timeZone, original) {
  const zone = zoneOf(timeZone);
  if (original && value === toLocal(original, zone)) return new Date(original).toISOString();
  const wall = parseWall(value);
  if (wall === null) throw new Error('Enter a valid date and time.');
  const [first] = instants(wall, zone);
  if (first === undefined) throw new Error(skipped(value, zone));
  const year = new Date(first).getUTCFullYear();
  if (year < 1 || year > 9999) throw new Error('Choose a time between the years 0001 and 9999.');
  return new Date(first).toISOString();
}

// The same field value as a UTC wall time, which the command builders already read.
// An incomplete or impossible value is returned as typed, so they refuse it in their own words.
export function utcWall(value, timeZone, original) {
  const kept = original && value === toLocal(original, timeZone);
  if (!kept && parseWall(value) === null) return value;
  const instant = fromLocal(value, timeZone, original);
  return instant.slice(0, instant.endsWith(':00.000Z') ? 16 : -1);
}

// What a clock change means for a field's time. `original` is the saved instant behind an untouched field.
function clockState(value, timeZone, original) {
  const zone = zoneOf(timeZone), wall = parseWall(value);
  if (wall === null) return {message: '', refused: false};
  const kept = original && value === toLocal(original, zone);
  const found = instants(wall, zone);
  if (!found.length) return {message: skipped(value, zone), refused: true};
  if (found.length < 2) return {message: '', refused: false};
  const use = kept && Date.parse(original) === found[1] ? 'The saved time, the second one, is kept.' : 'The first one is used.';
  return {message: `${readable(value)} happens twice in ${zone} because the clocks go back. ${use}`, refused: false};
}
export const timeCheck = (value, timeZone, original) => clockState(value, timeZone, original).message;

// The note under a date-and-time field, and the attributes that tie the field to it.
export function timeField(id, value, timeZone, {original, describedBy, invalid} = {}) {
  const {message, refused} = clockState(value, timeZone, original);
  return {
    input: {'aria-describedby': [describedBy, message && id].filter(Boolean).join(' ') || undefined, 'aria-invalid': invalid || refused || undefined},
    note: message ? React.createElement('p', {id, role: 'status', className: refused ? 'prod-time-note prod-inline-error' : 'prod-time-note'}, message) : null,
  };
}

// Both passes of a repeated hour read the same, so only there the offset is added.
export function repeatOffset(instant, timeZone) {
  const zone = zoneOf(timeZone), time = Date.parse(instant), wall = wallAt(time, zone);
  if (instants(wall, zone).length < 2) return '';
  const minutes = Math.round((wall - time) / 60000), size = Math.abs(minutes);
  return ` (UTC${minutes < 0 ? '-' : '+'}${pad(Math.floor(size / 60))}:${pad(size % 60)})`;
}

// A saved instant as the field would read it, labelled with its zone. UTC keeps every saved digit.
export function zonedStamp(instant, timeZone) {
  const zone = zoneOf(timeZone);
  return `${(zone === 'UTC' ? new Date(instant).toISOString().slice(0, -1) : toLocal(instant, zone)).replace('T', ' ')} ${zone}${repeatOffset(instant, zone)}`;
}

// A saved moment as people read it. Audit-style records ask for 'medium', which keeps the seconds.
export function zonedTime(instant, timeZone, locale, timeStyle = 'short') {
  const zone = zoneOf(timeZone);
  return `${new Intl.DateTimeFormat(locale, {timeZone: zone, dateStyle: 'medium', timeStyle}).format(new Date(instant))} ${zone}${repeatOffset(instant, zone)}`;
}

// The calendar day a saved moment falls on in the zone. Calendar dates are never passed through this.
export const dayOf = (instant, timeZone) => toLocal(instant, timeZone).slice(0, 10);
