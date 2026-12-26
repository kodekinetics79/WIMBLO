// Task date fields, in the workspace time zone. An untouched field keeps its saved instant.
import {fromLocal, toLocal} from './workspaceTime.js';
export {repeatOffset, timeField, zoneOf} from './workspaceTime.js';

export const validInstant = value => value === null || (typeof value === 'string' && /T.*(?:Z|[+-]\d{2}:\d{2})$/.test(value) && Number.isFinite(Date.parse(value)));
export const localValue = (value, timeZone) => value && validInstant(value) ? toLocal(value, timeZone) : '';
export function localToIso(value, original, label, timeZone) {
  if (!value) return null;
  try {return fromLocal(value, timeZone, original);}
  catch (error) {throw new Error(`${label}: ${error.message}`);}
}
