'use strict';

const {
  REGIONS,
  COUNTRIES,
  inferCountryFromHex,
  isMilitaryAircraft,
  inBounds,
} = require('./classifier');

const STALE_AIRCRAFT_MS = 3 * 60 * 1000; // 3 分鐘未更新即移除
const FAST_CYCLE_MS = 18000; // 台灣與軍機每 18 秒更新
const EAST_ASIA_CYCLE_MS = 45000; // 日韓菲陸周邊每 45 秒背景輪詢
const ADSB_FI_MIN_GAP_MS = 1400; // adsb.fi 嚴格節流 >= 1.4 秒，徹底避免 429
const ADSB_LOL_TIMEOUT_MS = 3000; // 快速偵測 adsb.lol 是否被雲端 IP 擋住
const ADSB_FI_TIMEOUT_MS = 7000;
const PROVIDER_COOLDOWN_MS = 15 * 60 * 1000; // 失敗來源冷卻 15 分鐘不重複卡頓

const EAST_ASIA_BOUNDS = REGIONS.east_asia.bounds;

const EXTRA_EAST_ASIA_HUBS = [
  { name: '沖繩／東海', lat: 26.8, lon: 127.8, dist: 250 },
  { name: '上海／長三角', lat: 31.2, lon: 121.5, dist: 250 },
  { name: '香港／珠三角', lat: 22.3, lon: 114.2, dist: 250 },
  { name: '東京／本州', lat: 35.5, lon: 138.0, dist: 250 },
  { name: '首爾／黃海', lat: 36.2, lon: 127.5, dist: 250 },
  { name: '馬尼拉／呂宋', lat: 15.0, lon: 121.0, dist: 250 },
];

const aircraftStore = new Map(); // hex -> normalized + _updatedAt
let adsbLolCooldownUntil = 0;
let lastAdsbFiTs = 0;
let activeProvider = null;
let lastUpdatedAt = null;
let lastError = null;
let pollerStarted = false;
let fastCycleRunning = false;
let eastAsiaCycleRunning = false;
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
        'User-Agent': 'EastAsiaAirSeaMonitor/1.4 (+https://github.com/cis81256/east-asia-air-sea-monitor)',
        Accept: 'application/json',
      },
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchAdsbFiPaced(url) {
  const wait = Math.max(0, ADSB_FI_MIN_GAP_MS - (Date.now() - lastAdsbFiTs));
  if (wait > 0) await sleep(wait);
  lastAdsbFiTs = Date.now();
  return fetchJsonWithTimeout(url, ADSB_FI_TIMEOUT_MS);
}

async function fetchSmart(lolUrl, fiUrl) {
  // 若 adsb.lol 未處於冷卻期，先用短超時嘗試；若被雲端機房阻擋立刻切冷卻 15 分鐘改直走 adsb.fi
  if (Date.now() >= adsbLolCooldownUntil) {
    try {
      const json = await fetchJsonWithTimeout(lolUrl, ADSB_LOL_TIMEOUT_MS);
      const list = Array.isArray(json.ac) ? json.ac : Array.isArray(json.aircraft) ? json.aircraft : [];
      return { list, provider: 'adsb.lol' };
    } catch (_) {
      adsbLolCooldownUntil = Date.now() + PROVIDER_COOLDOWN_MS;
    }
  }

  const json = await fetchAdsbFiPaced(fiUrl);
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
  let added = 0;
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
    added++;
  }
  return added;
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
 * 快速主輪詢：先抓台灣全區（250 NM）＋全球軍機（過濾東亞）
 */
async function runFastCycle() {
  if (fastCycleRunning) return;
  fastCycleRunning = true;
  try {
    // 1. 台灣全區 250 NM（北台灣＋整個台灣＋海峽＋巴士海峽）
    try {
      const tw = await fetchSmart(
        'https://api.adsb.lol/v2/lat/23.7/lon/120.95/dist/250',
        'https://opendata.adsb.fi/api/v3/lat/23.7/lon/120.95/dist/250'
      );
      upsertBatch(tw.list, false, tw.provider);
      activeProvider = tw.provider;
      lastUpdatedAt = new Date().toISOString();
      lastError = null;
    } catch (err) {
      lastError = err.message;
    }

    // 2. 全球軍機端點（過濾至東亞範圍）
    try {
      const mil = await fetchSmart(
        'https://api.adsb.lol/v2/mil',
        'https://opendata.adsb.fi/api/v2/mil'
      );
      upsertBatch(mil.list, true, mil.provider);
      if (!activeProvider) activeProvider = mil.provider;
      lastUpdatedAt = new Date().toISOString();
    } catch (err) {
      if (!lastUpdatedAt) lastError = err.message;
    }

    pruneStaleAircraft();
  } finally {
    fastCycleRunning = false;
    if (initialReadyResolve) {
      initialReadyResolve();
      initialReadyResolve = null;
    }
  }
}

/**
 * 背景東亞擴展輪詢：依序節流抓取日、韓、菲、上海、香港、沖繩（絕不撞 429）
 */
async function runEastAsiaCycle() {
  if (eastAsiaCycleRunning) return;
  eastAsiaCycleRunning = true;
  try {
    for (const hub of EXTRA_EAST_ASIA_HUBS) {
      try {
        const res = await fetchSmart(
          `https://api.adsb.lol/v2/lat/${hub.lat}/lon/${hub.lon}/dist/${hub.dist}`,
          `https://opendata.adsb.fi/api/v3/lat/${hub.lat}/lon/${hub.lon}/dist/${hub.dist}`
        );
        upsertBatch(res.list, false, res.provider);
        activeProvider = res.provider;
        lastUpdatedAt = new Date().toISOString();
      } catch (_) {
        // 單一樞紐暫時失敗不影響其他區域
      }
    }
    pruneStaleAircraft();
  } finally {
    eastAsiaCycleRunning = false;
  }
}

function startBackgroundPoller() {
  if (pollerStarted) return;
  pollerStarted = true;

  // 伺服器啟動立即先抓台灣＋軍機，完成後緊接著背景補齊整個東亞
  runFastCycle().then(() => {
    runEastAsiaCycle();
  });

  setInterval(() => runFastCycle(), FAST_CYCLE_MS).unref();
  setInterval(() => runEastAsiaCycle(), EAST_ASIA_CYCLE_MS).unref();
}

// 載入模組即啟動背景排程
startBackgroundPoller();

async function getAircraftByRegion(regionId = 'taiwan') {
  const region = REGIONS[regionId] || REGIONS.taiwan;

  // 僅在伺服器剛啟動最初 1～4 秒內尚未抓完第一輪時短暫等候，之後全部 < 5ms 秒回！
  if (aircraftStore.size === 0 && !lastUpdatedAt) {
    await Promise.race([initialReadyPromise, sleep(4500)]);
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

module.exports = {
  getAircraftByRegion,
};
