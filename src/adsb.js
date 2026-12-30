'use strict';

const {
  REGIONS,
  COUNTRIES,
  inferCountryFromHex,
  isMilitaryAircraft,
  inBounds,
} = require('./classifier');

const STALE_AIRCRAFT_MS = 4 * 60 * 1000; // 4 分鐘未更新才移除
const CYCLE_PAUSE_MS = 16000; // 每輪結束休息 16 秒
const ADSB_FI_MIN_GAP_MS = 2600; // 嚴格單一循序間隔 >= 2.6 秒，徹底杜絕 429
const ADSB_LOL_TIMEOUT_MS = 2800;
const ADSB_FI_TIMEOUT_MS = 8000;
const PROVIDER_COOLDOWN_MS = 20 * 60 * 1000;

const EAST_ASIA_BOUNDS = REGIONS.east_asia.bounds;

const EXTRA_EAST_ASIA_HUBS = [
  { name: '沖繩／東海', lat: 26.8, lon: 127.8, dist: 250 },
  { name: '上海／長三角', lat: 31.2, lon: 121.5, dist: 250 },
  { name: '香港／珠三角', lat: 22.3, lon: 114.2, dist: 250 },
  { name: '東京／本州', lat: 35.5, lon: 138.0, dist: 250 },
  { name: '首爾／黃海', lat: 36.2, lon: 127.5, dist: 250 },
  { name: '馬尼拉／呂宋', lat: 15.0, lon: 121.0, dist: 250 },
];

