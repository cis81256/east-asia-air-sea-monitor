'use strict';

const {
  REGIONS,
  COUNTRIES,
  inferCountryFromMmsi,
  isNavalVessel,
  inBounds,
} = require('./classifier');

const STALE_VESSEL_MS = 35 * 60 * 1000;
const OPENWATERS_SSE_URL = 'https://ais.openwaters.io/v1/stream';

// 匿名免費額度單一 bbox 上限為 100 平方度（面積 = dLat * dLon）：
// 台灣全區 [20.5, 117.2, 26.8, 124.8] = 6.3 * 7.6 = 47.88 平方度（涵蓋北台灣、台灣海峽、巴士海峽、沖繩西南）
const TAIWAN_BBOX = [20.5, 117.2, 26.8, 124.8];

// 東亞輔助區塊（輪流抓取快照以涵蓋日、韓、長江口、呂宋海域，皆 <= 95 平方度）
const EAST_ASIA_EXTRA_BOXES = [
  [26.5, 120.5, 34.5, 131.5], // 東海、上海外海、沖繩、九州 (88 sq deg)
  [33.5, 125.0, 39.5, 140.5], // 南韓、日本本州、東京灣 (93 sq deg)
  [12.5, 117.5, 20.8, 126.0], // 菲律賓呂宋、巴士海峽南側 (70.5 sq deg)
];

function isValidVesselMmsi(mmsiStr) {
  // 標準船舶 MMSI 為 9 碼且第一位介於 2~7；排除 00 岸台、111 搜救機、99 助航設施(燈塔/浮標)、97 EPIRB
  return /^[2-7]\d{8}$/.test(mmsiStr);
}

class AisManager {
  constructor() {
    this.apiKey = (process.env.OPENWATERS_API_KEY || process.env.AISSTREAM_API_KEY || '').trim();
    this.status = 'connecting';
    this.lastError = null;
    this.lastMessageAt = null;
    this.vessels = new Map();
    this.bootTime = Date.now();
    this.abortController = null;
    this.reconnectTimer = null;
    this.eastAsiaSnapTs = 0;
    this.eastAsiaSnapRunning = false;

    // 預設啟動即自動匿名連線至 Open Waters AIS（免 API Key）
    this.connect();

    setInterval(() => this.pruneStale(), 60000).unref();
  }

  setApiKey(newKey) {
    this.apiKey = String(newKey || '').trim();
    this.lastError = null;
    this.connect();
    return this.getStatus();
  }

