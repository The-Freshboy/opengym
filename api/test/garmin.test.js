import assert from 'node:assert/strict';
import test from 'node:test';
import { createGarminSync, mergeGarmin, pullGarmin } from '../integrations/garmin.js';
import { stampPut } from '../sync-stamps.js';

const day = '2026-12-28';
const activity = {
  activityId: 123, activityName: 'Morning run', activityType: { typeKey: 'running' },
  startTimeGMT: '2026-12-27 20:00:00', startTimeLocal: day + ' 07:00:00',
  duration: 1800, distance: 5000,
};
const data = {
  activities: [activity, activity],
  daily: [{ calendarDate: day, movement: { steps: { value: 5000 } }, heartRate: { restingValue: 54 } }],
  sleep: [{ calendarDate: day, sleepTimeSeconds: 27000 }],
  hrv: [{ calendarDate: day, lastNightAvg: 44 }],
  weight: [{ calendarDate: day, timestampGMT: 100, weight: 80 }],
};

test('Garmin merges one activity and one health row repeatedly without duplicates', () => {
  const state = {};
  assert.deepEqual(mergeGarmin(state, data, 100), { added: 1, updated: 0, skipped: 1, healthDays: 1 });
  assert.deepEqual(state.activities['garmin-123'], {
    d: day, at: Date.parse('2026-12-27T20:00:00Z'), sport: 'run', min: 30, km: 5,
    title: 'Morning run', src: 'garmin', garminMetrics: { durationSec: 1800, distanceM: 5000, avgPaceSecPerKm: 360 }, _ts: 100,
  });
  assert.deepEqual(state.garminHealth[day], { steps: 5000, rhr: 54, sleep: 450, hrv: 44, weightKg: 80, _ts: 100 });
  assert.deepEqual(mergeGarmin(state, data, 200), { added: 0, updated: 0, skipped: 2, healthDays: 0 });
  const next = structuredClone(state);
  next.activities['garmin-123'] = { _ts: 300 };
  stampPut(state, next, { stamped: true, now: 300 });
  assert.equal(mergeGarmin(next, data, 400).added, 0);
  assert.deepEqual(next.activities['garmin-123'], { _ts: 300 });
  assert.equal(next.garminHealth[day].steps, 5000);
});

test('Garmin skips matching activity imported through Health Connect', () => {
  const state = { activities: { existing: { sport: 'run', at: Date.parse('2026-12-27T20:00:30Z'), src: 'hc' } } };
  assert.deepEqual(mergeGarmin(state, data, 100), { added: 0, updated: 0, skipped: 2, healthDays: 1 });
  assert.deepEqual(Object.keys(state.activities), ['existing']);
});

test('Garmin enriches an existing Health Connect run without duplicates or losing edits', () => {
  const state = { activities: { hc1: { d: day, sport: 'run', min: 30, at: Date.parse('2026-12-27T20:00:30Z'), src: 'hc', note: 'Felt good' } } };
  const detail = { summaryDTO: { averageHR: 145, maxHR: 168, averageRunningCadenceInStepsPerMinute: 156, hrTimeInZone_2: 630, averageSpeed: 2.5, latitude: 0.1 }, splitSummaries: [{ splitType: 'RUN', duration: 900, distance: 3000 }, { splitType: 'WALK', duration: 900, distance: 2000 }] };
  const enriched = { ...data, details: { 123: detail } };
  assert.deepEqual(mergeGarmin(state, enriched, 100), { added: 0, updated: 1, skipped: 1, healthDays: 1 });
  const a = state.activities.hc1;
  assert.equal(a.note, 'Felt good');
  assert.equal(a.src, 'hc');
  assert.equal(a.km, 5);
  assert.equal(a.garminMetrics.avgHrBpm, 145);
  assert.equal(a.garminMetrics.maxHrBpm, 168);
  assert.equal(a.garminMetrics.avgCadenceSpm, 156);
  assert.equal(a.garminMetrics.zone2Sec, 630);
  assert.equal(a.garminMetrics.avgPaceSecPerKm, 400);
  assert.equal(a.garminMetrics.runPaceSecPerKm, 300);
  assert.equal(a.garminMetrics.walkPaceSecPerKm, 450);
  assert.equal(a.garminMetrics.latitude, undefined);
  assert.equal(state.activities['garmin-123'].linkedActivityId, 'hc1');
  assert.equal(mergeGarmin(state, enriched, 200).updated, 0);
  state.activities.hc1 = { _ts: 300 };
  assert.equal(mergeGarmin(state, enriched, 400).added, 0);
  assert.deepEqual(state.activities.hc1, { _ts: 300 });
});

