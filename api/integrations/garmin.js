const HOST = 'https://personal.connectapi.garmin.com';
const TOKEN = '/personalapitoken-service/personal-api/personal-api-key/token';
const DAY = 86400000;
const PAGE_SIZE = 99;
const MAX_PAGES = 10;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const HOUR = 3600000;
const CHECK_INTERVAL = 5 * 60000;
const sydneyClock = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Australia/Sydney', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', hourCycle: 'h23',
});
const sports = [
  [/run/, 'run'], [/cycl|bik/, 'ride'], [/swim/, 'swim'], [/hik|walk/, 'hike'],
  [/row/, 'row'], [/ski|snowboard/, 'ski'], [/climb/, 'climb'], [/yoga|pilates/, 'yoga'],
  [/tennis|pickleball|squash|badminton/, 'racket'], [/football|soccer/, 'football'],
  [/box|martial/, 'fight'], [/dance/, 'dance'],
];

function importError(message, status = 502) {
  return Object.assign(new Error(message), { status });
}

function rows(value) {
  if (!Array.isArray(value)) throw importError('Garmin returned an unexpected response.');
  return value;
}

export async function pullGarmin(key, { fetcher = fetch, now = Date.now() } = {}) {
  const endDate = new Date(now).toISOString().slice(0, 10);
  const startDate = new Date(now - 29 * DAY).toISOString().slice(0, 10);
  const range = new URLSearchParams({ startDate, endDate });
  const signal = AbortSignal.timeout(25000);
  async function request(path, authorization, { method = 'GET', format = 'json' } = {}) {
    let response;
    try {
      response = await fetcher(HOST + path, {
        method, headers: { Authorization: authorization, Accept: format === 'text' ? 'text/plain' : 'application/json' },
        signal, redirect: 'error',
      });
    } catch {
      throw importError('Could not reach Garmin. Try again shortly.');
    }
    if ([401, 403].includes(response.status)) {
      throw importError('Garmin rejected access. Check the server’s Personal API key and its expiry.');
    }
    if (response.status === 429) throw importError('Garmin is rate limiting requests. Try again later.', 429);
    if (!response.ok) throw importError('Garmin could not complete the sync.');
    if (response.status === 204) return null;
    try { return await (format === 'text' ? response.text() : response.json()); }
    catch { throw importError('Garmin returned an unexpected response.'); }
  }
  const auth = await request(TOKEN, 'ApiKey ' + key, { method: 'POST', format: 'text' });
  const token = auth?.trim();
  if (!token || /\s/.test(token)) {
    throw importError('Garmin did not return an access token.');
  }
  const get = path => request(path, 'Bearer ' + token);
  async function getActivities() {
    const activities = [];
    for (let page = 0; page < MAX_PAGES; page++) {
      const query = new URLSearchParams(range);
      query.set('start', String(page * PAGE_SIZE));
      query.set('limit', String(PAGE_SIZE));
      const batch = rows(await get('/activitylist-service/activities/search/activities?' + query));
      activities.push(...batch);
      if (batch.length < PAGE_SIZE) return activities;
    }
    throw importError('Garmin returned too many activities for one sync.');
  }
  const pulls = await Promise.allSettled([
    getActivities(),
    get('/usersummary-service/v2/dailysummaries?' + range),
    get('/sleep-service/sleep/dailySleepSummariesByDate?' + range),
    get('/hrv-service/hrv/daily/' + startDate + '/' + endDate),
    get('/weight-service/weight/all/' + startDate + '/' + endDate),
  ]);
  const failure = pulls.find(result => result.status === 'rejected');
  if (failure) throw failure.reason;
  const [activities, daily, sleep, hrv, weight] = pulls.map(result => result.value);
  // The documented detail endpoint can supply additional run metrics. Keep summary sync
  // working if detail is unavailable, and bound requests on every sync.
  const details = {};
  const runIds = [...new Set(activities.filter(a => /run/.test(a?.activityType?.typeKey ?? ''))
    .map(a => String(a.activityId)).filter(id => /^\d+$/.test(id)))].slice(0, 12);
  for (const id of runIds) {
    try { details[id] = await get('/activity-service/activity/' + id); }
    catch { break; }
  }
  return {
    activities, ...(Object.keys(details).length ? { details } : {}), daily: rows(daily?.data), sleep: rows(sleep ?? []),
    hrv: rows(hrv === null ? [] : hrv.hrvSummaries), weight: rows(weight ?? []),
  };
}

function numberIn(value, lo, hi) {
  return typeof value === 'number' && Number.isFinite(value) && value >= lo && value <= hi ? value : undefined;
}