const aircraftStore = new Map();
let adsbLolCooldownUntil = 0;
let lastAdsbFiTs = 0;
let activeProvider = null;
let lastUpdatedAt = null;
let lastError = null;
let hubCursor = 0;
let loopStarted = false;
let initialReadyResolve = null;
const initialReadyPromise = new Promise((resolve) => {
  initialReadyResolve = resolve;
});

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function fetchJsonWithTimeout(url, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'EastAsiaAirSeaMonitor/1.5 (+https://github.com/cis81256/east-asia-air-sea-monitor)',
        Accept: 'application/json',
      },
    });
    if (!res.ok) {
      const err = new Error(`HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchAdsbFiSequential(url) {
  const wait = Math.max(0, ADSB_FI_MIN_GAP_MS - (Date.now() - lastAdsbFiTs));
  if (wait > 0) await sleep(wait);
  lastAdsbFiTs = Date.now();
  try {
    return await fetchJsonWithTimeout(url, ADSB_FI_TIMEOUT_MS);
  } catch (err) {
    // 若仍偶遇 429，主動多退避 12 秒
    if (err && err.status === 429) {
      lastAdsbFiTs = Date.now() + 12000;
    }
    throw err;
  }
}

async function fetchSmart(lolUrl, fiUrl) {
  if (Date.now() >= adsbLolCooldownUntil) {
    try {
      const json = await fetchJsonWithTimeout(lolUrl, ADSB_LOL_TIMEOUT_MS);
      const list = Array.isArray(json.ac) ? json.ac : Array.isArray(json.aircraft) ? json.aircraft : [];
      return { list, provider: 'adsb.lol' };
    } catch (_) {
      adsbLolCooldownUntil = Date.now() + PROVIDER_COOLDOWN_MS;
    }
  }

  const json = await fetchAdsbFiSequential(fiUrl);
  const list = Array.isArray(json.ac) ? json.ac : Array.isArray(json.aircraft) ? json.aircraft : [];
  return { list, provider: 'adsb.fi' };
}

function normalizeAircraft(raw, forcedMil = false, provider = 'adsb.fi') {
  const lat = typeof raw.lat === 'number' ? raw.lat : null;
  const lon = typeof raw.lon === 'number' ? raw.lon : null;
  if (lat === null || lon === null) return null;

  const hex = String(raw.hex || '').toUpperCase().trim();
  if (!hex) return null;

  const callsign = (raw.flight || '').trim();
  const reg = (raw.r || '').trim();
  const acType = (raw.t || '').trim();
  const isMil = forcedMil || isMilitaryAircraft(raw);
  const country = inferCountryFromHex(hex, reg);
  const countryMeta = COUNTRIES[country] || COUNTRIES.ZZ;

  const altFt =
    raw.alt_baro === 'ground'
      ? 0
      : typeof raw.alt_baro === 'number'
        ? raw.alt_baro
        : typeof raw.alt_geom === 'number'
          ? raw.alt_geom
          : null;

  const speedKt = typeof raw.gs === 'number' ? Math.round(raw.gs) : null;
  const track = typeof raw.track === 'number' ? Math.round(raw.track) : 0;

  return {
    id: `air_${hex}`,
    domain: 'air',
    category: isMil ? 'mil_air' : 'civ_air',
    isMilitary: isMil,
    callsign: callsign || reg || hex,
    name: raw.desc || acType || (isMil ? '軍用航空器' : '民航飛行器'),
    hex,
    registration: reg || null,
    aircraftType: acType || null,
    country,
    countryName: countryMeta.name,
    lat: Number(lat.toFixed(5)),
    lon: Number(lon.toFixed(5)),
    altFt,
    speedKt,
    heading: track,
    squawk: raw.squawk || null,
    verticalRate: typeof raw.baro_rate === 'number' ? raw.baro_rate : null,
    seenSec: typeof raw.seen === 'number' ? Math.round(raw.seen) : 0,
    source: 'live',
    provider,
    _updatedAt: Date.now(),
  };
}

function upsertBatch(list, forcedMil, provider) {
  let count = 0;
  for (const raw of list) {
    const norm = normalizeAircraft(raw, forcedMil, provider);
    if (!norm || !inBounds(norm.lat, norm.lon, EAST_ASIA_BOUNDS)) continue;
    const prev = aircraftStore.get(norm.hex);
    const mergedMil = (prev && prev.isMilitary) || norm.isMilitary;
    aircraftStore.set(norm.hex, {
      ...norm,
      isMilitary: mergedMil,
      category: mergedMil ? 'mil_air' : 'civ_air',
      name: norm.name !== '民航飛行器' ? norm.name : (prev ? prev.name : norm.name),
      aircraftType: norm.aircraftType || (prev && prev.aircraftType) || null,
      registration: norm.registration || (prev && prev.registration) || null,
      _updatedAt: Date.now(),
    });
    count++;
  }
  return count;
}

function pruneStaleAircraft() {
  const cutoff = Date.now() - STALE_AIRCRAFT_MS;
  for (const [hex, item] of aircraftStore.entries()) {
    if (item._updatedAt < cutoff) {
      aircraftStore.delete(hex);
    }
  }
}

/**
 * 單一循序背景迴圈：永遠不會有兩個請求同時發出，徹底避免撞 429 頻率限制
 * 優先順序：1. 全球軍機(東亞) -> 2. 台灣全區 -> 3. 東亞樞紐輪詢 -> 休息 16 秒
 */
async function sequentialPollLoop() {
  let isFirstCycle = true;
  while (true) {
    let anySuccess = false;

    // 1. 最優先抓全球軍機端點（確保 Render 剛喚醒就能第一時間顯示東亞所有軍機）
    try {
      const mil = await fetchSmart(
        'https://api.adsb.lol/v2/mil',
        'https://opendata.adsb.fi/api/v2/mil'
      );
      upsertBatch(mil.list, true, mil.provider);
      activeProvider = mil.provider;
      lastUpdatedAt = new Date().toISOString();
      lastError = null;
      anySuccess = true;
    } catch (err) {
      lastError = err.message;
    }

    // 2. 台灣全區 250 NM（涵蓋北台灣、整個台灣、海峽、巴士海峽）
    try {
      const tw = await fetchSmart(
        'https://api.adsb.lol/v2/lat/23.7/lon/120.95/dist/250',
        'https://opendata.adsb.fi/api/v3/lat/23.7/lon/120.95/dist/250'
      );
      upsertBatch(tw.list, false, tw.provider);
      activeProvider = tw.provider;
      lastUpdatedAt = new Date().toISOString();
      lastError = null;
      anySuccess = true;
    } catch (err) {
      if (!anySuccess) lastError = err.message;
    }

    // 等「東亞軍機 + 台灣全區」都抓完才放行首輪等候
    if (initialReadyResolve) {
      initialReadyResolve();
      initialReadyResolve = null;
    }

    // 3. 依序輪詢 2 個（首輪 3 個）東亞樞紐補齊日／韓／菲／沖繩／大陸沿海
    const hubsPerRound = isFirstCycle ? 3 : 2;
    for (let i = 0; i < hubsPerRound; i++) {
      const hub = EXTRA_EAST_ASIA_HUBS[hubCursor % EXTRA_EAST_ASIA_HUBS.length];
      hubCursor++;
      try {
        const res = await fetchSmart(
          `https://api.adsb.lol/v2/lat/${hub.lat}/lon/${hub.lon}/dist/${hub.dist}`,
          `https://opendata.adsb.fi/api/v3/lat/${hub.lat}/lon/${hub.lon}/dist/${hub.dist}`
        );
        upsertBatch(res.list, false, res.provider);
        activeProvider = res.provider;
        lastUpdatedAt = new Date().toISOString();
        anySuccess = true;
      } catch (_) {}
    }

    // 僅在該輪有成功更新時才清理過期航跡，避免暫時性網路波動導致畫面清空成 0
    if (anySuccess) {
      pruneStaleAircraft();
    }

    isFirstCycle = false;
    await sleep(CYCLE_PAUSE_MS);
  }
}

if (!loopStarted) {
  loopStarted = true;
  sequentialPollLoop();
}

async function getAircraftByRegion(regionId = 'taiwan') {
  const region = REGIONS[regionId] || REGIONS.taiwan;

  if (aircraftStore.size === 0 && !lastUpdatedAt) {
    await Promise.race([initialReadyPromise, sleep(7000)]);
  }

  let items = [];
  for (const ac of aircraftStore.values()) {
    if (!inBounds(ac.lat, ac.lon, region.bounds)) continue;
    const { _updatedAt, ...clean } = ac;
    items.push(clean);
  }

  if (items.length > 900) {
    const mils = items.filter((x) => x.isMilitary);
    const civs = items.filter((x) => !x.isMilitary).slice(0, Math.max(0, 900 - mils.length));
    items = [...mils, ...civs];
  }

  return {
    items,
    meta: {
      mode: activeProvider ? 'live' : 'connecting',
      provider: activeProvider || '同步中...',
      updatedAt: lastUpdatedAt || new Date().toISOString(),
      error: activeProvider ? null : lastError,
    },
  };
}

function getAdsbHealth() {
  return {
    version: '1.6-mil-priority',
    provider: activeProvider,
    totalCached: aircraftStore.size,
    lastUpdatedAt,
    lastError,
  };
}

module.exports = {
  getAircraftByRegion,
  getAdsbHealth,
};
