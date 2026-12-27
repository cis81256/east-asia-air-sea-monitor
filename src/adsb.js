'use strict';

const {
  REGIONS,
  COUNTRIES,
  inferCountryFromHex,
  isMilitaryAircraft,
  inBounds,
} = require('./classifier');

const CACHE_TTL_MS = 12000;
const MIL_CACHE_TTL_MS = 15000;
const FETCH_TIMEOUT_MS = 7000;

const regionCache = new Map();
let milCache = { ts: 0, data: [], provider: null, error: null };

async function fetchJsonWithTimeout(url, timeoutMs = FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'EastAsiaAirSeaMonitor/1.0 (personal-research)',
        Accept: 'application/json',
      },
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} from ${url}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchMilGlobal() {
  const now = Date.now();
  if (now - milCache.ts < MIL_CACHE_TTL_MS && milCache.data.length > 0) {
    return milCache;
  }

  const endpoints = [
    { name: 'adsb.lol', url: 'https://api.adsb.lol/v2/mil' },
    { name: 'adsb.fi', url: 'https://opendata.adsb.fi/api/v2/mil' },
    { name: 'airplanes.live', url: 'https://api.airplanes.live/v2/mil' },
  ];

  let lastErr = null;
  for (const ep of endpoints) {
    try {
      const json = await fetchJsonWithTimeout(ep.url);
      const list = Array.isArray(json.ac) ? json.ac : Array.isArray(json.aircraft) ? json.aircraft : [];
      milCache = { ts: Date.now(), data: list, provider: ep.name, error: null };
      return milCache;
    } catch (err) {
      lastErr = err.message;
    }
  }
  milCache = { ...milCache, ts: Date.now(), error: lastErr || '無法連線至 ADS-B 軍機端點' };
  return milCache;
}

async function fetchPointQuery(lat, lon, dist) {
  const endpoints = [
    { name: 'adsb.lol', url: `https://api.adsb.lol/v2/lat/${lat}/lon/${lon}/dist/${dist}` },
    { name: 'adsb.fi', url: `https://opendata.adsb.fi/api/v3/lat/${lat}/lon/${lon}/dist/${dist}` },
    { name: 'airplanes.live', url: `https://api.airplanes.live/v2/point/${lat}/${lon}/${dist}` },
  ];
  let lastErr = null;
  for (const ep of endpoints) {
    try {
      const json = await fetchJsonWithTimeout(ep.url);
      const list = Array.isArray(json.ac) ? json.ac : Array.isArray(json.aircraft) ? json.aircraft : [];
      return { list, provider: ep.name, error: null };
    } catch (err) {
      lastErr = err.message;
    }
  }
  return { list: [], provider: null, error: lastErr };
}

function normalizeAircraft(raw, forcedMil = false, provider = 'adsb.lol') {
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
  };
}

/**
 * 離線或展示用模擬航空器（僅在使用者手動開啟展示模式或 API 離線時使用）
 */
