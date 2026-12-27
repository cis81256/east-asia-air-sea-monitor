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
      try {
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
      } finally {
        reader.cancel().catch(() => {});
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
    // 真 LRU：先刪再寫，讓剛更新的船隻移至最新尾端
    this.vessels.delete(mmsi);
    this.vessels.set(mmsi, existing);

    // 提高上限至 8000 艘涵蓋整個東亞，且淘汰時永遠保護軍艦／海巡／海警
    if (this.vessels.size > 8000) {
      for (const [k, candidate] of this.vessels.entries()) {
        if (!isNavalVessel(candidate)) {
          this.vessels.delete(k);
          break;
        }
      }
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

  getVesselsByRegion(regionId = 'taiwan') {
    if (regionId === 'east_asia') {
      this.refreshEastAsiaSnapshotsIfNeeded();
    }

    const live = this.getLiveVessels(regionId);
    return {
      items: live,
      meta: {
        mode: live.length > 0 ? 'live' : 'connecting',
        provider: 'openwaters.io',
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

module.exports = { AisManager };
