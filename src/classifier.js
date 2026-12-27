'use strict';

/**
 * 區域視角與查詢範圍定義
 */
const REGIONS = {
  north_tw: {
    id: 'north_tw',
    name: '北台灣',
    center: [25.05, 121.55],
    zoom: 9,
    bounds: { minLat: 24.0, maxLat: 26.4, minLon: 119.6, maxLon: 123.2 },
    adsbQueries: [{ lat: 25.05, lon: 121.55, dist: 140 }],
  },
  taiwan: {
    id: 'taiwan',
    name: '整個台灣',
    center: [23.7, 120.95],
    zoom: 7,
    bounds: { minLat: 20.5, maxLat: 26.8, minLon: 117.2, maxLon: 124.8 },
    adsbQueries: [{ lat: 23.7, lon: 120.95, dist: 250 }],
  },
  east_asia: {
    id: 'east_asia',
    name: '東亞地區',
    center: [28.0, 123.5],
    zoom: 5,
    bounds: { minLat: 5.0, maxLat: 47.0, minLon: 100.0, maxLon: 148.0 },
    // 多個 250 NM 樞紐彙整台灣、大陸東南沿海、日韓、沖繩、菲律賓
    adsbQueries: [
      { lat: 23.7, lon: 121.0, dist: 250 },  // 台灣與台灣海峽
      { lat: 26.5, lon: 127.8, dist: 250 },  // 沖繩／東海
      { lat: 31.2, lon: 121.5, dist: 250 },  // 上海／長三角
      { lat: 22.3, lon: 114.2, dist: 250 },  // 香港／珠三角／南海北
      { lat: 35.5, lon: 138.0, dist: 250 },  // 日本本州／東京
      { lat: 36.2, lon: 127.5, dist: 250 },  // 南韓／黃海
      { lat: 15.0, lon: 121.0, dist: 250 },  // 菲律賓／呂宋
    ],
  },
};

/**
 * 國家代碼中英文名稱
 */
const COUNTRIES = {
  TW: { name: '台灣', en: 'Taiwan' },
  US: { name: '美國', en: 'United States' },
  JP: { name: '日本', en: 'Japan' },
  KR: { name: '南韓', en: 'South Korea' },
  PH: { name: '菲律賓', en: 'Philippines' },
  CN: { name: '中國大陸', en: 'China' },
  HK: { name: '香港', en: 'Hong Kong' },
  MO: { name: '澳門', en: 'Macau' },
  RU: { name: '俄羅斯', en: 'Russia' },
  KP: { name: '北韓', en: 'North Korea' },
  AU: { name: '澳洲', en: 'Australia' },
  GB: { name: '英國', en: 'United Kingdom' },
  CA: { name: '加拿大', en: 'Canada' },
  FR: { name: '法國', en: 'France' },
  DE: { name: '德國', en: 'Germany' },
  SG: { name: '新加坡', en: 'Singapore' },
  MY: { name: '馬來西亞', en: 'Malaysia' },
  VN: { name: '越南', en: 'Vietnam' },
  TH: { name: '泰國', en: 'Thailand' },
  ID: { name: '印尼', en: 'Indonesia' },
  IN: { name: '印度', en: 'India' },
  NZ: { name: '紐西蘭', en: 'New Zealand' },
  PA: { name: '巴拿馬', en: 'Panama' },
  LR: { name: '賴比瑞亞', en: 'Liberia' },
  MH: { name: '馬紹爾群島', en: 'Marshall Islands' },
  BS: { name: '巴哈馬', en: 'Bahamas' },
  NO: { name: '挪威', en: 'Norway' },
  NL: { name: '荷蘭', en: 'Netherlands' },
  ZZ: { name: '不明', en: 'Unknown' },
};

/**
 * ICAO 24-bit Hex 區段對應國籍（依據 ICAO Annex 10 分配表）
 */