  disconnect() {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.abortController) {
      try {
        this.abortController.abort();
      } catch (_) {}
      this.abortController = null;
    }
  }

  buildStreamUrl(bbox) {
    const params = new URLSearchParams({
      bbox: bbox.join(','),
      snapshot: '1',
    });
    if (this.apiKey) {
      params.set('key', this.apiKey);
    }
    return `${OPENWATERS_SSE_URL}?${params.toString()}`;
  }

  async connect() {
    this.disconnect();
    this.status = 'connecting';

    const controller = new AbortController();
    this.abortController = controller;

    // 有自訂金鑰時嘗試一次訂閱整個東亞；匿名免費模式訂閱完整台灣海域（47.9 平方度）
    const bbox = this.apiKey ? [5.0, 100.0, 47.0, 148.0] : TAIWAN_BBOX;
    const url = this.buildStreamUrl(bbox);

    try {
      const res = await fetch(url, {
        signal: controller.signal,
        headers: {
          Accept: 'text/event-stream',
          'User-Agent': 'EastAsiaAirSeaMonitor/1.1',
        },
      });

      if (!res.ok || !res.body) {
        throw new Error(`Open Waters AIS HTTP ${res.status}`);
      }

      this.status = 'connected';
      this.lastError = null;

      const reader = res.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buffer = '';

      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() || '';

        for (const line of lines) {
          if (!line.startsWith('data:')) continue;
          const jsonStr = line.slice(5).trim();
          if (!jsonStr) continue;
          try {
            const evt = JSON.parse(jsonStr);
            this.handleOpenWatersEvent(evt);
          } catch (_) {}
        }
      }

      // 串流結束後自動重連
      if (!controller.signal.aborted) {
        this.scheduleReconnect();
      }
    } catch (err) {
      if (controller.signal.aborted) return;
      this.lastError = err.message || 'Open Waters AIS 連線異常';
      this.status = 'reconnecting';
      this.scheduleReconnect();
    }
  }

  scheduleReconnect() {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = setTimeout(() => this.connect(), 10000);
    if (this.reconnectTimer.unref) this.reconnectTimer.unref();
  }

  /**
   * 當使用者切換至「東亞地區」且處於匿名模式時，背景依序讀取日/韓/菲快照（各 2.5 秒）補齊廣域船隻
   */
  async refreshEastAsiaSnapshotsIfNeeded() {
    if (this.apiKey) return; // 有 token 時主連線已含整個東亞
    const now = Date.now();
    if (this.eastAsiaSnapRunning || now - this.eastAsiaSnapTs < 45000) return;
    this.eastAsiaSnapRunning = true;
    this.eastAsiaSnapTs = now;

    try {
      for (const box of EAST_ASIA_EXTRA_BOXES) {
        await this.fetchShortSnapshot(box, 2600);
      }
    } finally {
      this.eastAsiaSnapRunning = false;
    }
  }

  async fetchShortSnapshot(bbox, durationMs = 2500) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), durationMs);
    try {
      const res = await fetch(this.buildStreamUrl(bbox), {
        signal: controller.signal,
        headers: { Accept: 'text/event-stream', 'User-Agent': 'EastAsiaAirSeaMonitor/1.1' },
      });
      if (!res.ok || !res.body) return;
      const reader = res.body.getReader();
      const decoder = new TextDecoder('utf-8');
      let buffer = '';
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() || '';
        for (const line of lines) {
          if (!line.startsWith('data:')) continue;
          const jsonStr = line.slice(5).trim();
          if (!jsonStr) continue;
          try {
            this.handleOpenWatersEvent(JSON.parse(jsonStr));
          } catch (_) {}
        }
      }
    } catch (_) {
      // 超時主動 abort 屬於預期行為
    } finally {
      clearTimeout(timer);
    }
  }

  handleOpenWatersEvent(evt) {
    if (!evt) return;
    if (evt.type === 'error') {
      this.lastError = evt.error || 'Open Waters 錯誤';
      return;
    }
    if (evt.type !== 'event') return;

    const mmsi = String(evt.mmsi || (evt.message && evt.message.UserID) || '').trim();
    if (!isValidVesselMmsi(mmsi)) return;

    this.lastMessageAt = new Date().toISOString();
    const msg = evt.message || {};
    const msgType = evt.msg_type || '';

    const existing = this.vessels.get(mmsi) || {
      mmsi,
      name: `VESSEL ${mmsi}`,
      callsign: '',
      shipType: null,
      destination: '',
      lat: null,
      lon: null,
      speedKt: null,
      heading: 0,
      navStatus: null,
      updatedAt: Date.now(),
    };

    if (typeof evt.lat === 'number' && typeof evt.lon === 'number' && Math.abs(evt.lat) <= 90 && Math.abs(evt.lon) <= 180) {
      existing.lat = evt.lat;
      existing.lon = evt.lon;
    }

    if (msgType === 'PositionReport' || msgType === 'StandardClassBPositionReport' || msgType === 'ExtendedClassBPositionReport') {
      if (typeof msg.Latitude === 'number' && Math.abs(msg.Latitude) <= 90) existing.lat = msg.Latitude;
      if (typeof msg.Longitude === 'number' && Math.abs(msg.Longitude) <= 180) existing.lon = msg.Longitude;
      if (typeof msg.Sog === 'number' && msg.Sog < 102.2) existing.speedKt = Number(msg.Sog.toFixed(1));
      const hdg =
        typeof msg.TrueHeading === 'number' && msg.TrueHeading < 360
          ? msg.TrueHeading
          : typeof msg.Cog === 'number' && msg.Cog < 360
            ? msg.Cog
            : existing.heading;
      existing.heading = Math.round(hdg || 0) % 360;
      if (typeof msg.NavigationalStatus === 'number') existing.navStatus = msg.NavigationalStatus;
    }

    if (msgType === 'ShipStaticData' || msgType === 'StaticDataReport') {
      const rawName = (msg.Name || (msg.ReportA && msg.ReportA.Name) || '').replace(/@+$/, '').trim();
      if (rawName) existing.name = rawName;
      const rawCall = (msg.CallSign || (msg.ReportB && msg.ReportB.CallSign) || '').replace(/@+$/, '').trim();
      if (rawCall) existing.callsign = rawCall;
      const rawType = typeof msg.Type === 'number' ? msg.Type : (msg.ReportB && msg.ReportB.ShipType);
      if (typeof rawType === 'number' && rawType > 0) existing.shipType = rawType;
      const rawDest = (msg.Destination || '').replace(/@+$/, '').trim();
      if (rawDest) existing.destination = rawDest;
    }

    existing.updatedAt = Date.now();
    this.vessels.set(mmsi, existing);

    if (this.vessels.size > 2500) {
      const oldestKey = this.vessels.keys().next().value;
      if (oldestKey) this.vessels.delete(oldestKey);
    }
  }

  pruneStale() {
    const cutoff = Date.now() - STALE_VESSEL_MS;
    for (const [mmsi, v] of this.vessels.entries()) {
      if (v.updatedAt < cutoff) {
        this.vessels.delete(mmsi);
      }
    }
  }

  getStatus() {
    return {
      provider: 'Open Waters AIS',
      configured: true, // 免 Key 匿名即可直接連線
      hasToken: Boolean(this.apiKey),
      status: this.status,
      liveCount: this.vessels.size,
      lastMessageAt: this.lastMessageAt,
      error: this.lastError,
    };
  }

  getLiveVessels(regionId) {
    const region = REGIONS[regionId] || REGIONS.taiwan;
    const out = [];
    for (const v of this.vessels.values()) {
      if (!inBounds(v.lat, v.lon, region.bounds)) continue;
      const isMil = isNavalVessel(v);
      const country = inferCountryFromMmsi(v.mmsi, v.name);
      const countryMeta = COUNTRIES[country] || COUNTRIES.ZZ;

      out.push({
        id: `sea_${v.mmsi}`,
        domain: 'sea',
        category: isMil ? 'mil_sea' : 'civ_sea',
        isMilitary: isMil,
        callsign: v.name && !v.name.startsWith('VESSEL ') ? v.name : v.callsign || `MMSI ${v.mmsi}`,
        name: v.name,
        mmsi: v.mmsi,
        shipType: v.shipType,
        shipTypeLabel: shipTypeToLabel(v.shipType, isMil),
        destination: v.destination || null,
        country,
        countryName: countryMeta.name,
        lat: Number(v.lat.toFixed(5)),
        lon: Number(v.lon.toFixed(5)),
        altFt: 0,
        speedKt: v.speedKt,
        heading: v.heading,
        seenSec: Math.max(0, Math.round((Date.now() - v.updatedAt) / 1000)),
        source: 'live',
        provider: 'openwaters.io',
      });
    }

    // 避免單區域超過 600 艘造成手機渲染過慢，優先保留全部軍艦／執法艦與有船名者
    if (out.length > 600) {
      const mils = out.filter((x) => x.isMilitary);
      const named = out.filter((x) => !x.isMilitary && !x.name.startsWith('VESSEL '));
      const unnamed = out.filter((x) => !x.isMilitary && x.name.startsWith('VESSEL '));
      return [...mils, ...named, ...unnamed].slice(0, 600);
    }
    return out;
  }

  getDemoVessels(regionId) {
    const region = REGIONS[regionId] || REGIONS.taiwan;
    const elapsedHours = (Date.now() - this.bootTime) / 3600000;

    return DEMO_VESSEL_SEEDS.map((seed) => {
      const drift = Math.sin(elapsedHours * 1.4 + seed.lon) * 0.14;
      const rad = (seed.heading * Math.PI) / 180;
      const dLat = Math.cos(rad) * drift;
      const dLon = (Math.sin(rad) * drift) / Math.max(0.3, Math.cos((seed.lat * Math.PI) / 180));
      const lat = Number((seed.lat + dLat).toFixed(5));
      const lon = Number((seed.lon + dLon).toFixed(5));
      const countryMeta = COUNTRIES[seed.country] || COUNTRIES.ZZ;

      return {
        id: `demo_sea_${seed.mmsi}`,
        domain: 'sea',
        category: seed.isMil ? 'mil_sea' : 'civ_sea',
        isMilitary: seed.isMil,
        callsign: seed.callsign,
        name: seed.name,
        mmsi: seed.mmsi,
        shipType: seed.shipType,
        shipTypeLabel: seed.shipTypeLabel,
        destination: seed.destination,
        country: seed.country,
        countryName: countryMeta.name,
        lat,
        lon,
        altFt: 0,
        speedKt: seed.speedKt,
        heading: seed.heading,
        seenSec: 2,
        source: 'demo',
        provider: 'demo-sim',
      };
    }).filter((v) => inBounds(v.lat, v.lon, region.bounds));
  }

  getVesselsByRegion(regionId = 'taiwan', demoMode = 'auto') {
    if (regionId === 'east_asia') {
      this.refreshEastAsiaSnapshotsIfNeeded();
    }

    const live = this.getLiveVessels(regionId);

    // 若使用者勾選「附加模擬軍艦／展示船舶」且同時有即時船舶 → 混合模式（方便展示軍艦敵我識別，因為真實軍艦多半不開 AIS）
    if (demoMode === 'true') {
      const demoMil = this.getDemoVessels(regionId).filter((v) => live.length === 0 || v.isMilitary);
      return {
        items: [...live, ...demoMil],
        meta: {
          mode: live.length > 0 ? 'hybrid' : 'demo',
          provider: live.length > 0 ? 'openwaters.io + 模擬軍艦' : 'demo-sim',
          aisStatus: this.getStatus(),
          updatedAt: new Date().toISOString(),
        },
      };
    }

    if (live.length > 0 || demoMode === 'false') {
      return {
        items: live,
        meta: {
          mode: live.length > 0 ? 'live' : 'empty',
          provider: 'openwaters.io',
          aisStatus: this.getStatus(),
          updatedAt: new Date().toISOString(),
        },
      };
    }

    // auto 模式但尚在連線/離線時先顯示展示資料
    const demo = this.getDemoVessels(regionId);
    return {
      items: demo,
      meta: {
        mode: 'demo',
        provider: 'demo-sim',
        aisStatus: this.getStatus(),
        updatedAt: new Date().toISOString(),
      },
    };
  }
}

