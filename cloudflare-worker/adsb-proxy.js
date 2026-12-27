/**
 * 選用：Cloudflare Worker 免費 ADS-B CORS 代理（單檔部署即可讓 GitHub Pages 手機端也取得即時 ADS-B 軍機＋民航）
 * 部署方式：
 * 1. 登入 Cloudflare Dashboard -> Workers & Pages -> Create Worker
 * 2. 貼上此檔案內容並 Deploy，取得 https://xxxx.workers.dev
 * 3. 在 GitHub Pages 網頁右上角「IFF / 設定 -> API 與資料來源」貼上該網址即可
 */
export default {
  async fetch(request) {
    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }
    const url = new URL(request.url);
    if (url.pathname === '/api/tracks') {
      const region = url.searchParams.get('region') || 'taiwan';
      const queries = {
        north_tw: [{ lat: 25.05, lon: 121.55, dist: 140 }],
        taiwan: [{ lat: 23.7, lon: 120.95, dist: 250 }],
        east_asia: [
          { lat: 23.7, lon: 121.0, dist: 250 },
          { lat: 26.5, lon: 127.8, dist: 250 },
          { lat: 35.5, lon: 138.0, dist: 250 },
          { lat: 36.2, lon: 127.5, dist: 250 },
          { lat: 15.0, lon: 121.0, dist: 250 },
        ],
      };
      const qs = queries[region] || queries.taiwan;
      const [milRes, ...pts] = await Promise.all([
        fetch('https://api.adsb.lol/v2/mil').then((r) => (r.ok ? r.json() : { ac: [] })).catch(() => ({ ac: [] })),
        ...qs.map((q) =>
          fetch(`https://api.adsb.lol/v2/lat/${q.lat}/lon/${q.lon}/dist/${q.dist}`)
            .then((r) => (r.ok ? r.json() : { ac: [] }))
            .catch(() => ({ ac: [] }))
        ),
      ]);
      const byHex = new Map();
      const pushAc = (ac, forceMil) => {
        if (typeof ac.lat !== 'number' || typeof ac.lon !== 'number' || !ac.hex) return;
        const hex = String(ac.hex).toUpperCase();
        const isMil = forceMil || (typeof ac.dbFlags === 'number' && (ac.dbFlags & 1) === 1);
        const prev = byHex.get(hex);
        const finalMil = (prev && prev.isMilitary) || isMil;
        byHex.set(hex, {
          id: `air_${hex}`,
          domain: 'air',
          category: finalMil ? 'mil_air' : 'civ_air',
          isMilitary: finalMil,
          callsign: (ac.flight || ac.r || hex).trim(),
          name: ac.desc || ac.t || (finalMil ? '軍用航空器' : '民航飛行器'),
          hex,
          registration: ac.r || null,
          aircraftType: ac.t || null,
          country: 'ZZ',
          countryName: '依前端推估',
          lat: Number(ac.lat.toFixed(5)),
          lon: Number(ac.lon.toFixed(5)),
          altFt: typeof ac.alt_baro === 'number' ? ac.alt_baro : null,
          speedKt: typeof ac.gs === 'number' ? Math.round(ac.gs) : null,
          heading: typeof ac.track === 'number' ? Math.round(ac.track) : 0,
          squawk: ac.squawk || null,
          source: 'live',
          provider: 'adsb.lol (Worker)',
        });
      };
      (milRes.ac || []).forEach((a) => pushAc(a, true));
      pts.forEach((p) => (p.ac || []).forEach((a) => pushAc(a, false)));
      return new Response(
        JSON.stringify({
          region,
          updatedAt: new Date().toISOString(),
          meta: {
            air: { mode: 'live', provider: 'adsb.lol (Worker)', updatedAt: new Date().toISOString() },
            sea: { mode: 'empty', provider: 'none' },
          },
          aircraft: Array.from(byHex.values()),
          vessels: [],
        }),
        { headers: { 'Content-Type': 'application/json; charset=utf-8', ...corsHeaders() } }
      );
    }
    return new Response('OK', { headers: corsHeaders() });
  },
};

function corsHeaders() {
  return {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  };
}