const ICAO_HEX_RANGES = [
  [0x899000, 0x8993ff, 'TW'],
  [0x780000, 0x7bffff, 'CN'],
  [0xa00000, 0xafffff, 'US'],
  [0x840000, 0x87ffff, 'JP'],
  [0x718000, 0x71ffff, 'KR'],
  [0x720000, 0x727fff, 'KP'],
  [0x758000, 0x75ffff, 'PH'],
  [0x100000, 0x1fffff, 'RU'],
  [0x7c0000, 0x7fffff, 'AU'],
  [0x400000, 0x43ffff, 'GB'],
  [0xc00000, 0xc3ffff, 'CA'],
  [0x380000, 0x3bffff, 'FR'],
  [0x3c0000, 0x3fffff, 'DE'],
  [0x768000, 0x76ffff, 'SG'],
  [0x750000, 0x757fff, 'MY'],
  [0x888000, 0x88ffff, 'VN'],
  [0x880000, 0x887fff, 'TH'],
  [0x8a0000, 0x8a7fff, 'ID'],
  [0x800000, 0x83ffff, 'IN'],
  [0xc80000, 0xc87fff, 'NZ'],
  [0x480000, 0x487fff, 'NL'],
  [0x478000, 0x47ffff, 'NO'],
];

/**
 * 船舶 MMSI 前三碼 MID（Maritime Identification Digits）對應船籍國
 */
const MMSI_MID_MAP = {
  '416': 'TW',
  '412': 'CN',
  '413': 'CN',
  '414': 'CN',
  '477': 'HK',
  '453': 'MO',
  '431': 'JP',
  '432': 'JP',
  '440': 'KR',
  '441': 'KR',
  '445': 'KP',
  '548': 'PH',
  '303': 'US',
  '338': 'US',
  '366': 'US',
  '367': 'US',
  '368': 'US',
  '369': 'US',
  '273': 'RU',
  '503': 'AU',
  '232': 'GB',
  '233': 'GB',
  '234': 'GB',
  '235': 'GB',
  '316': 'CA',
  '226': 'FR',
  '227': 'FR',
  '228': 'FR',
  '211': 'DE',
  '218': 'DE',
  '563': 'SG',
  '564': 'SG',
  '565': 'SG',
  '566': 'SG',
  '533': 'MY',
  '574': 'VN',
  '567': 'TH',
  '525': 'ID',
  '419': 'IN',
  '512': 'NZ',
  '351': 'PA',
  '352': 'PA',
  '353': 'PA',
  '354': 'PA',
  '355': 'PA',
  '356': 'PA',
  '357': 'PA',
  '370': 'PA',
  '371': 'PA',
  '372': 'PA',
  '373': 'PA',
  '374': 'PA',
  '636': 'LR',
  '637': 'LR',
  '538': 'MH',
  '308': 'BS',
  '309': 'BS',
  '311': 'BS',
  '257': 'NO',
  '258': 'NO',
  '259': 'NO',
  '244': 'NL',
  '245': 'NL',
  '246': 'NL',
};

/**
 * 常見軍用呼號前綴與機型關鍵字（輔助判斷，搭配 ADS-B dbFlags）
 */
const MIL_CALLSIGN_PREFIXES = [
  'RCH', 'CNV', 'NAVY', 'USAF', 'AF', 'SAM', 'EXEC', 'SPAR', 'PAT', 'KING', 'JOLLY',
  'FORTE', 'LAGR', 'NCHO', 'HOMER', 'JAKE', 'DUKE', 'VIPER', 'HAWK', 'COBRA',
  'JASDF', 'JMSDF', 'JCG', 'ROKAF', 'ROCAF', 'PAF', 'RAAF', 'ASY', 'CFC', 'RRR',
  'PLAAF', 'PLAN', 'CG', 'CCG', 'CGA',
];

const MIL_AIRCRAFT_TYPES = new Set([
  'C17', 'C130', 'C30J', 'C5M', 'C5', 'K35R', 'KC10', 'K35E', 'KC46', 'A330M',
  'P8', 'P3', 'E3TF', 'E3CF', 'E2', 'E6', 'E8', 'R135', 'U2', 'RQ4', 'MQ9',
  'F16', 'F15', 'F18', 'F18S', 'F22', 'F35', 'F5', 'F2', 'M2000', 'J10', 'J11', 'J16', 'J20',
  'SU27', 'SU30', 'SU35', 'H6', 'Y8', 'Y9', 'Y20', 'KJ500', 'KJ200',
  'V22', 'H60', 'S70', 'CH47', 'AH64', 'UH60', 'SH60', 'C2', 'C295', 'T6', 'T38', 'T50', 'AT3', 'AJT',
  'A400', 'IL76', 'TU95', 'B52', 'B1', 'B2', 'GLF5M', 'C40', 'C32', 'C37',
]);