function shipTypeToLabel(code, isMil) {
  if (code === 35) return '軍用艦艇 (AIS 35)';
  if (code === 55) return '執法／海巡艦 (AIS 55)';
  if (isMil) return '軍用／公務艦艇';
  if (code >= 70 && code <= 79) return '貨輪 / 貨櫃船';
  if (code >= 80 && code <= 89) return '油輪 / 液化天然氣船';
  if (code >= 60 && code <= 69) return '客輪 / 郵輪';
  if (code === 30) return '漁船';
  if (code >= 31 && code <= 32) return '拖船';
  return '一般船舶';
}

const DEMO_VESSEL_SEEDS = [
  { mmsi: '416001105', callsign: 'ROCS-1105', name: 'ROCS 繼光艦 (FFG-1105)', shipType: 35, shipTypeLabel: '成功級巡防艦 (模擬)', isMil: true, country: 'TW', lat: 25.38, lon: 121.82, speedKt: 18.5, heading: 65, destination: 'KEELUNG PATROL' },
  { mmsi: '416004001', callsign: 'CGA-4001', name: 'CGA 嘉義艦 (CG-5001)', shipType: 55, shipTypeLabel: '海巡大型巡防艦 (模擬)', isMil: true, country: 'TW', lat: 25.22, lon: 121.05, speedKt: 16.0, heading: 290, destination: 'NORTH STRAIT' },
  { mmsi: '413990302', callsign: 'CCG-2302', name: '中國海警 2302 (模擬)', shipType: 55, shipTypeLabel: '公務執法船 (模擬)', isMil: true, country: 'CN', lat: 25.68, lon: 120.38, speedKt: 13.5, heading: 150, destination: 'EAST SEA' },
  { mmsi: '416001801', callsign: 'ROCS-1801', name: 'ROCS 基隆艦 (DDG-1801)', shipType: 35, shipTypeLabel: '基隆級驅逐艦 (模擬)', isMil: true, country: 'TW', lat: 24.48, lon: 122.25, speedKt: 19.2, heading: 175, destination: 'SUAO EAST' },
  { mmsi: '416001202', callsign: 'ROCS-1202', name: 'ROCS 康定艦 (FFG-1202)', shipType: 35, shipTypeLabel: '康定級巡防艦 (模擬)', isMil: true, country: 'TW', lat: 22.38, lon: 119.95, speedKt: 17.4, heading: 315, destination: 'ZUOYING' },
  { mmsi: '412880152', callsign: 'PLAN-152', name: 'PLAN 052C 型艦 (模擬)', shipType: 35, shipTypeLabel: '驅逐艦 (模擬)', isMil: true, country: 'CN', lat: 23.85, lon: 119.12, speedKt: 16.5, heading: 205, destination: 'STRAIT' },
  { mmsi: '412880529', callsign: 'PLAN-529', name: 'PLAN 054A 型艦 (模擬)', shipType: 35, shipTypeLabel: '巡防艦 (模擬)', isMil: true, country: 'CN', lat: 21.82, lon: 121.48, speedKt: 15.0, heading: 80, destination: 'BASHI' },
  { mmsi: '366998114', callsign: 'USS-DDG114', name: 'USS RALPH JOHNSON (模擬)', shipType: 35, shipTypeLabel: '伯克級驅逐艦 (模擬)', isMil: true, country: 'US', lat: 21.35, lon: 122.15, speedKt: 20.5, heading: 30, destination: 'PHILIPPINE SEA' },
  { mmsi: '431000179', callsign: 'JS-MAYA', name: 'JS MAYA 摩耶號 (模擬)', shipType: 35, shipTypeLabel: '海上自衛隊護衛艦 (模擬)', isMil: true, country: 'JP', lat: 26.85, lon: 126.95, speedKt: 18.0, heading: 240, destination: 'OKINAWA' },
  { mmsi: '440000991', callsign: 'ROKS-DDG991', name: 'ROKS 世宗大王艦 (模擬)', shipType: 35, shipTypeLabel: '南韓海軍驅逐艦 (模擬)', isMil: true, country: 'KR', lat: 33.65, lon: 126.25, speedKt: 17.0, heading: 185, destination: 'JEJU' },
  { mmsi: '548000150', callsign: 'BRP-FF150', name: 'BRP JOSE RIZAL (模擬)', shipType: 35, shipTypeLabel: '菲律賓海軍巡防艦 (模擬)', isMil: true, country: 'PH', lat: 16.85, lon: 119.60, speedKt: 15.5, heading: 350, destination: 'SUBIC' },
  { mmsi: '273000548', callsign: 'RFS-548', name: 'RFS ADMIRAL PANTELEYEV (模擬)', shipType: 35, shipTypeLabel: '俄羅斯太平洋艦隊 (模擬)', isMil: true, country: 'RU', lat: 41.20, lon: 133.80, speedKt: 16.0, heading: 195, destination: 'VLADIVOSTOK' },
  { mmsi: '416220188', callsign: 'YM-WIND', name: 'YM WIND 陽明貨櫃輪', shipType: 70, shipTypeLabel: '貨櫃船 (模擬)', isMil: false, country: 'TW', lat: 25.31, lon: 121.62, speedKt: 14.2, heading: 120, destination: 'TWKEL' },
  { mmsi: '352881204', callsign: 'EVER-ACE', name: 'EVER ACE 長榮貨櫃輪', shipType: 70, shipTypeLabel: '超大型貨櫃船 (模擬)', isMil: false, country: 'PA', lat: 25.48, lon: 121.25, speedKt: 15.8, heading: 235, destination: 'TWTPE' },
  { mmsi: '636019842', callsign: 'PACIFIC-LNG', name: 'PACIFIC BREEZE LNG', shipType: 84, shipTypeLabel: 'LNG 運輸船 (模擬)', isMil: false, country: 'LR', lat: 22.75, lon: 119.65, speedKt: 13.8, heading: 160, destination: 'TWKHH' },
];

module.exports = { AisManager };
