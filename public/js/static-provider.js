/**
 * 純靜態模式（無後端時）資料提供者 — 僅顯示真實即時資料，不產生任何模擬／離線假目標
 * 透過 Open Waters AIS (https://ais.openwaters.io/v1/stream) 免 Key 直接抓取台灣與東亞即時船舶
 */
(function (global) {
  'use strict';

  const REGIONS = {
    north_tw: {
      id: 'north_tw',
      name: '北台灣',
      center: [25.05, 121.55],
      zoom: 9,
      bounds: { minLat: 24.0, maxLat: 26.4, minLon: 119.6, maxLon: 123.2 },
      aisBbox: [24.0, 119.6, 26.4, 123.2],
    },
    taiwan: {
      id: 'taiwan',
      name: '整個台灣',
      center: [23.7, 120.95],
      zoom: 7,
      bounds: { minLat: 20.5, maxLat: 26.8, minLon: 117.2, maxLon: 124.8 },
      aisBbox: [20.5, 117.2, 26.8, 124.8],
    },
    east_asia: {
      id: 'east_asia',
      name: '東亞地區',
      center: [28.0, 123.5],
      zoom: 5,
      bounds: { minLat: 5.0, maxLat: 47.0, minLon: 100.0, maxLon: 148.0 },
      aisBbox: [20.5, 117.2, 26.8, 124.8],
    },
  };

  const COUNTRY_NAMES = {
    TW: '台灣', US: '美國', JP: '日本', KR: '南韓', PH: '菲律賓', CN: '中國大陸',
    HK: '香港', MO: '澳門', RU: '俄羅斯', KP: '北韓', AU: '澳洲', GB: '英國',
    SG: '新加坡', PA: '巴拿馬', LR: '賴比瑞亞', MH: '馬紹爾群島', ZZ: '不明',
  };

  const MMSI_MID = {
    '416': 'TW', '412': 'CN', '413': 'CN', '414': 'CN', '477': 'HK', '453': 'MO',
    '431': 'JP', '432': 'JP', '440': 'KR', '441': 'KR', '445': 'KP', '548': 'PH',
    '303': 'US', '338': 'US', '366': 'US', '367': 'US', '368': 'US', '369': 'US',
    '273': 'RU', '503': 'AU', '232': 'GB', '235': 'GB', '563': 'SG', '564': 'SG',
    '351': 'PA', '352': 'PA', '353': 'PA', '354': 'PA', '355': 'PA', '356': 'PA', '357': 'PA',
    '370': 'PA', '371': 'PA', '372': 'PA', '373': 'PA', '374': 'PA', '636': 'LR', '637': 'LR', '538': 'MH',
  };

  function inBounds(lat, lon, b) {
    return lat >= b.minLat && lat <= b.maxLat && lon >= b.minLon && lon <= b.maxLon;
  }

  function inferVesselCountry(mmsi, name) {
    const mid = MMSI_MID[String(mmsi).slice(0, 3)];
    if (mid) return mid;
    const u = String(name || '').toUpperCase();
    if (/(CHINACOASTGUARD|CHINA\s*COAST\s*GUARD|CCG\b|HAIXUN|HAIJING|PLAN\b)/.test(u)) return 'CN';
    if (/\b(ROCS|CGA|CG\d{3,4})\b/.test(u)) return 'TW';
    if (/\b(USS|USNS|USCGC)\b/.test(u)) return 'US';
    if (/\b(JS|JCG)\b/.test(u)) return 'JP';
    return 'ZZ';
  }

  const liveVesselCache = new Map();
  const fetchedBoxesTs = new Map();

  async function fetchOpenWatersSnapshotBrowser(bbox) {
    const key = bbox.join(',');
    const now = Date.now();
    if (now - (fetchedBoxesTs.get(key) || 0) < 20000 && liveVesselCache.size > 0) return;
    fetchedBoxesTs.set(key, now);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3200);
    try {
      const url = `https://ais.openwaters.io/v1/stream?bbox=${bbox.join(',')}&snapshot=1`;
      const res = await fetch(url, { signal: controller.signal, headers: { Accept: 'text/event-stream' } });
      if (!res.ok || !res.body) return;
      const reader = res.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buf = '';
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() || '';
        for (const line of lines) {
          if (!line.startsWith('data:')) continue;
          try {
            const evt = JSON.parse(line.slice(5).trim());
            if (evt.type !== 'event') continue;
            const mmsi = String(evt.mmsi || '').trim();
            if (!/^[2-7]\d{8}$/.test(mmsi)) continue;
            const msg = evt.message || {};
            const prev = liveVesselCache.get(mmsi) || {
              mmsi, name: `VESSEL ${mmsi}`, callsign: '', shipType: null, destination: '',
              lat: null, lon: null, speedKt: null, heading: 0,
            };
            if (typeof evt.lat === 'number' && typeof evt.lon === 'number') {
              prev.lat = evt.lat;
              prev.lon = evt.lon;
            }
            if (evt.msg_type === 'PositionReport' || evt.msg_type === 'StandardClassBPositionReport') {
              if (typeof msg.Sog === 'number' && msg.Sog < 102) prev.speedKt = Number(msg.Sog.toFixed(1));
              const hdg = typeof msg.TrueHeading === 'number' && msg.TrueHeading < 360 ? msg.TrueHeading : (msg.Cog || 0);
              prev.heading = Math.round(hdg) % 360;
            }
            if (evt.msg_type === 'ShipStaticData') {
              const nm = (msg.Name || '').replace(/@+$/, '').trim();
              if (nm) prev.name = nm;
              if (typeof msg.Type === 'number' && msg.Type > 0) prev.shipType = msg.Type;
              const dst = (msg.Destination || '').replace(/@+$/, '').trim();
              if (dst) prev.destination = dst;
            }
            liveVesselCache.set(mmsi, prev);
          } catch (_) {}
        }
      }
    } catch (_) {
      // 超時主動結束讀取
    } finally {
      clearTimeout(timer);
    }
  }

  async function fetchTracksStatic(regionId) {
    const reg = REGIONS[regionId] || REGIONS.taiwan;
    if (regionId === 'east_asia') {
      await Promise.all([
        fetchOpenWatersSnapshotBrowser([20.5, 117.2, 26.8, 124.8]),
        fetchOpenWatersSnapshotBrowser([26.8, 120.8, 35.0, 132.0]),
      ]);
    } else {
      await fetchOpenWatersSnapshotBrowser(reg.aisBbox);
    }

    const liveVessels = [];
    for (const v of liveVesselCache.values()) {
      if (v.lat == null || v.lon == null || !inBounds(v.lat, v.lon, reg.bounds)) continue;
      const isMil =
        v.shipType === 35 ||
        v.shipType === 55 ||
        /\b(USS|USNS|USCGC|ROCS|JS|JCG|ROKS|BRP|CG\d{3,4}|CCG|PLAN|NAVY|PATROL|COAST\s*GUARD)\b/i.test(v.name) ||
        /(CHINACOASTGUARD|HAIJING|HAIXUN)/i.test(v.name);
      const cc = inferVesselCountry(v.mmsi, v.name);
      liveVessels.push({
        id: `sea_${v.mmsi}`,
        domain: 'sea',
        category: isMil ? 'mil_sea' : 'civ_sea',
        isMilitary: isMil,
        callsign: !v.name.startsWith('VESSEL ') ? v.name : `MMSI ${v.mmsi}`,
        name: v.name,
        mmsi: v.mmsi,
        shipType: v.shipType,
        shipTypeLabel: v.shipType === 35 ? '軍用艦艇 (AIS 35)' : v.shipType === 55 ? '執法／海巡艦 (AIS 55)' : '即時 AIS 船舶',
        destination: v.destination || null,
        country: cc,
        countryName: COUNTRY_NAMES[cc] || '不明',
        lat: Number(v.lat.toFixed(5)),
        lon: Number(v.lon.toFixed(5)),
        altFt: 0,
        speedKt: v.speedKt,
        heading: v.heading,
        source: 'live',
        provider: 'openwaters.io',
      });
    }

    return {
      region: regionId,
      updatedAt: new Date().toISOString(),
      meta: {
        air: {
          mode: 'unavailable',
          provider: '需透過後端（Render）讀取',
          updatedAt: new Date().toISOString(),
        },
        sea: {
          mode: liveVessels.length > 0 ? 'live' : 'connecting',
          provider: 'openwaters.io',
        },
      },
      aircraft: [],
      vessels: liveVessels.slice(0, 500),
    };
  }

  global.StaticDataProvider = {
    REGIONS,
    fetchTracksStatic,
  };
})(window);