const DEMO_AIRCRAFT_SEEDS = [
  { hex: '8991A2', callsign: 'ROCAF21', name: 'F-16V 戰隼式戰鬥機', aircraftType: 'F16', isMil: true, country: 'TW', lat: 24.82, lon: 120.72, altFt: 22000, speedKt: 440, heading: 25 },
  { hex: '8991B8', callsign: 'ROCAF08', name: 'E-2K 鷹眼空中預警機', aircraftType: 'E2', isMil: true, country: 'TW', lat: 23.45, lon: 120.12, altFt: 24500, speedKt: 270, heading: 185 },
  { hex: '899041', callsign: 'CAL101', name: 'Airbus A350-941', aircraftType: 'A359', isMil: false, country: 'TW', lat: 25.18, lon: 121.38, altFt: 16800, speedKt: 380, heading: 52 },
  { hex: '899092', callsign: 'EVA215', name: 'Boeing 787-10', aircraftType: 'B78X', isMil: false, country: 'TW', lat: 24.35, lon: 121.05, altFt: 31000, speedKt: 475, heading: 195 },
  { hex: 'AE12F4', callsign: 'NAVY42', name: 'P-8A 海神反潛巡邏機', aircraftType: 'P8', isMil: true, country: 'US', lat: 21.85, lon: 121.85, altFt: 26000, speedKt: 410, heading: 285 },
  { hex: 'AE49C1', callsign: 'RCH814', name: 'C-17A 環球霸王運輸機', aircraftType: 'C17', isMil: true, country: 'US', lat: 26.42, lon: 127.68, altFt: 33000, speedKt: 445, heading: 230 },
  { hex: '84A210', callsign: 'JASDF51', name: 'E-767 空中預警機', aircraftType: 'E767', isMil: true, country: 'JP', lat: 27.65, lon: 126.45, altFt: 29000, speedKt: 390, heading: 215 },
  { hex: '719204', callsign: 'ROKAF12', name: 'CN-235 巡邏運輸機', aircraftType: 'CN35', isMil: true, country: 'KR', lat: 34.40, lon: 126.90, altFt: 18500, speedKt: 235, heading: 175 },
  { hex: '789A12', callsign: 'PLAAF09', name: 'Y-8 反潛／電戰機', aircraftType: 'Y8', isMil: true, country: 'CN', lat: 22.95, lon: 118.85, altFt: 21000, speedKt: 310, heading: 135 },
  { hex: '789B44', callsign: 'PLAAF17', name: 'KJ-500 空中預警機', aircraftType: 'KJ500', isMil: true, country: 'CN', lat: 25.40, lon: 119.85, altFt: 24000, speedKt: 320, heading: 45 },
  { hex: '780421', callsign: 'CES5007', name: 'Airbus A321neo', aircraftType: 'A21N', isMil: false, country: 'CN', lat: 26.85, lon: 121.15, altFt: 34000, speedKt: 455, heading: 210 },
  { hex: '841522', callsign: 'ANA853', name: 'Boeing 787-9', aircraftType: 'B789', isMil: false, country: 'JP', lat: 25.35, lon: 122.45, altFt: 28000, speedKt: 430, heading: 245 },
  { hex: '7582A1', callsign: 'PAF203', name: 'C-295 海上巡邏機', aircraftType: 'C295', isMil: true, country: 'PH', lat: 18.65, lon: 120.75, altFt: 16000, speedKt: 240, heading: 10 },
  { hex: '154A88', callsign: 'RF94201', name: 'Il-38 反潛巡邏機', aircraftType: 'IL38', isMil: true, country: 'RU', lat: 40.80, lon: 134.20, altFt: 22000, speedKt: 330, heading: 195 },
];

const bootTime = Date.now();

function getDemoAircraft(regionId) {
  const region = REGIONS[regionId] || REGIONS.taiwan;
  const elapsedHours = (Date.now() - bootTime) / 3600000;

  return DEMO_AIRCRAFT_SEEDS.map((seed) => {
    // 依航向來回巡航移動（每 25 分鐘折返避免飛出區域）
    const phase = Math.sin(elapsedHours * 4.5 + seed.lat) * 0.28;
    const rad = (seed.heading * Math.PI) / 180;
    const dLat = Math.cos(rad) * phase;
    const dLon = (Math.sin(rad) * phase) / Math.max(0.3, Math.cos((seed.lat * Math.PI) / 180));
    const lat = Number((seed.lat + dLat).toFixed(5));
    const lon = Number((seed.lon + dLon).toFixed(5));
    const countryMeta = COUNTRIES[seed.country] || COUNTRIES.ZZ;

    return {
      id: `demo_air_${seed.hex}`,
      domain: 'air',
      category: seed.isMil ? 'mil_air' : 'civ_air',
      isMilitary: seed.isMil,
      callsign: seed.callsign,
      name: seed.name,
      hex: seed.hex,
      registration: null,
      aircraftType: seed.aircraftType,
      country: seed.country,
      countryName: countryMeta.name,
      lat,
      lon,
      altFt: seed.altFt,
      speedKt: seed.speedKt,
      heading: seed.heading,
      squawk: seed.isMil ? '7701' : '1200',
      verticalRate: 0,
      seenSec: 1,
      source: 'demo',
      provider: 'demo-sim',
    };
  }).filter((a) => inBounds(a.lat, a.lon, region.bounds));
}

