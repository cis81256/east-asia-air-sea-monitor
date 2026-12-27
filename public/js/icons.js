(function (global) {
  'use strict';

  function createTacticalIcon(track, iffMeta, { showLabel = true, selected = false } = {}) {
    const color = iffMeta.color;
    const heading = typeof track.heading === 'number' ? track.heading : 0;
    const isMil = track.isMilitary;
    const isAir = track.domain === 'air';

    let svg = '';
    if (isAir && isMil) {
      // 軍機：銳利三角翼戰機輪廓
      svg = `
        <svg viewBox="0 0 32 32" width="26" height="26" style="transform: rotate(${heading}deg); filter: drop-shadow(0 0 5px ${color});">
          <path d="M16 2 L19 11 L29 19 L29 22 L19 19 L18 26 L22 29 L22 30.5 L16 28.5 L10 30.5 L10 29 L14 26 L13 19 L3 22 L3 19 L13 11 Z"
                fill="${color}" stroke="#060b13" stroke-width="1.2" stroke-linejoin="round"/>
        </svg>`;
    } else if (isAir && !isMil) {
      // 民航飛行器：客機輪廓
      svg = `
        <svg viewBox="0 0 32 32" width="21" height="21" style="transform: rotate(${heading}deg); filter: drop-shadow(0 1px 3px rgba(0,0,0,0.85));">
          <path d="M16 3 C17.3 3 18 4.4 18 6.5 L18 12.5 L28 18 L28 20.5 L18 17.5 L17.6 24.5 L21.5 27.2 L21.5 29 L16 27.6 L10.5 29 L10.5 27.2 L14.4 24.5 L14 17.5 L4 20.5 L4 18 L14 12.5 L14 6.5 C14 4.4 14.7 3 16 3 Z"
                fill="${color}" stroke="#060b13" stroke-width="1.1" stroke-linejoin="round"/>
        </svg>`;
    } else if (!isAir && isMil) {
      // 軍艦：尖銳軍艦船體 + 戰術菱形標記
      svg = `
        <svg viewBox="0 0 32 32" width="24" height="24" style="transform: rotate(${heading}deg); filter: drop-shadow(0 0 5px ${color});">
          <path d="M16 2 L22 10 L21 28 L16 30 L11 28 L10 10 Z"
                fill="${color}" stroke="#060b13" stroke-width="1.4" stroke-linejoin="round"/>
          <path d="M16 9 L19 15 L16 21 L13 15 Z" fill="#070c14" opacity="0.85"/>
        </svg>`;
    } else {
      // 一般船艦：修長商船船體
      svg = `
        <svg viewBox="0 0 32 32" width="18" height="18" style="transform: rotate(${heading}deg); filter: drop-shadow(0 1px 3px rgba(0,0,0,0.85));">
          <path d="M16 4 L21 12 L20 27 L12 27 L11 12 Z"
                fill="${color}" stroke="#060b13" stroke-width="1.2" stroke-linejoin="round"/>
        </svg>`;
    }

    const haloHtml =
      selected
        ? `<div class="marker-halo" style="color:${color}; width:36px; height:36px; opacity:0.9; border-width:2px;"></div>`
        : isMil && iffMeta.id === 'hostile'
          ? `<div class="marker-halo hostile-ping" style="color:${color};"></div>`
          : isMil
            ? `<div class="marker-halo" style="color:${color};"></div>`
            : '';

    const labelText = escapeHtml(track.callsign || track.name || track.hex || track.mmsi || '');
    const labelHtml =
      showLabel && labelText
        ? `<div class="marker-label" style="color:${isMil ? color : '#d8e7f8'}; border-color:${isMil ? color + '66' : 'rgba(255,255,255,0.14)'}">${labelText}</div>`
        : '';

    return L.divIcon({
      className: 'tactical-marker',
      html: `<div class="marker-wrap">${haloHtml}${svg}${labelHtml}</div>`,
      iconSize: [28, 28],
      iconAnchor: [14, 14],
    });
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  global.TacticalIcons = {
    createTacticalIcon,
    escapeHtml,
  };
})(window);