function runMetrics(row, detail) {
  const summary = { ...row, ...Object.fromEntries(Object.entries(detail?.summaryDTO ?? {}).filter(([, v]) => v != null)) };
  const metrics = {};
  const put = (key, value, lo, hi) => {
    const n = numberIn(value, lo, hi);
    if (n !== undefined) metrics[key] = Math.round(n * 100) / 100;
  };
  put('durationSec', summary.duration, 1, 86400);
  put('movingSec', summary.movingDuration, 1, 86400);
  put('elapsedSec', summary.elapsedDuration, 1, 86400);
  put('distanceM', summary.distance, 1, 999999);
  put('avgHrBpm', summary.averageHR, 20, 250);
  put('maxHrBpm', summary.maxHR, 20, 250);
  put('avgCadenceSpm', summary.averageRunningCadenceInStepsPerMinute, 1, 300);
  put('maxCadenceSpm', summary.maxRunningCadenceInStepsPerMinute, 1, 350);
  put('elevationGainM', summary.elevationGain, 0, 20000);
  put('caloriesKcal', summary.calories, 0, 20000);
  put('aerobicTrainingEffect', summary.aerobicTrainingEffect ?? summary.trainingEffect, 0, 5);
  put('anaerobicTrainingEffect', summary.anaerobicTrainingEffect, 0, 5);
  const speed = numberIn(summary.averageSpeed, 0.1, 15);
  put('avgPaceSecPerKm', speed ? 1000 / speed : metrics.distanceM && metrics.durationSec ? 1000 * metrics.durationSec / metrics.distanceM : undefined, 60, 36000);
  for (let zone = 1; zone <= 5; zone++) put('zone' + zone + 'Sec', summary['hrTimeInZone_' + zone], 0, 86400);
  // Only explicitly labelled run/walk splits; never infer intervals from average speed.
  const splits = Array.isArray(detail?.splitSummaries) ? detail.splitSummaries : Array.isArray(row.splitSummaries) ? row.splitSummaries : [];
  for (const split of splits) {
    const kind = String(split?.splitType ?? '').toUpperCase().replace(/^RWD_/, '');
    if (kind !== 'RUN' && kind !== 'WALK') continue;
    const prefix = kind === 'RUN' ? 'run' : 'walk';
    put(prefix + 'Count', split.noOfSplits, 1, 1000);
    put(prefix + 'Sec', split.duration, 1, 86400);
    put(prefix + 'DistanceM', split.distance, 0, 999999);
    const v = numberIn(split.averageSpeed, 0.1, 15);
    put(prefix + 'PaceSecPerKm', v ? 1000 / v : split.distance > 0 && split.duration > 0 ? 1000 * split.duration / split.distance : undefined, 60, 36000);
  }
  return metrics;
}

function activityOf(row, detail) {
  const id = String(row?.activityId ?? '');
  if (!/^\d+$/.test(id) || !Number.isSafeInteger(Number(id))) return null;
  const d = row.startTimeLocal?.slice(0, 10);
  const at = Date.parse(String(row.startTimeGMT ?? '').replace(' ', 'T') + 'Z');
  if (!DATE.test(d) || !Number.isFinite(at) || !(row.duration > 0)) return null;
  const type = String(row.activityType?.typeKey ?? '');
  const sport = sports.find(([pattern]) => pattern.test(type))?.[1] || 'other';
  const title = typeof row.activityName === 'string' ? row.activityName.trim().slice(0, 80) : '';
  const garminMetrics = sport === 'run' ? runMetrics(row, detail) : {};
  const distance = garminMetrics.distanceM ?? row.distance;
  return {
    id: 'garmin-' + id,
    activity: {
      d, at, sport, min: Math.max(1, Math.min(1440, Math.round(row.duration / 60))), src: 'garmin',
      ...(title ? { title } : {}),
      ...(distance > 0 && distance < 1000000 ? { km: Math.round(distance / 10) / 100 } : {}),
      ...(Object.keys(garminMetrics).length ? { garminMetrics } : {}),
    },
  };
}

