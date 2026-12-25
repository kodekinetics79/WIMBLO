// Shared task date conversion; preserve saved instants and reject new DST gaps/folds.
export const validInstant = value => value === null || (typeof value === 'string' && /T.*(?:Z|[+-]\d{2}:\d{2})$/.test(value) && Number.isFinite(Date.parse(value)));
export function localValue(value) {
  if (!value || !validInstant(value)) return '';
  const date = new Date(value), pad = (number, size = 2) => String(number).padStart(size, '0');
  const minute = `${pad(date.getFullYear(), 4)}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
  return minute + (date.getSeconds() || date.getMilliseconds() ? `:${pad(date.getSeconds())}${date.getMilliseconds() ? `.${pad(date.getMilliseconds(), 3)}` : ''}` : '');
}
export function localToIso(value, original, label) {
  if (!value) return null;
  // An unchanged wall time must retain its original offset/precision, including
  // the second occurrence of a repeated clock time during a DST transition.
  if (original && value === localValue(original)) return new Date(original).toISOString();
  const parts = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/.exec(value);
  if (!parts) throw new Error(`${label}: enter a valid local date and time.`);
  const [, year, month, day, hour, minute, second = '00', fraction = ''] = parts;
  const date = new Date(`${year}-${month}-${day}T${hour}:${minute}:${second}.${fraction.padEnd(3, '0')}`);
  if (!Number.isFinite(date.getTime()) || Number(year) < 1 || date.getFullYear() !== Number(year)
      || date.getMonth() + 1 !== Number(month) || date.getDate() !== Number(day)
      || date.getHours() !== Number(hour) || date.getMinutes() !== Number(minute) || date.getSeconds() !== Number(second)) {
    throw new Error(`${label}: this date or local time does not exist. Check the calendar and daylight saving change.`);
  }
  // Date chooses one offset for a repeated wall time. Refuse new ambiguous input
  // instead of silently choosing it. Nearby offsets also cover half-hour shifts.
  for (const hours of [-36, 36]) {
    const nearby = new Date(date.getTime() + hours * 3600000);
    const alternative = new Date(date.getTime() + (nearby.getTimezoneOffset() - date.getTimezoneOffset()) * 60000);
    if (alternative.getTime() !== date.getTime() && localValue(alternative.toISOString()) === localValue(date.toISOString())) {
      throw new Error(`${label}: this local time repeats during a clock change. Choose an unambiguous time.`);
    }
  }
  return date.toISOString();
}
