(function (global) {
  'use strict';

  const STORAGE_KEY = 'ea_monitor_iff_config_v1';

  const IFF_META = {
    own: { id: 'own', label: '我方', short: '我', color: '#2b95ff', bg: 'rgba(43, 149, 255, 0.2)' },
    allied: { id: 'allied', label: '友方', short: '友', color: '#00d4c8', bg: 'rgba(0, 212, 200, 0.2)' },
    hostile: { id: 'hostile', label: '關注／敵方', short: '敵', color: '#ff3b4e', bg: 'rgba(255, 59, 78, 0.22)' },
    neutral: { id: 'neutral', label: '民用／中立', short: '中', color: '#38d977', bg: 'rgba(56, 217, 119, 0.18)' },
    unknown: { id: 'unknown', label: '不明', short: '明', color: '#f7c948', bg: 'rgba(247, 201, 72, 0.2)' },
  };

  const COUNTRY_LIST = [
    { code: 'TW', name: '台灣 (TW)' },
    { code: 'US', name: '美國 (US)' },
    { code: 'JP', name: '日本 (JP)' },
    { code: 'KR', name: '南韓 (KR)' },
    { code: 'PH', name: '菲律賓 (PH)' },
    { code: 'AU', name: '澳洲 (AU)' },
    { code: 'GB', name: '英國 (GB)' },
    { code: 'CA', name: '加拿大 (CA)' },
    { code: 'FR', name: '法國 (FR)' },
    { code: 'CN', name: '中國大陸 (CN)' },
    { code: 'RU', name: '俄羅斯 (RU)' },
    { code: 'KP', name: '北韓 (KP)' },
    { code: 'HK', name: '香港 (HK)' },
    { code: 'SG', name: '新加坡 (SG)' },
    { code: 'VN', name: '越南 (VN)' },
    { code: 'MY', name: '馬來西亞 (MY)' },
    { code: 'ID', name: '印尼 (ID)' },
    { code: 'IN', name: '印度 (IN)' },
    { code: 'PA', name: '巴拿馬 (PA)' },
    { code: 'LR', name: '賴比瑞亞 (LR)' },
  ];

  // 台灣視角預設敵我規則
  const DEFAULT_COUNTRY_IFF = {
    TW: 'own',
    US: 'allied',
    JP: 'allied',
    KR: 'allied',
    PH: 'allied',
    AU: 'allied',
    GB: 'allied',
    CA: 'allied',
    FR: 'allied',
    NZ: 'allied',
    CN: 'hostile',
    RU: 'hostile',
    KP: 'hostile',
    HK: 'neutral',
    MO: 'neutral',
    SG: 'neutral',
    VN: 'neutral',
    MY: 'neutral',
    ID: 'neutral',
    TH: 'neutral',
    IN: 'neutral',
    PA: 'neutral',
    LR: 'neutral',
    MH: 'neutral',
    ZZ: 'unknown',
  };

  function getDefaultConfig() {
    return {
      civilUseCountryIff: false,
      countryRules: { ...DEFAULT_COUNTRY_IFF },
      overrides: {}, // key (uppercase hex / mmsi / callsign prefix) -> iff id
    };
  }

  function loadConfig() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return getDefaultConfig();
      const parsed = JSON.parse(raw);
      return {
        civilUseCountryIff: Boolean(parsed.civilUseCountryIff),
        countryRules: { ...DEFAULT_COUNTRY_IFF, ...(parsed.countryRules || {}) },
        overrides: { ...(parsed.overrides || {}) },
      };
    } catch (_) {
      return getDefaultConfig();
    }
  }

  function saveConfig(cfg) {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(cfg));
    } catch (_) {}
  }

  /**
   * 依據規則引擎判定單一目標的敵我識別（IFF）
   */
  function classifyTrack(track, config) {
    const overrides = config.overrides || {};
    const hex = (track.hex || '').toUpperCase().trim();
    const mmsi = (track.mmsi || '').toUpperCase().trim();
    const callsign = (track.callsign || '').toUpperCase().trim();

    // 1. 精準目標 ID 覆寫（Hex / MMSI）
    if (hex && overrides[hex]) {
      return { iff: overrides[hex], reason: `手動覆寫 (${hex})`, isOverridden: true };
    }
    if (mmsi && overrides[mmsi]) {
      return { iff: overrides[mmsi], reason: `手動覆寫 (${mmsi})`, isOverridden: true };
    }

    // 2. 呼號精準或前綴覆寫
    if (callsign) {
      if (overrides[callsign]) {
        return { iff: overrides[callsign], reason: `呼號覆寫 (${callsign})`, isOverridden: true };
      }
      for (const [key, val] of Object.entries(overrides)) {
        if (key.length >= 2 && callsign.startsWith(key)) {
          return { iff: val, reason: `前綴覆寫 (${key}*)`, isOverridden: true };
        }
      }
    }

    // 3. 民用載具預設為「民用／中立（綠色）」，除非使用者開啟「民用也套用國籍配色」
    if (!track.isMilitary && !config.civilUseCountryIff) {
      return { iff: 'neutral', reason: '民用載具預設中立', isOverridden: false };
    }

    // 4. 依國籍代碼（ICAO Hex / MMSI MID 推估）對應敵我規則
    const cc = (track.country || 'ZZ').toUpperCase();
    const mapped = (config.countryRules && config.countryRules[cc]) || (cc === 'ZZ' ? 'unknown' : 'neutral');
    const codeSrc = track.domain === 'air' ? 'ICAO Hex' : 'MMSI MID';
    return {
      iff: mapped,
      reason: `依 ${codeSrc} 國碼 (${cc}) 推估`,
      isOverridden: false,
    };
  }

  global.IffEngine = {
    IFF_META,
    COUNTRY_LIST,
    getDefaultConfig,
    loadConfig,
    saveConfig,
    classifyTrack,
  };
})(window);