async function getAircraftByRegion(regionId = 'taiwan', { includeDemoOnEmpty = true, forceDemo = false } = {}) {
  const region = REGIONS[regionId] || REGIONS.taiwan;

  if (forceDemo) {
    const demo = getDemoAircraft(region.id);
    return {
      items: demo,
      meta: {
        mode: 'demo',
        provider: 'demo-sim',
        updatedAt: new Date().toISOString(),
        error: null,
      },
    };
  }

  const cached = regionCache.get(region.id);
  if (cached && Date.now() - cached.ts < CACHE_TTL_MS) {
    return cached.result;
  }

  const byHex = new Map();
  let activeProvider = null;
  let errors = [];

  // 1. 抓全球軍機端點並過濾至當前區域範圍（確保軍機不遺漏）
  const milRes = await fetchMilGlobal();
  if (milRes.provider) activeProvider = milRes.provider;
  if (milRes.error) errors.push(milRes.error);

  for (const raw of milRes.data) {
    const norm = normalizeAircraft(raw, true, milRes.provider || 'adsb');
    if (norm && inBounds(norm.lat, norm.lon, region.bounds)) {
      byHex.set(norm.hex, norm);
    }
  }

  // 2. 平行查詢區域內的點位半徑（涵蓋民航與未標記在 /mil 的載具）
  const pointResults = await Promise.all(
    region.adsbQueries.map((q) => fetchPointQuery(q.lat, q.lon, q.dist))
  );

  for (const res of pointResults) {
    if (res.provider && !activeProvider) activeProvider = res.provider;
    if (res.error) errors.push(res.error);
    for (const raw of res.list) {
      const norm = normalizeAircraft(raw, false, res.provider || 'adsb');
      if (!norm || !inBounds(norm.lat, norm.lon, region.bounds)) continue;
      const existing = byHex.get(norm.hex);
      if (existing) {
        // 保留 /mil 的軍機標記，並補齊資訊
        byHex.set(norm.hex, {
          ...norm,
          isMilitary: existing.isMilitary || norm.isMilitary,
          category: existing.isMilitary || norm.isMilitary ? 'mil_air' : 'civ_air',
        });
      } else {
        byHex.set(norm.hex, norm);
      }
    }
  }

  let items = Array.from(byHex.values());
  let mode = 'live';

  // 若網路無法連外且完全抓不到任何航空器，可回傳展示模擬資料以免畫面空白
  if (items.length === 0 && includeDemoOnEmpty && errors.length > 0) {
    items = getDemoAircraft(region.id);
    mode = 'demo-fallback';
  }

  // 東亞大範圍時優先保留全部軍機並限制過多民航機以免手機瀏覽器卡頓
  if (items.length > 900) {
    const mils = items.filter((x) => x.isMilitary);
    const civs = items.filter((x) => !x.isMilitary).slice(0, Math.max(0, 900 - mils.length));
    items = [...mils, ...civs];
  }

  const result = {
    items,
    meta: {
      mode,
      provider: activeProvider || (mode.startsWith('demo') ? 'demo-sim' : 'none'),
      updatedAt: new Date().toISOString(),
      error: errors.length > 0 && mode !== 'live' ? errors[0] : null,
    },
  };

  regionCache.set(region.id, { ts: Date.now(), result });
  return result;
}

module.exports = {
  getAircraftByRegion,
  getDemoAircraft,
};
