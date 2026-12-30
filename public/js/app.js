(function () {
  'use strict';

  const REGIONS = {
    north_tw: {
      id: 'north_tw',
      name: '北台灣',
      center: [25.05, 121.55],
      zoom: 9,
      mobileZoom: 8,
      bounds: [
        [24.0, 119.6],
        [26.4, 123.2],
      ],
    },
    taiwan: {
      id: 'taiwan',
      name: '整個台灣',
      center: [23.7, 120.95],
      zoom: 7,
      mobileZoom: 6,
      bounds: [
        [20.5, 117.2],
        [26.8, 124.8],
      ],
    },
    east_asia: {
      id: 'east_asia',
      name: '東亞地區',
      center: [27.5, 123.0],
      zoom: 5,
      mobileZoom: 4,
      bounds: [
        [5.0, 100.0],
        [47.0, 148.0],
      ],
    },
  };

  function getRegionZoom(regionCfg) {
    return window.innerWidth <= 640 && regionCfg.mobileZoom ? regionCfg.mobileZoom : regionCfg.zoom;
  }

  // 全部採用免 API Key、無浮水印的公開圖磚來源
  const BASEMAPS = {
    dark: {
      layers: [
        {
          url: 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}',
          options: { attribution: 'Tiles &copy; Esri', maxZoom: 16 },
        },
        {
          url: 'https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}',
          options: { attribution: '', maxZoom: 16, opacity: 0.85 },
        },
      ],
    },
    satellite: {
      layers: [
        {
          url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
          options: { attribution: 'Tiles &copy; Esri', maxZoom: 18 },
        },
        {
          url: 'https://server.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}',
          options: { attribution: '', maxZoom: 18, opacity: 0.85 },
        },
      ],
    },
    light: {
      layers: [
        {
          url: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
          options: { attribution: '&copy; OpenStreetMap contributors', maxZoom: 18 },
        },
      ],
    },
  };

  const SETTINGS_KEY = 'ea_monitor_app_settings_v1';

  const state = {
    region: 'taiwan',
    basemap: 'dark',
    layers: { mil_air: true, mil_sea: true, civ_air: true, civ_sea: true },
    iffFilter: { own: true, allied: true, hostile: true, neutral: true, unknown: true },
    showLabels: true,
    showRings: true,
    showBounds: false,
    refreshMs: 15000,
    listFilter: 'mil', // mil | hostile | all
    searchQuery: '',
    proxyUrl: '',
    backendAvailable: null, // null -> auto-detect
    iffConfig: window.IffEngine.loadConfig(),
    rawTracks: [],
    classifiedTracks: [],
    selectedId: null,
    meta: null,
  };

  const clientPhotoCache = new Map();
  let photoFetchSeq = 0;
  let tracksFetchSeq = 0;

  // 載入已儲存偏好
  function loadAppSettings() {
    try {
      const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
      if (typeof saved.proxyUrl === 'string') state.proxyUrl = saved.proxyUrl.trim();
      if (typeof saved.refreshMs === 'number') state.refreshMs = saved.refreshMs;
    } catch (_) {}
  }

  function saveAppSettings() {
    try {
      localStorage.setItem(
        SETTINGS_KEY,
        JSON.stringify({
          proxyUrl: state.proxyUrl,
          refreshMs: state.refreshMs,
        })
      );
    } catch (_) {}
  }

  loadAppSettings();

  // ==================== 初始化地圖 ====================
  const map = L.map('map', {
    center: REGIONS.taiwan.center,
    zoom: getRegionZoom(REGIONS.taiwan),
    zoomControl: false,
    preferCanvas: true,
    minZoom: 3,
    maxZoom: 16,
  });

  L.control.zoom({ position: 'topright' }).addTo(map);

  function createBasemapGroup(key) {
    const cfg = BASEMAPS[key] || BASEMAPS.dark;
    return L.layerGroup(cfg.layers.map((l) => L.tileLayer(l.url, l.options)));
  }

  let activeTileLayer = createBasemapGroup('dark').addTo(map);
  const markerLayer = L.layerGroup().addTo(map);
  const overlayLayer = L.layerGroup().addTo(map);
  const vectorLayer = L.layerGroup().addTo(map);
  const markerMap = new Map();

  // 繪製參考距離環與區域框
  function renderOverlays() {
    overlayLayer.clearLayers();

    if (state.showRings) {
      // 以台北為中心繪製 100 / 250 / 500 海浬（NM）距離參考環
      const taipei = [25.033, 121.565];
      const ringsNm = [100, 250, 500];
      ringsNm.forEach((nm) => {
        const meters = nm * 1852;
        L.circle(taipei, {
          radius: meters,
          color: '#38bdf8',
          weight: 1,
          opacity: 0.25,
          dashArray: '4 6',
          fill: false,
          interactive: false,
        }).addTo(overlayLayer);

        // 在正北方放海浬標示
        const dLat = (nm / 60);
        L.marker([taipei[0] + dLat, taipei[1]], {
          interactive: false,
          icon: L.divIcon({
            className: 'ring-label-icon',
            html: `<span style="font-family:var(--font-mono);font-size:10px;color:#38bdf8;opacity:0.65;background:rgba(7,12,20,0.65);padding:1px 4px;border-radius:3px;">${nm} NM</span>`,
            iconSize: [50, 16],
            iconAnchor: [25, 8],
          }),
        }).addTo(overlayLayer);
      });
    }

    if (state.showBounds) {
      const r = REGIONS[state.region];
      if (r) {
        L.rectangle(r.bounds, {
          color: '#00d4c8',
          weight: 1.5,
          opacity: 0.55,
          dashArray: '8 6',
          fill: false,
          interactive: false,
        }).addTo(overlayLayer);
      }
    }
  }

  renderOverlays();

  // 座標 HUD
  const hudCoords = document.getElementById('hudCoords');
  map.on('mousemove', (e) => {
    if (!hudCoords) return;
    const lat = e.latlng.lat.toFixed(3);
    const lon = e.latlng.lng.toFixed(3);
    hudCoords.textContent = `${lat}°N, ${lon}°E  |  Z${map.getZoom()}`;
  });
  map.on('zoomend', () => {
    renderMarkers();
  });

  // 即時台北時鐘
  const clockEl = document.getElementById('clockLocal');
  function updateClock() {
    if (!clockEl) return;
    const now = new Date();
    const tpe = new Intl.DateTimeFormat('zh-TW', {
      timeZone: 'Asia/Taipei',
      hour12: false,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).format(now);
    clockEl.textContent = tpe;
  }
  updateClock();
  setInterval(updateClock, 1000);

  // ==================== 資料取得（雙模式：後端代理 / GitHub Pages 靜態） ====================
  function getApiBase() {
    if (state.proxyUrl) {
      return state.proxyUrl.replace(/\/+$/, '');
    }
    return '';
  }

  async function fetchTracks() {
    const mySeq = ++tracksFetchSeq;
    const refreshBtn = document.getElementById('btnRefresh');
    refreshBtn.classList.add('spinning');

    const base = getApiBase();
    const apiUrl = `${base}/api/tracks?region=${encodeURIComponent(state.region)}`;

    let data = null;
    try {
      if (state.backendAvailable !== false || state.proxyUrl) {
        const res = await fetch(apiUrl, { cache: 'no-store' });
        const contentType = res.headers.get('content-type') || '';
        if (res.ok && contentType.includes('application/json')) {
          data = await res.json();
          state.backendAvailable = true;
        } else {
          state.backendAvailable = false;
        }
      }
    } catch (_) {
      state.backendAvailable = false;
    }

    if (mySeq !== tracksFetchSeq) return;

    if (!data) {
      data = await window.StaticDataProvider.fetchTracksStatic(state.region);
    }

    if (mySeq !== tracksFetchSeq) return;

    state.rawTracks = [...(data.aircraft || []), ...(data.vessels || [])];
    state.meta = data.meta || null;
    reclassifyAndRender();
    updateStatusBadges();

    setTimeout(() => refreshBtn.classList.remove('spinning'), 300);
  }

  function updateStatusBadges() {
    const airBadge = document.getElementById('airSourceBadge');
    const seaBadge = document.getElementById('seaSourceBadge');
    const lastText = document.getElementById('lastUpdateText');
    const pulse = document.getElementById('livePulse');

    const airMeta = state.meta && state.meta.air;
    const seaMeta = state.meta && state.meta.sea;

    if (airMeta) {
      if (airMeta.mode === 'live') {
        airBadge.textContent = `即時 · ${airMeta.provider}`;
        airBadge.className = 'badge badge-live';
        pulse.classList.remove('warn');
      } else {
        airBadge.textContent = airMeta.provider || '暫時無訊號';
        airBadge.className = 'badge badge-muted';
        pulse.classList.add('warn');
      }
    }

    if (seaMeta) {
      if (seaMeta.mode === 'live') {
        seaBadge.textContent = '即時 · Open Waters';
        seaBadge.className = 'badge badge-live';
      } else {
        seaBadge.textContent = '連線同步中...';
        seaBadge.className = 'badge badge-muted';
      }
    }

    const nowStr = new Date().toLocaleTimeString('zh-TW', { hour12: false });
    const modeLabel = state.backendAvailable ? '即時後端模式' : '純靜態模式（僅船舶）';
    lastText.textContent = `更新時間 ${nowStr} · ${modeLabel}`;
  }

  // ==================== 分類、篩選與渲染 ====================
  function reclassifyAndRender() {
    state.classifiedTracks = state.rawTracks.map((t) => {
      const res = window.IffEngine.classifyTrack(t, state.iffConfig);
      return {
        ...t,
        iff: res.iff,
        iffReason: res.reason,
        iffOverridden: res.isOverridden,
      };
    });

    updateCounters();
    updateMilQuickJump();
    renderMarkers();
    renderTargetList();
    refreshInspectorIfSelected();
  }

  function updateMilQuickJump() {
    const fab = document.getElementById('btnMilQuickJump');
    const dot = document.getElementById('milFabDot');
    const txt = document.getElementById('milFabText');
    const listEl = document.getElementById('milJumpList');
    if (!fab || !dot || !txt || !listEl) return;

    const mils = state.classifiedTracks.filter((t) => t.isMilitary);
    const milAir = mils.filter((t) => t.domain === 'air').length;
    const milSea = mils.filter((t) => t.domain === 'sea').length;
    const hasHostile = mils.some((t) => t.iff === 'hostile');

    txt.textContent = `軍機 ${milAir} · 軍艦 ${milSea}`;
    fab.classList.toggle('has-hostile', hasHostile);
    dot.className = 'mil-fab-dot' + (hasHostile ? ' hostile' : mils.length > 0 ? ' active' : '');

    const iffOrder = { hostile: 0, own: 1, allied: 2, unknown: 3, neutral: 4 };
    const sorted = [...mils].sort((a, b) => {
      const d = (iffOrder[a.iff] ?? 9) - (iffOrder[b.iff] ?? 9);
      if (d !== 0) return d;
      if (a.domain !== b.domain) return a.domain === 'air' ? -1 : 1;
      return String(a.callsign || '').localeCompare(String(b.callsign || ''));
    });

    if (sorted.length === 0) {
      listEl.innerHTML = `<div class="empty-list">目前區域無開啟 ADS-B / AIS 之軍用目標<br/><small>可切換至「東亞地區」擴大搜尋範圍</small></div>`;
      return;
    }

    listEl.innerHTML = sorted
      .map((t) => {
        const iffMeta = window.IffEngine.IFF_META[t.iff] || window.IffEngine.IFF_META.unknown;
        const typeStr = t.domain === 'air' ? `軍機 ${t.aircraftType || ''}`.trim() : '軍艦／海巡';
        const metric =
          t.domain === 'air'
            ? (t.altFt != null ? `${t.altFt.toLocaleString()} ft` : '—')
            : (t.speedKt != null ? `${t.speedKt} kt` : '—');
        return `
          <div class="target-row" data-jumpid="${window.TacticalIcons.escapeHtml(t.id)}">
            <span class="iff-dot" style="background:${iffMeta.color};box-shadow:0 0 6px ${iffMeta.color};"></span>
            <div class="target-row-main">
              <div class="target-row-title">${window.TacticalIcons.escapeHtml(t.callsign || t.name)}</div>
              <div class="target-row-sub">${window.TacticalIcons.escapeHtml(typeStr)} · ${window.TacticalIcons.escapeHtml(t.countryName || t.country)} (${iffMeta.label})</div>
            </div>
            <div class="target-row-right">${metric}</div>
          </div>`;
      })
      .join('');

    listEl.querySelectorAll('[data-jumpid]').forEach((row) => {
      row.addEventListener('click', () => {
        const id = row.getAttribute('data-jumpid');
        const track = state.classifiedTracks.find((x) => x.id === id);
        if (!track) return;
        // 確保對應圖層與 IFF 篩選已開啟，讓目標必定顯示在地圖上
        if (!state.layers[track.category]) {
          state.layers[track.category] = true;
          syncLayerButtons();
        }
        if (!state.iffFilter[track.iff]) {
          state.iffFilter[track.iff] = true;
          document.querySelectorAll('.iff-chip').forEach((c) => {
            if (c.getAttribute('data-iff') === track.iff) c.classList.add('active');
          });
        }
        document.getElementById('milJumpPanel').classList.add('hidden');
        selectTrack(id, true);
      });
    });
  }

  function getVisibleTracks() {
    return state.classifiedTracks.filter(
      (t) => state.layers[t.category] && state.iffFilter[t.iff]
    );
  }

  function updateCounters() {
    const layerCounts = { mil_air: 0, mil_sea: 0, civ_air: 0, civ_sea: 0 };
    const iffCounts = { own: 0, allied: 0, hostile: 0, neutral: 0, unknown: 0 };

    for (const t of state.classifiedTracks) {
      if (layerCounts[t.category] !== undefined) layerCounts[t.category]++;
      if (state.layers[t.category] && iffCounts[t.iff] !== undefined) {
        iffCounts[t.iff]++;
      }
    }

    Object.entries(layerCounts).forEach(([k, v]) => {
      const el = document.getElementById(`cnt_${k}`);
      if (el) el.textContent = v;
    });

    Object.entries(iffCounts).forEach(([k, v]) => {
      const el = document.getElementById(`cnt_iff_${k}`);
      if (el) el.textContent = v;
    });
  }

  function renderMarkers() {
    const visible = getVisibleTracks();
    const zoom = map.getZoom();
    const visibleIds = new Set();

    document.getElementById('visibleTotalBadge').textContent = visible.length;

    for (const track of visible) {
      visibleIds.add(track.id);
      const iffMeta = window.IffEngine.IFF_META[track.iff] || window.IffEngine.IFF_META.unknown;
      const selected = track.id === state.selectedId;
      // 民航與商船在高縮放時才顯示文字標籤避免大範圍重疊；軍機與軍艦則依開關隨時顯示
      const showLabel = state.showLabels && (track.isMilitary || selected || zoom >= 9);
      const icon = window.TacticalIcons.createTacticalIcon(track, iffMeta, { showLabel, selected });

      let marker = markerMap.get(track.id);
      if (marker) {
        marker.setLatLng([track.lat, track.lon]);
        marker.setIcon(icon);
        marker.setZIndexOffset(selected ? 1200 : track.isMilitary ? 600 : 100);
        marker._trackData = track;
      } else {
        marker = L.marker([track.lat, track.lon], {
          icon,
          zIndexOffset: selected ? 1200 : track.isMilitary ? 600 : 100,
        });
        marker._trackData = track;
        marker.on('click', () => selectTrack(marker._trackData.id));
        marker.addTo(markerLayer);
        markerMap.set(track.id, marker);
      }
    }

    // 移除已不在可視清單的標記
    for (const [id, marker] of markerMap.entries()) {
      if (!visibleIds.has(id)) {
        markerLayer.removeLayer(marker);
        markerMap.delete(id);
      }
    }
  }

  function renderTargetList() {
    const listEl = document.getElementById('targetList');
    const q = state.searchQuery.trim().toUpperCase();
    let items = getVisibleTracks();

    if (state.listFilter === 'mil') {
      items = items.filter((t) => t.isMilitary);
    } else if (state.listFilter === 'hostile') {
      items = items.filter((t) => t.iff === 'hostile');
    }

    if (q) {
      items = items.filter((t) => {
        const hay = `${t.callsign || ''} ${t.name || ''} ${t.hex || ''} ${t.mmsi || ''} ${t.country || ''} ${t.countryName || ''} ${t.aircraftType || ''}`.toUpperCase();
        return hay.includes(q);
      });
    }

    // 排序：關注敵方軍用 > 我方軍用 > 友方軍用 > 其他軍用 > 民用
    const iffOrder = { hostile: 0, own: 1, allied: 2, unknown: 3, neutral: 4 };
    items.sort((a, b) => {
      if (a.isMilitary !== b.isMilitary) return a.isMilitary ? -1 : 1;
      const diff = (iffOrder[a.iff] ?? 9) - (iffOrder[b.iff] ?? 9);
      if (diff !== 0) return diff;
      return String(a.callsign || '').localeCompare(String(b.callsign || ''));
    });

    if (items.length === 0) {
      listEl.innerHTML = `<div class="empty-list">目前篩選條件下無相符目標</div>`;
      return;
    }

    const slice = items.slice(0, 80);
    listEl.innerHTML = slice
      .map((t) => {
        const iffMeta = window.IffEngine.IFF_META[t.iff] || window.IffEngine.IFF_META.unknown;
        const catTag =
          t.category === 'mil_air'
            ? '軍機'
            : t.category === 'mil_sea'
              ? '軍艦'
              : t.category === 'civ_air'
                ? '民航'
                : '船艦';
        const metric =
          t.domain === 'air'
            ? `${t.altFt != null ? t.altFt.toLocaleString() + ' ft' : '—'}`
            : `${t.speedKt != null ? t.speedKt + ' kt' : '—'}`;
        return `
          <div class="target-row" data-id="${window.TacticalIcons.escapeHtml(t.id)}">
            <span class="iff-dot" style="background:${iffMeta.color};box-shadow:0 0 6px ${iffMeta.color};"></span>
            <div class="target-row-main">
              <div class="target-row-title">${window.TacticalIcons.escapeHtml(t.callsign || t.name)}</div>
              <div class="target-row-sub">${catTag} · ${window.TacticalIcons.escapeHtml(t.countryName || t.country)}</div>
            </div>
            <div class="target-row-right">${metric}</div>
          </div>`;
      })
      .join('');

    listEl.querySelectorAll('.target-row').forEach((row) => {
      row.addEventListener('click', () => {
        const id = row.getAttribute('data-id');
        selectTrack(id, true);
        closeMobileDrawer();
      });
    });
  }

  // ==================== 目標詳細情資卡 ====================
  function drawHeadingVector(track, color) {
    vectorLayer.clearLayers();
    if (!track || typeof track.heading !== 'number') return;
    const rad = (track.heading * Math.PI) / 180;
    const distDeg = track.domain === 'air' ? 0.55 : 0.25;
    const endLat = track.lat + Math.cos(rad) * distDeg;
    const endLon = track.lon + (Math.sin(rad) * distDeg) / Math.max(0.3, Math.cos((track.lat * Math.PI) / 180));

    L.polyline(
      [
        [track.lat, track.lon],
        [endLat, endLon],
      ],
      {
        color,
        weight: 2,
        opacity: 0.75,
        dashArray: '5 5',
        interactive: false,
      }
    ).addTo(vectorLayer);
  }

  function selectTrack(id, flyTo = false) {
    const isNewTarget = state.selectedId !== id;
    state.selectedId = id;
    const track = state.classifiedTracks.find((t) => t.id === id);
    if (!track) return;

    if (flyTo) {
      map.flyTo([track.lat, track.lon], Math.max(map.getZoom(), 8), { duration: 0.65 });
    }
    renderMarkers();
    showInspector(track, isNewTarget);
  }

  function refreshInspectorIfSelected() {
    if (!state.selectedId) return;
    const track = state.classifiedTracks.find((t) => t.id === state.selectedId);
    if (track) {
      showInspector(track, false);
    } else {
      closeInspector();
    }
  }

  function openPhotoLightbox(imageUrl, captionHtml) {
    document.getElementById('lightboxImg').src = imageUrl;
    document.getElementById('lightboxCaption').innerHTML = captionHtml;
    document.getElementById('photoLightbox').classList.remove('hidden');
  }

  function closePhotoLightbox() {
    document.getElementById('photoLightbox').classList.add('hidden');
  }

  function renderPhotoResult(track, photo) {
    const box = document.getElementById('insPhotoBox');
    if (!box) return;
    box.classList.remove('hidden');

    if (photo && photo.found && photo.imageUrl) {
      const creditText = photo.photographer
        ? `攝影：${window.TacticalIcons.escapeHtml(photo.photographer)} · ${window.TacticalIcons.escapeHtml(photo.source)}`
        : `來源：${window.TacticalIcons.escapeHtml(photo.source)}`;
      const safeTitle = window.TacticalIcons.escapeHtml(track.callsign || track.name || '');
      const safeLink = photo.link ? window.TacticalIcons.escapeHtml(photo.link) : '';
      const safeImg = window.TacticalIcons.escapeHtml(photo.imageUrl);

      box.innerHTML = `
        <div class="photo-frame" id="insPhotoFrame" title="點擊放大檢視">
          <img src="${safeImg}" alt="${safeTitle}" loading="eager" referrerpolicy="no-referrer" />
          <span class="photo-zoom-hint">點擊放大</span>
        </div>
        <div class="photo-credit">
          <span>${creditText}</span>
          ${safeLink ? `<a href="${safeLink}" target="_blank" rel="noopener noreferrer">原圖頁面 ↗</a>` : ''}
        </div>
      `;

      const frame = document.getElementById('insPhotoFrame');
      const img = frame && frame.querySelector('img');
      if (img) {
        img.onerror = () => {
          box.innerHTML = `<div class="photo-empty"><span>照片載入失敗</span>${safeLink ? `<a href="${safeLink}" target="_blank" rel="noopener noreferrer">前往圖庫查看 ↗</a>` : ''}</div>`;
        };
      }
      if (frame) {
        frame.addEventListener('click', () => {
          const cap = `${safeTitle} — ${creditText}${safeLink ? ` · <a href="${safeLink}" target="_blank" rel="noopener noreferrer">開啟來源 ↗</a>` : ''}`;
          openPhotoLightbox(photo.imageUrl, cap);
        });
      }

      // 若為船舶且 VesselFinder 回傳補充資料（如實際船名、IMO、船長、建造年份），同步更新情資卡副標
      if (track.domain === 'sea' && photo.extra) {
        applyVesselExtraInfo(track, photo.extra);
      }
    } else {
      const searchUrl = photo && photo.searchUrl ? window.TacticalIcons.escapeHtml(photo.searchUrl) : '';
      box.innerHTML = `
        <div class="photo-empty">
          <span>公開圖庫暫無此目標實拍照</span>
          ${searchUrl ? `<a href="${searchUrl}" target="_blank" rel="noopener noreferrer">外部搜尋 ↗</a>` : ''}
        </div>
      `;
    }
  }

  async function loadTrackPhoto(track) {
    const box = document.getElementById('insPhotoBox');
    if (!box) return;

    const key = track.domain === 'air' ? `air:${track.hex || ''}` : `sea:${track.mmsi || ''}`;
    if (clientPhotoCache.has(key)) {
      renderPhotoResult(track, clientPhotoCache.get(key));
      return;
    }

    const mySeq = ++photoFetchSeq;
    box.classList.remove('hidden');
    box.innerHTML = `<div class="photo-loading">正在載入目標實拍照...</div>`;

    let result = { found: false };
    try {
      const base = getApiBase();
      if (state.backendAvailable !== false || state.proxyUrl) {
        const params =
          track.domain === 'air'
            ? `domain=air&hex=${encodeURIComponent(track.hex || '')}&reg=${encodeURIComponent(track.registration || '')}`
            : `domain=sea&mmsi=${encodeURIComponent(track.mmsi || '')}`;
        const res = await fetch(`${base}/api/photo?${params}`);
        if (res.ok) {
          result = await res.json();
        }
      } else {
        // 純靜態模式下提供外部查詢連結（Planespotters / VesselFinder）
        result = {
          found: false,
          searchUrl:
            track.domain === 'air' && track.hex
              ? `https://www.planespotters.net/hex/${encodeURIComponent(track.hex)}`
              : track.mmsi
                ? `https://www.vesselfinder.com/?mmsi=${encodeURIComponent(track.mmsi)}`
                : null,
        };
      }
    } catch (_) {}

    clientPhotoCache.set(key, result);
    if (mySeq === photoFetchSeq && state.selectedId === track.id) {
      renderPhotoResult(track, result);
    }
  }

  function showInspector(track, loadPhoto = true) {
    const card = document.getElementById('inspectorCard');
    const iffMeta = window.IffEngine.IFF_META[track.iff] || window.IffEngine.IFF_META.unknown;
    drawHeadingVector(track, iffMeta.color);

    const catName =
      track.category === 'mil_air'
        ? '軍機'
        : track.category === 'mil_sea'
          ? '軍艦'
          : track.category === 'civ_air'
            ? '民航飛行器'
            : '一般船艦';
    const srcLabel = `即時 (${track.provider})`;

    document.getElementById('insBadges').innerHTML = `
      <span class="ins-pill" style="background:${iffMeta.bg};color:${iffMeta.color};border:1px solid ${iffMeta.color}66;">${iffMeta.label}</span>
      <span class="ins-pill" style="background:rgba(56,189,248,0.16);color:#bfe6ff;">${catName}</span>
      <span class="ins-pill" style="background:rgba(56,217,119,0.16);color:#62f29c;">${window.TacticalIcons.escapeHtml(srcLabel)}</span>
    `;

    document.getElementById('insTitle').textContent = track.callsign || track.name || track.hex || track.mmsi;
    document.getElementById('insSub').textContent = `${track.name || '—'} · 推估國籍：${track.countryName || track.country} (${track.country})`;

    const cells =
      track.domain === 'air'
        ? [
            ['ICAO Hex', track.hex || '—'],
            ['機型 / 註冊號', `${track.aircraftType || '—'}${track.registration ? ' / ' + track.registration : ''}`],
            ['高度', track.altFt != null ? `${track.altFt.toLocaleString()} ft (${Math.round(track.altFt * 0.3048)} m)` : '—'],
            ['地速 / 航向', `${track.speedKt != null ? track.speedKt + ' kt' : '—'} / ${track.heading ?? '—'}°`],
            ['應答碼 Squawk', track.squawk || '—'],
            ['座標', `${track.lat.toFixed(3)}°N, ${track.lon.toFixed(3)}°E`],
          ]
        : [
            ['MMSI', track.mmsi || '—'],
            ['艦船類型', track.shipTypeLabel || '—'],
            ['航速 / 航向', `${track.speedKt != null ? track.speedKt + ' kt' : '—'} / ${track.heading ?? '—'}°`],
            ['目的地', track.destination || '—'],
            ['推估船籍', `${track.countryName} (${track.country})`],
            ['座標', `${track.lat.toFixed(3)}°N, ${track.lon.toFixed(3)}°E`],
          ];

    document.getElementById('insGrid').innerHTML = cells
      .map(
        ([k, v]) => `
        <div class="ins-cell">
          <div class="ins-cell-k">${window.TacticalIcons.escapeHtml(k)}</div>
          <div class="ins-cell-v">${window.TacticalIcons.escapeHtml(v)}</div>
        </div>`
      )
      .join('');

    document.getElementById('insRuleReason').textContent = track.iffReason || '';

    const overrideKey = (track.hex || track.mmsi || track.callsign || '').toUpperCase();
    const hasManual = Boolean(state.iffConfig.overrides[overrideKey]);
    document.querySelectorAll('#insOverrideBtns .ov-btn').forEach((btn) => {
      const val = btn.getAttribute('data-setiff');
      btn.classList.toggle('active', (val === 'auto' && !hasManual) || (hasManual && state.iffConfig.overrides[overrideKey] === val));
    });

    card.classList.remove('hidden');

    if (loadPhoto) {
      loadTrackPhoto(track);
    } else if (track.domain === 'sea') {
      const cachedPhoto = clientPhotoCache.get(`sea:${track.mmsi || ''}`);
      if (cachedPhoto && cachedPhoto.extra) {
        applyVesselExtraInfo(track, cachedPhoto.extra);
      }
    }
  }

  function applyVesselExtraInfo(track, extra) {
    if (!extra) return;
    const parts = [];
    if (extra.name && track.name.startsWith('VESSEL ')) {
      document.getElementById('insTitle').textContent = extra.name;
    }
    if (extra.shipType) parts.push(extra.shipType);
    if (extra.lengthM && extra.beamM) parts.push(`${extra.lengthM}×${extra.beamM}m`);
    if (extra.yearBuilt) parts.push(`${extra.yearBuilt}年造`);
    if (extra.imo) parts.push(`IMO ${extra.imo}`);
    if (parts.length > 0) {
      document.getElementById('insSub').textContent = `${parts.join(' · ')} · 國籍：${track.countryName} (${track.country})`;
    }
  }

  function closeInspector() {
    state.selectedId = null;
    vectorLayer.clearLayers();
    document.getElementById('inspectorCard').classList.add('hidden');
    renderMarkers();
  }

  // ==================== 事件綁定 ====================
  // 區域視角快切
  document.querySelectorAll('.region-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const rId = btn.getAttribute('data-region');
      if (!REGIONS[rId]) return;
      state.region = rId;
      document.querySelectorAll('.region-btn').forEach((b) => b.classList.toggle('active', b === btn));
      const r = REGIONS[rId];
      map.flyTo(r.center, getRegionZoom(r), { duration: 0.75 });
      renderOverlays();
      fetchTracks();
    });
  });

  // 四大圖層切換（同步側邊欄與手機懸浮列）
  function syncLayerButtons() {
    document.querySelectorAll('[data-layer]').forEach((btn) => {
      const layer = btn.getAttribute('data-layer');
      btn.classList.toggle('active', Boolean(state.layers[layer]));
    });
  }

  document.querySelectorAll('[data-layer]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const layer = btn.getAttribute('data-layer');
      state.layers[layer] = !state.layers[layer];
      syncLayerButtons();
      updateCounters();
      renderMarkers();
      renderTargetList();
    });
  });

  document.getElementById('btnToggleAllLayers').addEventListener('click', () => {
    const allOn = Object.values(state.layers).every(Boolean);
    Object.keys(state.layers).forEach((k) => {
      state.layers[k] = !allOn;
    });
    syncLayerButtons();
    updateCounters();
    renderMarkers();
    renderTargetList();
  });

  // IFF 篩選按鈕
  document.querySelectorAll('.iff-chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      const iff = btn.getAttribute('data-iff');
      state.iffFilter[iff] = !state.iffFilter[iff];
      btn.classList.toggle('active', state.iffFilter[iff]);
      renderMarkers();
      renderTargetList();
    });
  });

  // 底圖切換
  document.querySelectorAll('.basemap-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const key = btn.getAttribute('data-basemap');
      if (!BASEMAPS[key] || key === state.basemap) return;
      state.basemap = key;
      document.querySelectorAll('.basemap-btn').forEach((b) => b.classList.toggle('active', b === btn));
      map.removeLayer(activeTileLayer);
      activeTileLayer = createBasemapGroup(key).addTo(map);
      activeTileLayer.eachLayer((l) => l.bringToBack && l.bringToBack());
    });
  });

  // 輔助疊層開關
  document.getElementById('chkShowLabels').addEventListener('change', (e) => {
    state.showLabels = e.target.checked;
    renderMarkers();
  });
  document.getElementById('chkShowRings').addEventListener('change', (e) => {
    state.showRings = e.target.checked;
    renderOverlays();
  });
  document.getElementById('chkShowBounds').addEventListener('change', (e) => {
    state.showBounds = e.target.checked;
    renderOverlays();
  });

  // 軍用目標快跳面板開關
  const milJumpPanel = document.getElementById('milJumpPanel');
  document.getElementById('btnMilQuickJump').addEventListener('click', () => {
    milJumpPanel.classList.toggle('hidden');
  });
  document.getElementById('btnCloseMilJump').addEventListener('click', () => {
    milJumpPanel.classList.add('hidden');
  });

  // 燈箱關閉
  document.getElementById('btnCloseLightbox').addEventListener('click', closePhotoLightbox);
  document.getElementById('lightboxBackdrop').addEventListener('click', closePhotoLightbox);

  // 目標清單搜尋與子分頁
  document.getElementById('searchInput').addEventListener('input', (e) => {
    state.searchQuery = e.target.value;
    renderTargetList();
  });

  document.querySelectorAll('.mini-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.listFilter = btn.getAttribute('data-listfilter');
      document.querySelectorAll('.mini-tab').forEach((b) => b.classList.toggle('active', b === btn));
      renderTargetList();
    });
  });

  // 情資卡關閉與單目標一鍵覆寫 IFF
  document.getElementById('btnCloseInspector').addEventListener('click', closeInspector);
  document.querySelectorAll('#insOverrideBtns .ov-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const track = state.classifiedTracks.find((t) => t.id === state.selectedId);
      if (!track) return;
      const key = (track.hex || track.mmsi || track.callsign || '').toUpperCase();
      if (!key) return;
      const val = btn.getAttribute('data-setiff');
      if (val === 'auto') {
        delete state.iffConfig.overrides[key];
      } else {
        state.iffConfig.overrides[key] = val;
      }
      window.IffEngine.saveConfig(state.iffConfig);
      reclassifyAndRender();
      renderOverridesList();
    });
  });

  // 手機抽屜控制
  const drawer = document.getElementById('controlDrawer');
  const drawerBackdrop = document.getElementById('drawerBackdrop');
  function openMobileDrawer() {
    drawer.classList.add('open');
    drawerBackdrop.classList.add('open');
  }
  function closeMobileDrawer() {
    drawer.classList.remove('open');
    drawerBackdrop.classList.remove('open');
  }
  document.getElementById('btnToggleDrawer').addEventListener('click', openMobileDrawer);
  document.getElementById('btnCloseDrawer').addEventListener('click', closeMobileDrawer);
  drawerBackdrop.addEventListener('click', closeMobileDrawer);

  // 立即更新按鈕
  document.getElementById('btnRefresh').addEventListener('click', fetchTracks);

  // ==================== 設定 Modal ====================
  const modal = document.getElementById('settingsModal');
  function openSettingsModal(defaultTab = 'tabIffCountries') {
    renderCountryRules();
    renderOverridesList();
    document.getElementById('chkCivilUseCountryIff').checked = state.iffConfig.civilUseCountryIff;
    document.getElementById('proxyUrlInput').value = state.proxyUrl;
    document.getElementById('refreshIntervalSelect').value = String(state.refreshMs);

    document.querySelectorAll('.modal-tab').forEach((t) => t.classList.toggle('active', t.getAttribute('data-tab') === defaultTab));
    document.querySelectorAll('.tab-pane').forEach((p) => p.classList.toggle('active', p.id === defaultTab));
    modal.classList.remove('hidden');
  }

  function closeSettingsModal() {
    modal.classList.add('hidden');
  }

  document.getElementById('btnOpenSettings').addEventListener('click', () => openSettingsModal('tabIffCountries'));
  document.getElementById('btnEditIffQuick').addEventListener('click', () => openSettingsModal('tabIffCountries'));
  document.getElementById('btnCloseSettings').addEventListener('click', closeSettingsModal);
  document.getElementById('modalBackdrop').addEventListener('click', closeSettingsModal);

  document.querySelectorAll('.modal-tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      const target = tab.getAttribute('data-tab');
      document.querySelectorAll('.modal-tab').forEach((t) => t.classList.toggle('active', t === tab));
      document.querySelectorAll('.tab-pane').forEach((p) => p.classList.toggle('active', p.id === target));
    });
  });

  function renderCountryRules() {
    const container = document.getElementById('countryRuleList');
    container.innerHTML = window.IffEngine.COUNTRY_LIST.map((c) => {
      const cur = state.iffConfig.countryRules[c.code] || 'neutral';
      return `
        <div class="country-rule-row">
          <span>${window.TacticalIcons.escapeHtml(c.name)}</span>
          <select data-cc="${c.code}">
            <option value="own" ${cur === 'own' ? 'selected' : ''}>我方（藍）</option>
            <option value="allied" ${cur === 'allied' ? 'selected' : ''}>友方（青）</option>
            <option value="hostile" ${cur === 'hostile' ? 'selected' : ''}>關注／敵方（紅）</option>
            <option value="neutral" ${cur === 'neutral' ? 'selected' : ''}>民用／中立（綠）</option>
            <option value="unknown" ${cur === 'unknown' ? 'selected' : ''}>不明（黃）</option>
          </select>
        </div>`;
    }).join('');

    container.querySelectorAll('select[data-cc]').forEach((sel) => {
      sel.addEventListener('change', () => {
        const cc = sel.getAttribute('data-cc');
        state.iffConfig.countryRules[cc] = sel.value;
        window.IffEngine.saveConfig(state.iffConfig);
        reclassifyAndRender();
      });
    });
  }

  document.getElementById('chkCivilUseCountryIff').addEventListener('change', (e) => {
    state.iffConfig.civilUseCountryIff = e.target.checked;
    window.IffEngine.saveConfig(state.iffConfig);
    reclassifyAndRender();
  });

  document.getElementById('btnResetIff').addEventListener('click', () => {
    state.iffConfig = window.IffEngine.getDefaultConfig();
    window.IffEngine.saveConfig(state.iffConfig);
    renderCountryRules();
    renderOverridesList();
    document.getElementById('chkCivilUseCountryIff').checked = false;
    reclassifyAndRender();
  });

  function renderOverridesList() {
    const listEl = document.getElementById('overrideList');
    const entries = Object.entries(state.iffConfig.overrides || {});
    if (entries.length === 0) {
      listEl.innerHTML = `<div class="empty-list">尚未設定特定目標覆寫規則</div>`;
      return;
    }
    listEl.innerHTML = entries
      .map(([k, v]) => {
        const meta = window.IffEngine.IFF_META[v] || window.IffEngine.IFF_META.unknown;
        return `
          <div class="override-item">
            <span><strong>${window.TacticalIcons.escapeHtml(k)}</strong> → <span style="color:${meta.color}">${meta.label}</span></span>
            <button class="link-btn danger-link" data-delov="${window.TacticalIcons.escapeHtml(k)}">移除</button>
          </div>`;
      })
      .join('');

    listEl.querySelectorAll('[data-delov]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.getAttribute('data-delov');
        delete state.iffConfig.overrides[key];
        window.IffEngine.saveConfig(state.iffConfig);
        renderOverridesList();
        reclassifyAndRender();
      });
    });
  }

  document.getElementById('overrideForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const key = document.getElementById('ovKeyInput').value.trim().toUpperCase();
    const val = document.getElementById('ovIffSelect').value;
    if (!key) return;
    state.iffConfig.overrides[key] = val;
    window.IffEngine.saveConfig(state.iffConfig);
    document.getElementById('ovKeyInput').value = '';
    renderOverridesList();
    reclassifyAndRender();
  });

  // 設定 AISStream API Key（透過後端 API）
  document.getElementById('btnSaveAisKey').addEventListener('click', async () => {
    const fb = document.getElementById('aisKeyFeedback');
    const apiKey = document.getElementById('aisKeyInput').value.trim();
    const persist = document.getElementById('chkPersistAisKey').checked;
    const base = getApiBase();

    if (state.backendAvailable === false && !state.proxyUrl) {
      fb.style.color = '#ffd966';
      fb.textContent = '目前為純靜態模式（無後端）。請在本機執行 npm start 或於下方填入自架後端網址後再設定 AIS 金鑰。';
      return;
    }

    fb.style.color = '#8aa0bc';
    fb.textContent = '正在套用並重新連線至 Open Waters AIS...';
    try {
      const res = await fetch(`${base}/api/config/ais-key`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ apiKey, persist }),
      });
      const json = await res.json();
      if (!res.ok || !json.ok) throw new Error(json.error || '設定失敗');
      fb.style.color = '#5ef29a';
      fb.textContent = apiKey
        ? `已套用 Token，Open Waters AIS 狀態：${json.ais.status}`
        : `已切換為免 Key 匿名免費模式（狀態：${json.ais.status}）`;
      setTimeout(fetchTracks, 2500);
    } catch (err) {
      fb.style.color = '#ff7a88';
      fb.textContent = `設定失敗：${err.message}`;
    }
  });

  // 自訂後端代理網址（供 GitHub Pages 串接外部後端）
  document.getElementById('btnSaveProxyUrl').addEventListener('click', () => {
    state.proxyUrl = document.getElementById('proxyUrlInput').value.trim();
    state.backendAvailable = null;
    saveAppSettings();
    fetchTracks();
    closeSettingsModal();
  });

  // 自動更新間隔與強制展示開關
  let pollTimer = null;
  function restartPolling() {
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = null;
    if (state.refreshMs > 0) {
      pollTimer = setInterval(fetchTracks, state.refreshMs);
    }
  }

  document.getElementById('refreshIntervalSelect').addEventListener('change', (e) => {
    state.refreshMs = Number(e.target.value) || 0;
    saveAppSettings();
    restartPolling();
  });

  // 啟動首次載入與定時輪詢
  fetchTracks();
  restartPolling();
})();
