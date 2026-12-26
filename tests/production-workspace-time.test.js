import assert from 'node:assert/strict';
import test from 'node:test';
import {zoneOf, toLocal, fromLocal, utcWall, timeCheck, zonedTime} from '../src/production/workspaceTime.js';

test('a missing or invalid workspace zone is UTC', () => {
  for (const value of [undefined, null, '', 'Mars/Olympus', '+03:00', 5]) assert.equal(zoneOf(value), 'UTC');
  assert.equal(zoneOf('Asia/Riyadh'), 'Asia/Riyadh');
  assert.equal(toLocal('2027-01-02T09:00:00.000Z', 'Mars/Olympus'), '2027-01-02T09:00');
  assert.equal(fromLocal('2027-01-02T09:00', undefined), '2027-01-02T09:00:00.000Z');
});

test('wall times convert both ways, including half and quarter hour offsets', () => {
  for (const [zone, local, instant] of [
    ['Asia/Riyadh', '2027-01-02T09:00', '2027-01-02T06:00:00.000Z'],
    ['America/New_York', '2027-01-02T09:00', '2027-01-02T14:00:00.000Z'],
    ['America/New_York', '2027-07-02T09:00', '2027-07-02T13:00:00.000Z'],
    ['Asia/Kolkata', '2027-07-02T09:00', '2027-07-02T03:30:00.000Z'],
    ['Asia/Kathmandu', '2027-07-02T09:00', '2027-07-02T03:15:00.000Z'],
    ['Australia/Lord_Howe', '2027-07-02T09:00', '2027-07-01T22:30:00.000Z'],
  ]) {
    assert.equal(fromLocal(local, zone), instant, `${zone} ${local}`);
    assert.equal(toLocal(instant, zone), local, `${zone} ${instant}`);
  }
});

test('year edges cross into the neighbouring year', () => {
  assert.equal(fromLocal('2027-01-01T01:00', 'Asia/Riyadh'), '2026-12-31T22:00:00.000Z');
  assert.equal(fromLocal('2026-12-31T20:00', 'America/New_York'), '2027-01-01T01:00:00.000Z');
  assert.equal(toLocal('2026-12-31T22:00:00.000Z', 'Asia/Riyadh'), '2027-01-01T01:00');
  assert.equal(fromLocal('0099-03-04T05:06', 'UTC'), '0099-03-04T05:06:00.000Z');
  assert.equal(fromLocal('9999-12-31T23:59:59.999', 'UTC'), '9999-12-31T23:59:59.999Z');
  assert.throws(() => fromLocal('9999-12-31T23:59', 'America/New_York'), /between the years 0001 and 9999/);
});

test('a time skipped by a clock change is refused in plain words', () => {
  assert.throws(() => fromLocal('2027-03-14T02:30', 'America/New_York'),
    {message: '2027-03-14 02:30 does not exist in America/New_York because the clocks go forward. Choose another time.'});
  assert.match(timeCheck('2027-03-14T02:30', 'America/New_York'), /does not exist/);
});

test('a time that happens twice uses the first and says so', () => {
  assert.equal(fromLocal('2027-11-07T01:30', 'America/New_York'), '2027-11-07T05:30:00.000Z');
  assert.equal(timeCheck('2027-11-07T01:30', 'America/New_York'),
    '2027-11-07 01:30 happens twice in America/New_York because the clocks go back. The first one is used.');
  for (const value of ['', 'nonsense', '2027-02-30T10:00', '2027-11-07T03:30']) assert.equal(timeCheck(value, 'America/New_York'), '');
});

test('an untouched saved time keeps its exact instant', () => {
  for (const original of ['2027-11-07T06:30:00.000Z', '2027-01-02T06:00:25.123Z', '9999-12-31T23:00:00.000Z']) {
    for (const zone of ['UTC', 'America/New_York', 'Asia/Riyadh']) assert.equal(fromLocal(toLocal(original, zone), zone, original), original, `${zone} ${original}`);
  }
  // The same instant shows the kept time again after saving, and a changed time does not reuse it.
  assert.equal(toLocal('2027-11-07T06:30:00.000Z', 'America/New_York'), '2027-11-07T01:30');
  assert.equal(fromLocal('2027-11-07T01:31', 'America/New_York', '2027-11-07T06:30:00.000Z'), '2027-11-07T05:31:00.000Z');
});

test('the UTC wall value keeps the format the existing commands read', () => {
  assert.equal(utcWall('2027-01-02T09:00', 'Asia/Riyadh'), '2027-01-02T06:00');
  assert.equal(utcWall('2027-01-02T09:00:25.123', 'Asia/Riyadh'), '2027-01-02T06:00:25.123');
  for (const value of ['', 'nonsense', '2027-02-30T10:00']) assert.equal(utcWall(value, 'Asia/Riyadh'), value);
  assert.throws(() => utcWall('2027-03-14T02:30', 'America/New_York'), /does not exist/);
});

test('shown times name the zone they are in', () => {
  assert.equal(zonedTime('2027-01-02T06:00:00.000Z', 'Asia/Riyadh', 'en-GB'), '2 Jan 2027, 09:00 Asia/Riyadh');
  assert.equal(zonedTime('2027-01-02T06:00:00.000Z', 'nowhere', 'en-GB'), '2 Jan 2027, 06:00 UTC');
});