export function mergeGarmin(state, data, stamp) {
  const activities = state.activities ?? {};
  let added = 0;
  let updated = 0;
  let skipped = 0;
  for (const row of data.activities) {
    const record = activityOf(row, data.details?.[String(row?.activityId)]);
    if (!record) { skipped++; continue; }
    const { id, activity } = record;
    const overlap = Object.entries(activities).filter(([key, entry]) => key !== id && entry?.src !== 'garmin' && entry?.sport === activity.sport &&
      Math.abs((entry?.at ?? 0) - activity.at) < 300000);
    const known = Object.hasOwn(activities, id);
    const linked = known ? activities[id]?.linkedActivityId : null;
    const target = known ? (linked || id) : overlap.length === 1 ? overlap[0][0] : null;
    if (known || overlap.length) {
      const old = target && Object.hasOwn(activities, target) ? activities[target] : null;
      // Do not resurrect removals, guess between ambiguous matches or replace user edits.
      if (!old?.d || !(old.min > 0) || old.sport !== activity.sport) { skipped++; continue; }
      const metrics = { ...old.garminMetrics, ...activity.garminMetrics };
      const patch = { ...(activity.km && !old.km ? { km: activity.km } : {}),
        ...(Object.keys(metrics).length ? { garminMetrics: metrics } : {}) };
      const changed = Object.entries(patch).some(([k, v]) => JSON.stringify(old[k]) !== JSON.stringify(v));
      if (!known) activities[id] = { linkedActivityId: target, _ts: stamp };
      if (changed) activities[target] = { ...old, ...patch, _ts: stamp };
      if (changed || !known) updated++; else skipped++;
      continue;
    }
    activities[id] = { ...activity, _ts: stamp };
    added++;
  }
  if (added || updated) state.activities = activities;

  const days = new Map();
  function put(date, key, value, min, max) {
    if (!DATE.test(date) || !Number.isFinite(value) || value < min || value > max) return;
    if (!days.has(date)) days.set(date, {});
    days.get(date)[key] = value;
  }
  for (const row of data.daily) {
    if (row?.source && String(row.source).toLowerCase() !== 'garmin') continue;
    put(row?.calendarDate, 'steps', row?.movement?.steps?.value, 0, 200000);
    put(row?.calendarDate, 'rhr', row?.heartRate?.restingValue, 25, 250);
  }
  for (const row of data.sleep) put(row?.calendarDate, 'sleep', row?.sleepTimeSeconds / 60, 1, 1440);
  for (const row of data.hrv) put(row?.calendarDate, 'hrv', row?.lastNightAvg, 1, 400);
  const weights = data.weight.filter(row => Number.isFinite(row?.timestampGMT));
  weights.sort((a, b) => a.timestampGMT - b.timestampGMT);
  for (const row of weights) put(row.calendarDate, 'weightKg', row.weight, 15, 700);

  const health = state.garminHealth ?? {};
  let healthDays = 0;
  for (const [date, metrics] of days) {
    const previous = health[date] ?? {};
    if (Object.entries(metrics).every(([key, value]) => previous[key] === value)) continue;
    health[date] = { ...previous, ...metrics, _ts: stamp };
    healthDays++;
  }
  if (healthDays) state.garminHealth = health;
  return { added, updated, skipped, healthDays };
}

export function createGarminSync({
  json, readSession, writeStateAs, key, ownerId, pull = pullGarmin,
  ownerEnabled = () => true, daily = false, readDaily = () => null, saveDaily = () => {},
  now = Date.now, logger = console,
}) {
  let syncing = false;
  let retryAt = 0;
  let completedDay = null;

  async function sync() {
    if (syncing) throw importError('Garmin sync is already running.', 409);
    syncing = true;
    try {
      const data = await pull(key);
      if (!ownerEnabled()) throw importError('Garmin sync is unavailable for this profile.', 404);
      return writeStateAs(ownerId, (state, stamp) => mergeGarmin(state, data, stamp), {
        skipIf: result => result.added === 0 && result.updated === 0 && result.healthDays === 0,
      });
    } finally {
      syncing = false;
    }
  }

  async function runDue() {
    if (!daily || !key || !ownerId || !ownerEnabled() || syncing) return;
    const at = now();
    if (at < retryAt) return;
    const { year, month, day, hour } = Object.fromEntries(
      sydneyClock.formatToParts(at).map(({ type, value }) => [type, value]),
    );
    const date = `${year}-${month}-${day}`;
    if (Number(hour) < 6 || completedDay === date) return;
    try {
      if (readDaily(ownerId) === date) {
        completedDay = date;
        return;
      }
      const result = await sync();
      saveDaily(ownerId, date);
      completedDay = date;
      logger.info('Garmin daily sync completed', result);
      return result;
    } catch {
      retryAt = at + HOUR;
      logger.warn('Garmin daily sync failed. Will retry in one hour.');
    }
  }

  function start() {
    if (!daily || !key || !ownerId) return;
    void runDue();
    setInterval(() => { void runDue(); }, CHECK_INTERVAL).unref();
  }

  const routes = {
    'POST /api/integrations/garmin/sync': async (req, res) => {
      const user = readSession(req);
      if (!user) return json(res, 401, { error: 'not signed in' });
      if (!key || !ownerId || user.id !== ownerId) return json(res, 404, { error: 'Garmin sync is unavailable for this profile.' });
      try {
        return json(res, 200, await sync());
      } catch (error) {
        if (!error.status) throw error;
        return json(res, error.status, { error: error.message });
      }
    },
  };
  return { routes, runDue, start };
}
