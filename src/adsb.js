'use strict';

const {
  REGIONS,
  COUNTRIES,
  inferCountryFromHex,
  isMilitaryAircraft,
  inBounds,
} = require('./classifier');

const CACHE_TTL_MS = 14000;
const MIL_CACHE_TTL_MS = 20000;
const FETCH_TIMEOUT_MS = 8000;

const regionCache = new Map();
let milCache = { ts: 0, data: [], provider: null, error: null };
let lastAdsbFiTs = 0;

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function fetchJsonWithTimeout(url, timeoutMs = FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: {
        'User-Agent': 'EastAsiaAirSeaMonitor/1.2 (personal-research)',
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

async function fetchAdsbFiPaced(url) {
  // opendata.adsb.fi 嚴格限制每秒 1 次請求，確保至少間隔 1.25 秒
  const wait = Math.max(0, 1250 - (Date.now() - lastAdsbFiTs));
  if (wait > 0) await sleep(wait);
  lastAdsbFiTs = Date.now();
  return fetchJsonWithTimeout(url);
}

async function fetchMilGlobal() {
  const now = Date.now();
  if (now - milCache.ts < MIL_CACHE_TTL_MS && milCache.data.length > 0) {
    return milCache;
  }

  // 優先嘗試 adsb.lol，再試節流後的 adsb.fi
  try {
    const json = await fetchJsonWithTimeout('https://api.adsb.lol/v2/mil');
    const list = Array.isArray(json.ac) ? json.ac : [];
    milCache = { ts: Date.now(), data: list, provider: 'adsb.lol', error: null };
    return milCache;
  } catch (_) {}

  try {
    const json = await fetchAdsbFiPaced('https://opendata.adsb.fi/api/v2/mil');
    const list = Array.isArray(json.ac) ? json.ac : [];
    milCache = { ts: Date.now(), data: list, provider: 'adsb.fi', error: null };
    return milCache;
  } catch (err) {
    milCache = { ...milCache, ts: Date.now(), error: err.message };
    return milCache;
  }
}

async function fetchPointQueryAdsbLol(lat, lon, dist) {
  const json = await fetchJsonWithTimeout(`https://api.adsb.lol/v2/lat/${lat}/lon/${lon}/dist/${dist}`);
  return Array.isArray(json.ac) ? json.ac : [];
}

async function fetchPointQueryAdsbFi(lat, lon, dist) {
  const json = await fetchAdsbFiPaced(`https://opendata.adsb.fi/api/v3/lat/${lat}/lon/${lon}/dist/${dist}`);
  return Array.isArray(json.ac) ? json.ac : Array.isArray(json.aircraft) ? json.aircraft : [];
}

/**
 * OpenSky Network 單次框選備援（對雲端機房 IP 非常穩定，涵蓋完整民航與部分軍機）
 */
async function fetchOpenSkyBounds(bounds) {
  const url = `https://opensky-network.org/api/states/all?lamin=${bounds.minLat}&lomin=${bounds.minLon}&lamax=${bounds.maxLat}&lomax=${bounds.maxLon}`;
  const json = await fetchJsonWithTimeout(url, 9500);
  const states = Array.isArray(json.states) ? json.states : [];
  const out = [];
  for (const s of states) {
    const hex = String(s[0] || '').toUpperCase().trim();
    const lon = s[5];
    const lat = s[6];
    if (!hex || typeof lat !== 'number' || typeof lon !== 'number') continue;
    const callsign = String(s[1] || '').trim();
    const baroM = typeof s[7] === 'number' ? s[7] : (typeof s[13] === 'number' ? s[13] : null);
    const altFt = s[8] ? 0 : (baroM != null ? Math.round(baroM * 3.28084) : null);
    const velMs = typeof s[9] === 'number' ? s[9] : null;
    const speedKt = velMs != null ? Math.round(velMs * 1.94384) : null;
    const track = typeof s[10] === 'number' ? Math.round(s[10]) : 0;
    const vrMs = typeof s[11] === 'number' ? s[11] : null;
    const squawk = s[14] || null;
    const rawPseudo = { hex, flight: callsign, lat, lon };
    const isMil = isMilitaryAircraft(rawPseudo);
    const country = inferCountryFromHex(hex, '');
    const countryMeta = COUNTRIES[country] || COUNTRIES.ZZ;

    out.push({
      id: `air_${hex}`,
      domain: 'air',
      category: isMil ? 'mil_air' : 'civ_air',
      isMilitary: isMil,
      callsign: callsign || hex,
      name: s[2] ? `${s[2]} 航空器` : (isMil ? '軍用航空器' : '民航飛行器'),
      hex,
      registration: null,
      aircraftType: null,
      country,
      countryName: countryMeta.name,
      lat: Number(lat.toFixed(5)),
      lon: Number(lon.toFixed(5)),
      altFt,
      speedKt,
      heading: track,
      squawk,
      verticalRate: vrMs != null ? Math.round(vrMs * 196.85) : null,
      seenSec: 0,
      source: 'live',
      provider: 'OpenSky',
    });
  }
  return out;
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
    return {
      items: getDemoAircraft(region.id),
      meta: { mode: 'demo', provider: 'demo-sim', updatedAt: new Date().toISOString(), error: null },
    };
  }

  const cached = regionCache.get(region.id);
  if (cached && Date.now() - cached.ts < CACHE_TTL_MS) {
    return cached.result;
  }

  const byHex = new Map();
  const providersUsed = new Set();
  const errors = [];

  // 1. 抓全球軍機端點（adsb.lol 優先，失敗則走節流 adsb.fi）
  const milRes = await fetchMilGlobal();
  if (milRes.provider) providersUsed.add(milRes.provider);
  if (milRes.error) errors.push(milRes.error);

  for (const raw of milRes.data) {
    const norm = normalizeAircraft(raw, true, milRes.provider || 'adsb');
    if (norm && inBounds(norm.lat, norm.lon, region.bounds)) {
      byHex.set(norm.hex, norm);
    }
  }

  // 2. 優先用 adsb.lol 抓區域航機（無每秒限制）
  let areaGotLive = false;
  try {
    const lolResults = await Promise.all(
      region.adsbQueries.map((q) => fetchPointQueryAdsbLol(q.lat, q.lon, q.dist))
    );
    for (const list of lolResults) {
      if (list.length > 0) areaGotLive = true;
      for (const raw of list) {
        const norm = normalizeAircraft(raw, false, 'adsb.lol');
        if (!norm || !inBounds(norm.lat, norm.lon, region.bounds)) continue;
        const prev = byHex.get(norm.hex);
        byHex.set(norm.hex, prev ? { ...norm, isMilitary: prev.isMilitary || norm.isMilitary, category: (prev.isMilitary || norm.isMilitary) ? 'mil_air' : 'civ_air' } : norm);
      }
    }
    if (areaGotLive) providersUsed.add('adsb.lol');
  } catch (err) {
    errors.push(err.message);
  }

  // 3. 若 adsb.lol 在雲端機房無法連線，改用 OpenSky Network 單次框選（極快且穩！）
  if (!areaGotLive) {
    try {
      const osList = await fetchOpenSkyBounds(region.bounds);
      if (osList.length > 0) {
        areaGotLive = true;
        providersUsed.add('OpenSky');
        for (const norm of osList) {
          const prev = byHex.get(norm.hex);
          if (prev) {
            // 保留 adsb.fi /mil 帶來的機型與軍機標籤，同時更新最新座標
            byHex.set(norm.hex, {
              ...norm,
              name: prev.name !== '軍用航空器' ? prev.name : norm.name,
              aircraftType: prev.aircraftType || norm.aircraftType,
              registration: prev.registration || norm.registration,
              isMilitary: prev.isMilitary || norm.isMilitary,
              category: (prev.isMilitary || norm.isMilitary) ? 'mil_air' : 'civ_air',
            });
          } else {
            byHex.set(norm.hex, norm);
          }
        }
      }
    } catch (err) {
      errors.push(err.message);
    }
  }

  // 4. 若 OpenSky 也剛好受限，最後再以節流方式查 adsb.fi（僅查中心 1 點避免 429）
  if (!areaGotLive && region.adsbQueries.length > 0) {
    try {
      const q = region.adsbQueries[0];
      const fiList = await fetchPointQueryAdsbFi(q.lat, q.lon, q.dist);
      if (fiList.length > 0) {
        areaGotLive = true;
        providersUsed.add('adsb.fi');
        for (const raw of fiList) {
          const norm = normalizeAircraft(raw, false, 'adsb.fi');
          if (!norm || !inBounds(norm.lat, norm.lon, region.bounds)) continue;
          const prev = byHex.get(norm.hex);
          byHex.set(norm.hex, prev ? { ...norm, isMilitary: prev.isMilitary || norm.isMilitary, category: (prev.isMilitary || norm.isMilitary) ? 'mil_air' : 'civ_air' } : norm);
        }
      }
    } catch (err) {
      errors.push(err.message);
    }
  }

  let items = Array.from(byHex.values());
  let mode = 'live';

  if (items.length === 0 && includeDemoOnEmpty) {
    items = getDemoAircraft(region.id);
    mode = 'demo-fallback';
  }

  if (items.length > 900) {
    const mils = items.filter((x) => x.isMilitary);
    const civs = items.filter((x) => !x.isMilitary).slice(0, Math.max(0, 900 - mils.length));
    items = [...mils, ...civs];
  }

  const providerStr = Array.from(providersUsed).join(' + ') || 'demo-sim';
  const result = {
    items,
    meta: {
      mode,
      provider: mode === 'live' ? providerStr : 'demo-sim',
      updatedAt: new Date().toISOString(),
      error: mode === 'live' ? null : (errors[0] || null),
    },
  };

  regionCache.set(region.id, { ts: Date.now(), result });
  return result;
}

module.exports = {
  getAircraftByRegion,
  getDemoAircraft,
};
