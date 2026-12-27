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

async function getAircraftByRegion(regionId = 'taiwan') {
  const region = REGIONS[regionId] || REGIONS.taiwan;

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
  const mode = items.length > 0 || providersUsed.size > 0 ? 'live' : 'unavailable';

  if (items.length > 900) {
    const mils = items.filter((x) => x.isMilitary);
    const civs = items.filter((x) => !x.isMilitary).slice(0, Math.max(0, 900 - mils.length));
    items = [...mils, ...civs];
  }

  const providerStr = Array.from(providersUsed).join(' + ') || 'none';
  const result = {
    items,
    meta: {
      mode,
      provider: providerStr,
      updatedAt: new Date().toISOString(),
      error: mode === 'live' ? null : (errors[0] || '目前無法取得即時航空訊號'),
    },
  };

  regionCache.set(region.id, { ts: Date.now(), result });
  return result;
}

module.exports = {
  getAircraftByRegion,
};
