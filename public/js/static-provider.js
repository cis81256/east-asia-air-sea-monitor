/**
 * 純靜態模式（GitHub Pages）資料提供者
 * 1. 船舶：直接透過 Open Waters AIS (https://ais.openwaters.io/v1/stream) 免 Key 匿名即時抓回台灣與東亞真實船艦（原生支援 CORS！）
 * 2. 航空：若無自架後端代理網址，會自動啟用展示模擬航空器（因 adsb.lol 未開放瀏覽器 CORS）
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

  const bootTime = Date.now();
  const liveVesselCache = new Map();
  const fetchedBoxesTs = new Map();

  const DEMO_AIR = [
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

  const DEMO_SEA = [
    { mmsi: '416001105', callsign: 'ROCS-1105', name: 'ROCS 繼光艦 (FFG-1105)', shipTypeLabel: '成功級巡防艦 (模擬)', isMil: true, country: 'TW', lat: 25.38, lon: 121.82, speedKt: 18.5, heading: 65, destination: 'KEELUNG PATROL' },
    { mmsi: '416004001', callsign: 'CGA-4001', name: 'CGA 嘉義艦 (CG-5001)', shipTypeLabel: '海巡大型巡防艦 (模擬)', isMil: true, country: 'TW', lat: 25.22, lon: 121.05, speedKt: 16.0, heading: 290, destination: 'NORTH STRAIT' },
    { mmsi: '413990302', callsign: 'CCG-2302', name: '中國海警 2302 (模擬)', shipTypeLabel: '公務執法船 (模擬)', isMil: true, country: 'CN', lat: 25.68, lon: 120.38, speedKt: 13.5, heading: 150, destination: 'EAST SEA' },
    { mmsi: '416001801', callsign: 'ROCS-1801', name: 'ROCS 基隆艦 (DDG-1801)', shipTypeLabel: '基隆級驅逐艦 (模擬)', isMil: true, country: 'TW', lat: 24.48, lon: 122.25, speedKt: 19.2, heading: 175, destination: 'SUAO EAST' },
    { mmsi: '416001202', callsign: 'ROCS-1202', name: 'ROCS 康定艦 (FFG-1202)', shipTypeLabel: '康定級巡防艦 (模擬)', isMil: true, country: 'TW', lat: 22.38, lon: 119.95, speedKt: 17.4, heading: 315, destination: 'ZUOYING' },
    { mmsi: '412880152', callsign: 'PLAN-152', name: 'PLAN 052C 型艦 (模擬)', shipTypeLabel: '驅逐艦 (模擬)', isMil: true, country: 'CN', lat: 23.85, lon: 119.12, speedKt: 16.5, heading: 205, destination: 'STRAIT' },
    { mmsi: '366998114', callsign: 'USS-DDG114', name: 'USS RALPH JOHNSON (模擬)', shipTypeLabel: '伯克級驅逐艦 (模擬)', isMil: true, country: 'US', lat: 21.35, lon: 122.15, speedKt: 20.5, heading: 30, destination: 'PHILIPPINE SEA' },
    { mmsi: '431000179', callsign: 'JS-MAYA', name: 'JS MAYA 摩耶號 (模擬)', shipTypeLabel: '海上自衛隊護衛艦 (模擬)', isMil: true, country: 'JP', lat: 26.85, lon: 126.95, speedKt: 18.0, heading: 240, destination: 'OKINAWA' },
    { mmsi: '440000991', callsign: 'ROKS-DDG991', name: 'ROKS 世宗大王艦 (模擬)', shipTypeLabel: '南韓海軍驅逐艦 (模擬)', isMil: true, country: 'KR', lat: 33.65, lon: 126.25, speedKt: 17.0, heading: 185, destination: 'JEJU' },
    { mmsi: '548000150', callsign: 'BRP-FF150', name: 'BRP JOSE RIZAL (模擬)', shipTypeLabel: '菲律賓海軍巡防艦 (模擬)', isMil: true, country: 'PH', lat: 16.85, lon: 119.60, speedKt: 15.5, heading: 350, destination: 'SUBIC' },
  ];

  function buildDemoAir(regionId) {
    const reg = REGIONS[regionId] || REGIONS.taiwan;
    const h = (Date.now() - bootTime) / 3600000;
    return DEMO_AIR.map((s) => {
      const phase = Math.sin(h * 4.5 + s.lat) * 0.25;
      const rad = (s.heading * Math.PI) / 180;
      const lat = Number((s.lat + Math.cos(rad) * phase).toFixed(5));
      const lon = Number((s.lon + (Math.sin(rad) * phase) / Math.max(0.3, Math.cos((s.lat * Math.PI) / 180))).toFixed(5));
      return {
        id: `demo_air_${s.hex}`,
        domain: 'air',
        category: s.isMil ? 'mil_air' : 'civ_air',
        isMilitary: s.isMil,
        callsign: s.callsign,
        name: s.name,
        hex: s.hex,
        aircraftType: s.aircraftType,
        country: s.country,
        countryName: COUNTRY_NAMES[s.country] || '不明',
        lat,
        lon,
        altFt: s.altFt,
        speedKt: s.speedKt,
        heading: s.heading,
        squawk: s.isMil ? '7701' : '1200',
        source: 'demo',
        provider: 'static-demo',
      };
    }).filter((x) => inBounds(x.lat, x.lon, reg.bounds));
  }

  function buildDemoSea(regionId) {
    const reg = REGIONS[regionId] || REGIONS.taiwan;
    const h = (Date.now() - bootTime) / 3600000;
    return DEMO_SEA.map((s) => {
      const drift = Math.sin(h * 1.4 + s.lon) * 0.14;
      const rad = (s.heading * Math.PI) / 180;
      const lat = Number((s.lat + Math.cos(rad) * drift).toFixed(5));
      const lon = Number((s.lon + (Math.sin(rad) * drift) / Math.max(0.3, Math.cos((s.lat * Math.PI) / 180))).toFixed(5));
      return {
        id: `demo_sea_${s.mmsi}`,
        domain: 'sea',
        category: s.isMil ? 'mil_sea' : 'civ_sea',
        isMilitary: s.isMil,
        callsign: s.callsign,
        name: s.name,
        mmsi: s.mmsi,
        shipTypeLabel: s.shipTypeLabel,
        destination: s.destination,
        country: s.country,
        countryName: COUNTRY_NAMES[s.country] || '不明',
        lat,
        lon,
        altFt: 0,
        speedKt: s.speedKt,
        heading: s.heading,
        source: 'demo',
        provider: 'static-demo',
      };
    }).filter((x) => inBounds(x.lat, x.lon, reg.bounds));
  }

  /**
   * 瀏覽器直連 Open Waters AIS（支援 CORS，免 API Key）抓取快照
   */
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

  async function fetchTracksStatic(regionId, { demoSea = 'auto' } = {}) {
    const reg = REGIONS[regionId] || REGIONS.taiwan;
    if (regionId === 'east_asia') {
      // 匿名上限 2 條並行連線、單區 <=100 平方度：同時抓取台灣周邊與東海／沖繩／日韓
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
      const isMil = v.shipType === 35 || v.shipType === 55 || /\b(USS|ROCS|JS|CG|CCG|PLAN|NAVY|PATROL|COAST\s*GUARD)\b/i.test(v.name);
      const cc = MMSI_MID[v.mmsi.slice(0, 3)] || 'ZZ';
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
        provider: 'openwaters.io (瀏覽器直連)',
      });
    }

    const demoVessels = demoSea === 'true' ? buildDemoSea(regionId) : (liveVessels.length === 0 && demoSea !== 'false' ? buildDemoSea(regionId) : []);
    const vessels = [...liveVessels.slice(0, 400), ...demoVessels];

    return {
      region: regionId,
      updatedAt: new Date().toISOString(),
      meta: {
        air: {
          mode: 'demo-fallback',
          provider: '純靜態展示模式（接自架後端可顯示即時 ADS-B）',
          updatedAt: new Date().toISOString(),
        },
        sea: {
          mode: liveVessels.length > 0 ? (demoVessels.length > 0 ? 'hybrid' : 'live') : 'demo',
          provider: liveVessels.length > 0 ? 'openwaters.io (免 Key 即時)' : '靜態模擬船艦',
        },
      },
      aircraft: buildDemoAir(regionId),
      vessels,
    };
  }

  global.StaticDataProvider = {
    REGIONS,
    fetchTracksStatic,
  };
})(window);
