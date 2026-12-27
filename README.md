# 東亞航行動態監控系統（East Asia Air & Sea Monitor）

支援電腦與手機瀏覽的戰情深色雷達風格網頁介面，涵蓋**北台灣**、**整個台灣**與**東亞地區（大陸、日韓、菲律賓）**三大區域快切，可獨立開關**軍機、軍艦、民航飛行器、船艦**圖層，並提供可自訂的**敵我識別（IFF 推估）**規則引擎。

## 免申請 API Key 即可運作！

- **即時航空器（軍機＋民航）**：透過 `adsb.lol` / `adsb.fi` 公開免 Key API 抓取即時航跡。
- **即時船舶（船艦＋有開 AIS 之公務／軍艦）**：透過 **[Open Waters AIS](https://openwaters.io/)** 免 Key 匿名即時串流（註：原 AISStream.io 已於 2026 年底停止服務，本專案已直接升級改接 Open Waters AIS）。

## 本機啟動（完整即時 ADS-B + 即時 AIS）

需要 **Node.js 22 以上**（免安裝任何 npm 套件）：

```bash
npm start
```

啟動後在瀏覽器開啟：`http://localhost:3880`（同區域網路手機可透過電腦區網 IP 開啟）。

## 部署至 GitHub Pages

1. 建立一個新的 GitHub Repository 並將本專案推送至 `main` 分支。
2. 到 Repo 的 **Settings → Pages → Source** 選擇 **GitHub Actions**，系統會自動透過 `.github/workflows/deploy-pages.yml` 發布 `public/` 目錄。
3. **純靜態模式說明**：
   - **即時船舶（Open Waters AIS）**：支援瀏覽器直連，**在 GitHub Pages 上免 Key 即可直接看到台灣即時船舶**。
   - **即時航空（ADS-B）**：因 `adsb.lol` 未開放瀏覽器跨網域（CORS），純靜態網頁預設顯示模擬航空器；若希望公開網址也有完整即時 ADS-B，可將本專案的 `server.js` 免費部署至 Render／Railway，再將網址填入網頁「**IFF / 設定 → API 與資料來源**」的後端代理欄位即可。