test('Garmin refreshes previously imported runs and ignores invalid or missing details', () => {
  const state = {};
  mergeGarmin(state, data, 100);
  const enriched = { ...data, activities: [{ ...activity, averageHR: 142, maxHR: 9999 }] };
  assert.equal(mergeGarmin(state, enriched, 200).updated, 1);
  assert.equal(state.activities['garmin-123'].garminMetrics.avgHrBpm, 142);
  assert.equal(state.activities['garmin-123'].garminMetrics.maxHrBpm, undefined);
  assert.equal(mergeGarmin(state, data, 300).updated, 0);
});

test('Garmin exchanges the key and queries official endpoints using the bearer token', async () => {
  const fetcher = async (input, options) => {
    const url = new URL(input);
    assert.equal(url.origin, 'https://personal.connectapi.garmin.com');
    assert.equal(options.redirect, 'error');
    if (options.method === 'POST') {
      assert.equal(options.headers.Authorization, 'ApiKey demo-key');
      assert.equal(options.headers.Accept, 'text/plain');
      return new Response('demo-token\n', { headers: { 'Content-Type': 'text/plain' } });
    }
    assert.equal(options.headers.Authorization, 'Bearer demo-token');
    if (url.pathname.startsWith('/activitylist')) {
      assert.equal(url.searchParams.get('startDate'), '2026-11-29');
      return Response.json(data.activities);
    }
    if (url.pathname === '/activity-service/activity/123') return Response.json({ summaryDTO: { averageHR: 145 } });
    if (url.pathname.startsWith('/usersummary')) return Response.json({ data: data.daily });
    if (url.pathname.startsWith('/sleep')) return Response.json(data.sleep);
    if (url.pathname.startsWith('/hrv')) return Response.json({ hrvSummaries: data.hrv });
    assert.equal(url.pathname, '/weight-service/weight/all/2026-11-29/2026-12-28');
    return Response.json(data.weight);
  };
  assert.deepEqual(await pullGarmin('demo-key', { fetcher, now: Date.parse(day) }), { ...data, details: { 123: { summaryDTO: { averageHR: 145 } } } });
});

test('Garmin only runs for its configured profile, locks concurrent requests and skips writes on error', async () => {
  let rejectPull;
  const route = createGarminSync({
    key: 'demo-key', ownerId: 'owner', readSession: req => req.user,
    json: (_res, status) => status,
    pull: () => new Promise((_resolve, reject) => { rejectPull = reject; }),
    writeStateAs: () => assert.fail('failed pull must never write'),
  }).routes['POST /api/integrations/garmin/sync'];
  assert.equal(await route({}), 401);
  assert.equal(await route({ user: { id: 'other' } }), 404);
  const first = route({ user: { id: 'owner' } });
  assert.equal(await route({ user: { id: 'owner' } }), 409);
  rejectPull(Object.assign(new Error('Garmin failed'), { status: 502 }));
  assert.equal(await first, 502);
});

test('daily Garmin sync uses Sydney dates, shares the manual lock and survives restarts', async () => {
  let at = Date.parse('2026-12-27T18:59:00Z');
  let savedDate = null;
  let resolvePull;
  const state = {};
  const options = {
    daily: true, key: 'demo-key', ownerId: 'owner', now: () => at,
    readDaily: () => savedDate,
    saveDaily: (_owner, date) => { savedDate = date; },
    logger: { info() {}, warn() {} },
    pull: () => new Promise(resolve => { resolvePull = resolve; }),
    json: (_res, status) => status, readSession: () => ({ id: 'owner' }),
    writeStateAs: (_owner, write) => write(state, at),
  };
  const service = createGarminSync(options);
  await service.runDue();
  assert.equal(resolvePull, undefined);
  at += 60000;
  const running = service.runDue();
  assert.equal(await service.routes['POST /api/integrations/garmin/sync']({}), 409);
  resolvePull(data);
  assert.equal((await running).added, 1);
  assert.equal(savedDate, day);
  await createGarminSync({ ...options, pull: () => assert.fail('completed date must survive restart') }).runDue();

  at += 86400000;
  const next = service.runDue();
  resolvePull(data);
  assert.deepEqual(await next, { added: 0, updated: 0, skipped: 2, healthDays: 0 });
  assert.equal(savedDate, '2026-12-29');
});

test('daily Garmin sync retries on failure and only records a successful day', async () => {
  let at = Date.parse('2026-06-04T20:00:00Z');
  let attempts = 0;
  let savedDate;
  const service = createGarminSync({
    daily: true, key: 'demo-key', ownerId: 'owner', now: () => at,
    pull: async () => { if (++attempts === 1) throw new Error('upstream unavailable'); return data; },
    writeStateAs: (_owner, write) => write({}, at),
    saveDaily: (_owner, date) => { savedDate = date; },
    logger: { info() {}, warn() {} },
  });
  await service.runDue();
  assert.equal(savedDate, undefined);
  at += 59 * 60000;
  await service.runDue();
  assert.equal(attempts, 1);
  at += 60000;
  await service.runDue();
  assert.equal(savedDate, '2026-06-05');
});
