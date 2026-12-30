'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { REGIONS, COUNTRIES } = require('./src/classifier');
const { getAircraftByRegion, getAdsbHealth } = require('./src/adsb');
const { AisManager } = require('./src/ais');
const { lookupAircraftPhoto, lookupVesselPhoto } = require('./src/photos');

// 讀取可選的 .env 或 .env.local
function loadEnvFile(filename) {
  const filePath = path.join(__dirname, filename);
  if (!fs.existsSync(filePath)) return;
  const lines = fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim();
    const val = trimmed.slice(eqIdx + 1).trim().replace(/^["']|["']$/g, '');
    if (key && !(key in process.env)) {
      process.env[key] = val;
    }
  }
}

loadEnvFile('.env');
loadEnvFile('.env.local');

// 防止 Node 22 fetch/SSE 上游串流偶發斷線例外導致服務重啟 (502)
process.on('unhandledRejection', (err) => {
  console.error('[UnhandledRejection]', err && err.message ? err.message : err);
});
process.on('uncaughtException', (err) => {
  console.error('[UncaughtException]', err && err.message ? err.message : err);
});

const PORT = Number(process.env.PORT) || 3880;
const PUBLIC_DIR = path.join(__dirname, 'public');
const aisManager = new AisManager();

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 100000) {
        reject(new Error('Payload too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on('error', reject);
  });
}

function serveStatic(req, res, pathname) {
  let relPath = pathname === '/' ? '/index.html' : pathname;
  try {
    relPath = decodeURIComponent(relPath);
  } catch (_) {
    res.writeHead(400);
    return res.end('Bad Request');
  }
  const fullPath = path.normalize(path.join(PUBLIC_DIR, relPath));
  if (!fullPath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }

  fs.stat(fullPath, (err, stats) => {
    if (err || !stats.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Not Found');
    }
    const ext = path.extname(fullPath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=60',
    });
    fs.createReadStream(fullPath).pipe(res);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;

  try {
    if (req.method === 'OPTIONS' && pathname.startsWith('/api/')) {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
      });
      return res.end();
    }

    if (pathname === '/api/status' && req.method === 'GET') {
      return sendJson(res, 200, {
        ok: true,
        version: '1.6-mil-priority',
        serverTime: new Date().toISOString(),
        regions: REGIONS,
        countries: COUNTRIES,
        adsb: getAdsbHealth(),
        ais: aisManager.getStatus(),
      });
    }

    if (pathname === '/api/tracks' && req.method === 'GET') {
      const region = url.searchParams.get('region') || 'taiwan';

      const [airRes, seaRes] = await Promise.all([
        getAircraftByRegion(region),
        Promise.resolve(aisManager.getVesselsByRegion(region)),
      ]);

      return sendJson(res, 200, {
        region: REGIONS[region] ? region : 'taiwan',
        updatedAt: new Date().toISOString(),
        meta: {
          air: airRes.meta,
          sea: seaRes.meta,
        },
        aircraft: airRes.items,
        vessels: seaRes.items,
      });
    }

    if (pathname === '/api/photo' && req.method === 'GET') {
      const domain = url.searchParams.get('domain');
      if (domain === 'air') {
        const hex = url.searchParams.get('hex') || '';
        const reg = url.searchParams.get('reg') || '';
        const photo = await lookupAircraftPhoto(hex, reg);
        return sendJson(res, 200, photo);
      }
      if (domain === 'sea') {
        const mmsi = url.searchParams.get('mmsi') || '';
        const photo = await lookupVesselPhoto(mmsi);
        return sendJson(res, 200, photo);
      }
      return sendJson(res, 400, { found: false, error: 'Invalid domain' });
    }

    if (pathname === '/api/config/ais-key' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const apiKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : '';
      const persist = body.persist === true;
      const status = aisManager.setApiKey(apiKey);

      if (persist) {
        const envPath = path.join(__dirname, '.env.local');
        fs.writeFileSync(
          envPath,
          `# 由網頁介面儲存的本機 Open Waters AIS Token\nOPENWATERS_API_KEY=${apiKey}\n`,
          'utf8'
        );
      }

      return sendJson(res, 200, { ok: true, ais: status });
    }

    return serveStatic(req, res, pathname);
  } catch (err) {
    console.error('[API Error]', pathname, err);
    return sendJson(res, 500, { ok: false, error: err.message || 'Internal Server Error' });
  }
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`========================================================`);
  console.log(`  東亞航行動態監控系統 (East Asia Air & Sea Monitor)`);
  console.log(`  本機網址: http://localhost:${PORT}`);
  console.log(`  AIS 狀態: ${aisManager.getStatus().status}`);
  console.log(`========================================================`);
});
