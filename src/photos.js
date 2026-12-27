'use strict';

const CACHE_TTL_MS = 30 * 60 * 1000;
const FETCH_TIMEOUT_MS = 6500;
const CONTACT_UA = 'EastAsiaAirSeaMonitor/1.3 (+https://github.com/cis81256/east-asia-air-sea-monitor)';

const photoCache = new Map();

function getCached(key) {
  const hit = photoCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.ts > CACHE_TTL_MS) {
    photoCache.delete(key);
    return null;
  }
  return hit.data;
}

function setCached(key, data) {
  photoCache.set(key, { ts: Date.now(), data });
  if (photoCache.size > 1200) {
    const oldest = photoCache.keys().next().value;
    if (oldest) photoCache.delete(oldest);
  }
}

async function fetchJson(url, headers = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { Accept: 'application/json', ...headers },
    });
    if (!res.ok) return null;
    return await res.json();
  } catch (_) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function lookupAircraftPhoto(hex, registration) {
  const cleanHex = String(hex || '').replace(/^~/, '').trim().toUpperCase();
  const cleanReg = String(registration || '').trim().toUpperCase();
  if (!cleanHex && !cleanReg) return { found: false };

  const cacheKey = `air:${cleanHex || cleanReg}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  // 1. Planespotters.net Public Photo API (支援 Hex 與註冊號，涵蓋民航與大量軍機)
  if (cleanHex) {
    const ps = await fetchJson(
      `https://api.planespotters.net/pub/photos/hex/${encodeURIComponent(cleanHex)}`,
      { 'User-Agent': CONTACT_UA }
    );
    const p = ps && Array.isArray(ps.photos) && ps.photos[0];
    if (p && (p.thumbnail_large || p.thumbnail)) {
      const result = {
        found: true,
        imageUrl: (p.thumbnail_large && p.thumbnail_large.src) || p.thumbnail.src,
        link: p.link || `https://www.planespotters.net/hex/${cleanHex}`,
        photographer: p.photographer || null,
        source: 'Planespotters.net',
      };
      setCached(cacheKey, result);
      return result;
    }
  }

  if (cleanReg) {
    const psReg = await fetchJson(
      `https://api.planespotters.net/pub/photos/reg/${encodeURIComponent(cleanReg)}`,
      { 'User-Agent': CONTACT_UA }
    );
    const p = psReg && Array.isArray(psReg.photos) && psReg.photos[0];
    if (p && (p.thumbnail_large || p.thumbnail)) {
      const result = {
        found: true,
        imageUrl: (p.thumbnail_large && p.thumbnail_large.src) || p.thumbnail.src,
        link: p.link || `https://www.planespotters.net/search?q=${encodeURIComponent(cleanReg)}`,
        photographer: p.photographer || null,
        source: 'Planespotters.net',
      };
      setCached(cacheKey, result);
      return result;
    }
  }

  // 2. Airport-Data.com 備援圖庫
  if (cleanHex) {
    const ad = await fetchJson(
      `https://www.airport-data.com/api/ac_thumb.json?m=${encodeURIComponent(cleanHex)}&n=1`,
      { 'User-Agent': CONTACT_UA }
    );
    const item = ad && Array.isArray(ad.data) && ad.data[0];
    if (item && item.image) {
      const result = {
        found: true,
        imageUrl: item.image,
        link: item.link || `https://www.airport-data.com/aircraft/photo/${cleanHex}`,
        photographer: item.photographer || null,
        source: 'Airport-Data.com',
      };
      setCached(cacheKey, result);
      return result;
    }
  }

  const miss = {
    found: false,
    searchUrl: cleanHex ? `https://www.planespotters.net/hex/${cleanHex}` : null,
  };
  setCached(cacheKey, miss);
  return miss;
}

async function lookupVesselPhoto(mmsi) {
  const cleanMmsi = String(mmsi || '').trim();
  if (!/^\d{9}$/.test(cleanMmsi)) return { found: false };

  const cacheKey = `sea:${cleanMmsi}`;
  const cached = getCached(cacheKey);
  if (cached) return cached;

  const vf = await fetchJson(
    `https://www.vesselfinder.com/api/pub/click/${encodeURIComponent(cleanMmsi)}`,
    { 'User-Agent': 'Mozilla/5.0 (compatible; EastAsiaAirSeaMonitor/1.3)' }
  );

  if (vf && vf.pic) {
    const imo = vf.imo && Number(vf.imo) > 0 ? Number(vf.imo) : null;
    const result = {
      found: true,
      imageUrl: `https://static.vesselfinder.net/ship-photo/${vf.pic}/1?v1`,
      link: imo
        ? `https://www.vesselfinder.com/vessels/details/${imo}`
        : `https://www.vesselfinder.com/?mmsi=${cleanMmsi}`,
      photographer: null,
      source: 'VesselFinder',
      extra: {
        name: vf.name || null,
        shipType: vf.type || null,
        imo,
        yearBuilt: vf.y && Number(vf.y) > 0 ? Number(vf.y) : null,
        lengthM: vf.al && Number(vf.al) > 0 ? Number(vf.al) : null,
        beamM: vf.aw && Number(vf.aw) > 0 ? Number(vf.aw) : null,
        country: vf.country || null,
      },
    };
    setCached(cacheKey, result);
    return result;
  }

  const miss = {
    found: false,
    searchUrl: `https://www.vesselfinder.com/?mmsi=${cleanMmsi}`,
    extra: vf
      ? {
          name: vf.name || null,
          shipType: vf.type || null,
          imo: vf.imo && Number(vf.imo) > 0 ? Number(vf.imo) : null,
          yearBuilt: vf.y && Number(vf.y) > 0 ? Number(vf.y) : null,
          lengthM: vf.al && Number(vf.al) > 0 ? Number(vf.al) : null,
          beamM: vf.aw && Number(vf.aw) > 0 ? Number(vf.aw) : null,
        }
      : null,
  };
  setCached(cacheKey, miss);
  return miss;
}

module.exports = {
  lookupAircraftPhoto,
  lookupVesselPhoto,
};