function inferCountryFromHex(hex, registration) {
  const reg = (registration || '').toUpperCase().trim();
  // 細分香港/澳門民航註冊號（皆位於 780000-7BFFFF 內）
  if (/^B-[HKL]/.test(reg)) return 'HK';
  if (/^B-M/.test(reg)) return 'MO';
  // 台灣民航/軍機註冊號通常為 B-1xxxx ~ B-9xxxx 或數字編號（配合 Hex）
  if (hex) {
    const clean = String(hex).replace(/^~/, '').trim();
    const val = parseInt(clean, 16);
    if (!Number.isNaN(val)) {
      for (const [start, end, code] of ICAO_HEX_RANGES) {
        if (val >= start && val <= end) {
          return code;
        }
      }
    }
  }
  if (/^JA\d/.test(reg)) return 'JP';
  if (/^HL\d/.test(reg)) return 'KR';
  if (/^RP-/.test(reg)) return 'PH';
  if (/^N\d/.test(reg)) return 'US';
  return 'ZZ';
}

function inferCountryFromMmsi(mmsi, vesselName = '') {
  const str = String(mmsi || '').trim();
  if (str.length >= 9) {
    const mid = str.slice(0, 3);
    if (MMSI_MID_MAP[mid]) return MMSI_MID_MAP[mid];
  }
  const name = String(vesselName || '').toUpperCase();
  if (/(CHINACOASTGUARD|CHINA\s*COAST\s*GUARD|CCG\b|HAIXUN|HAIJING|PLAN\b|ZHONGGUO)/.test(name)) return 'CN';
  if (/\b(ROCS|CGA|CG\d{3,4}|PP-\d+)\b/.test(name)) return 'TW';
  if (/\b(USS|USNS|USCGC)\b/.test(name)) return 'US';
  if (/\b(JS|JCG|PLH\d+)\b/.test(name)) return 'JP';
  if (/\b(ROKS|KCG)\b/.test(name)) return 'KR';
  if (/\b(BRP|PCG)\b/.test(name)) return 'PH';
  return 'ZZ';
}

function isMilitaryAircraft(ac) {
  // dbFlags bit 0 (1) 在 readsb / adsb.lol / adsb.fi 代表軍用航空器
  if (typeof ac.dbFlags === 'number' && (ac.dbFlags & 1) === 1) {
    return true;
  }
  if (ac._isMil === true) return true;

  const type = (ac.t || ac.type || '').toUpperCase().trim();
  if (type && MIL_AIRCRAFT_TYPES.has(type)) return true;

  const callsign = (ac.flight || '').toUpperCase().trim();
  if (callsign) {
    for (const prefix of MIL_CALLSIGN_PREFIXES) {
      if (callsign.startsWith(prefix) && /^\d/.test(callsign.slice(prefix.length))) {
        return true;
      }
    }
  }
  return false;
}

function isNavalVessel(ship) {
  if (ship._isMil === true) return true;
  const st = Number(ship.shipType);
  // AIS ShipType: 35 = Military ops, 55 = Law Enforcement / Coast Guard
  if (st === 35 || st === 55) return true;
  const name = (ship.name || '').toUpperCase();
  if (
    /\b(USS|USNS|USCGC|ROCS|JS|JCG|ROKS|BRP|HMAS|HMS|HMCS|PLAN|CCG|CGA|CG-\d|CG\d{3,4}|NAVY|WARSHIP|DESTROYER|FRIGATE|CORVETTE|PATROL|COAST\s*GUARD)\b/.test(name) ||
    /(CHINACOASTGUARD|HAIJING|HAIXUN|軍艦|巡防艦|驅逐艦|海巡|海警|護衛艦)/.test(name)
  ) {
    return true;
  }
  return false;
}

function inBounds(lat, lon, bounds) {
  return (
    typeof lat === 'number' &&
    typeof lon === 'number' &&
    lat >= bounds.minLat &&
    lat <= bounds.maxLat &&
    lon >= bounds.minLon &&
    lon <= bounds.maxLon
  );
}

module.exports = {
  REGIONS,
  COUNTRIES,
  inferCountryFromHex,
  inferCountryFromMmsi,
  isMilitaryAircraft,
  isNavalVessel,
  inBounds,
};
