# 接駁車場控系統（iski-shuttle-car）

雪具店客服用的網頁版接駁車場控系統。

- **客人登記**：客服手動輸入客人（姓名、人數、雪具、停靠點、希望時間）。
- **配對**：勾選客人，建立趟次或加入既有趟次，系統會檢查座位與雪具是否超載。
- **路程時間**：每趟都是「店舖 → 各停靠點 → 店舖」，用 Google Maps Routes API 算每段時間，並列出各站預估抵達與回店時間。停靠點順序可用 ↑↓ 調整。
- **天氣修正**：依 OpenWeather 的降雪、風速、氣溫，以及氣象廳的大雪／暴風雪警報，把時間乘上係數（×1.0～×2.0）。客服也可手動開「風雪模式」。
- **司機定位**：公務 iPhone 打開司機連結，回傳定位；場控地圖即時顯示車輛，行駛中每 2 分鐘重算預估時間。靠近停靠點 100 m 內自動標記到站，全部到站後回到店舖 150 m 內自動結束趟次。
- **換車**：定位裝置（iPhone）和車輛分開管理，換一台車當機動車時，只要在「定位裝置」把綁定改成新車。

## 畫面

| 網址 | 用途 |
|---|---|
| `/` | 客服場控畫面（需密碼） |
| `/driver?token=…` | 司機手機頁面（每台裝置一個專屬連結，在「車輛・停靠點・設定」頁複製） |

## 部署到 Railway

1. 到 [railway.com](https://railway.com) 用 GitHub 登入，**New Project → Deploy from GitHub repo**，選這個 repo。
2. 在同一個專案按 **+ New → Database → PostgreSQL**。
3. 點網站服務 → **Variables**，加入：
   - `DATABASE_URL` = `${{Postgres.DATABASE_URL}}`（**照這串字原樣貼上**，Railway 會自動換成資料庫的連線位址；不要填下方「本機開發」的 `localhost` 範例）
   - `ADMIN_PASSWORD` = 客服登入密碼
   - `GOOGLE_MAPS_SERVER_KEY`、`GOOGLE_MAPS_BROWSER_KEY`、`OPENWEATHER_API_KEY`（見下方）
4. 網站服務 → **Settings → Networking → Generate Domain**，取得網址。
5. 打開網址登入，到「車輛・停靠點・設定」新增車輛、停靠點與定位裝置。

**方案建議**：測試期可用 Free（每月 $5 額度，但 5～10 分鐘沒流量會休眠）。雪季正式營運建議升級 **Hobby（每月 $5，含 $5 用量，不休眠）**，本系統預估用量約在這個範圍內。

## 需要的金鑰

| 變數 | 取得方式 | 費用 |
|---|---|---|
| `GOOGLE_MAPS_SERVER_KEY` | Google Cloud Console 啟用 **Routes API**、**Geocoding API** 與 **Places API (New)**（批次匯入時用店名查位置），建立 API 金鑰，限制只能用這三個 API | 每月各 10,000 次免費 |
| `GOOGLE_MAPS_BROWSER_KEY` | 同上啟用 **Maps JavaScript API**，另建一把金鑰，限制「網站」為 Railway 網址 | 每月 10,000 次地圖載入免費 |
| `OPENWEATHER_API_KEY` | [openweathermap.org](https://openweathermap.org) 註冊免費方案 | 免費（可商用，畫面已標示出處） |

沒有 Google 金鑰時系統仍可運作：路線時間改用直線距離粗估，地圖不顯示。
建議在 Google Cloud 設定**預算警示**；系統本身也限制每天最多呼叫 Routes API 320 次（`GOOGLE_ROUTES_DAILY_LIMIT`），一個月最多約 9,900 次，不會超過免費額度。

**停靠點數量不限**：每趟超過 10 個停靠點時，系統會自動拆成幾段分別計算再接起來，每段仍是便宜的 Essentials 計價（每多 11 站多用 1 次呼叫）。

## 其他可調整的環境變數

| 變數 | 預設 | 說明 |
|---|---|---|
| `STOP_DWELL_SECONDS` | 180 | 每個停靠點上下車、裝卸雪具的時間 |
| `LIVE_RECALC_MINUTES` | 2 | 行駛中每幾分鐘用 Google 重算一次 |
| `ARRIVE_RADIUS_METERS` | 100 | 離停靠點多近算自動到站 |
| `SHOP_RADIUS_METERS` | 150 | 離店舖多近算自動回店 |
| `JMA_OFFICE_CODE` / `JMA_AREA_CODE` | 150000 / 1546100 | 氣象廳警報地區（新潟県／湯沢町） |
| `GOOGLE_ROUTES_DAILY_LIMIT` | 320 | 每天呼叫 Routes API 的上限，超過改用粗估（320 × 31 天 ≈ 9,900 次，維持免費） |

## 司機 iPhone 設定

1. 在「定位裝置」新增裝置並綁定車輛，複製司機連結。
2. 用公務 iPhone 的 **Safari** 打開連結，按分享 →「加入主畫面」。
3. 從主畫面打開，按「開始回傳定位」，允許定位權限。
4. 手機固定在車架並充電，保持畫面開著（頁面會自動讓螢幕常亮）。

> iOS 的網頁在螢幕鎖定或切到其他 App 時會停止定位。若司機需要同時用導航 App，可改裝免費的 **OwnTracks** App：模式選 HTTP，URL 填「定位裝置」裡的 OwnTracks 網址，即可在背景回傳。

## 批次匯入停靠點

在「車輛・停靠點・設定」的停靠點卡片展開「批次匯入」，每行貼一個停靠點：

```
湯沢グランドホテル
〇〇ロッジ,新潟県南魚沼郡湯沢町…
△△ペンション,36.9301,138.8052
```

只寫名稱時用 Places API 以店名查位置（優先找店舖 30 公里內）；已有同名的會跳過；查不到的會留在輸入框，可改成地址或座標再試。離店舖超過 40 公里的結果會提示確認。

## 本機開發

> 以下的 `localhost` 連線字串只適用於自己電腦上的資料庫，**不要填到 Railway**。


```bash
npm install
DATABASE_URL=postgres://postgres:postgres@localhost/shuttle ADMIN_PASSWORD=test npm start
npm test   # 天氣係數規則測試
```

資料來源標示：路線 Google Maps ／ Weather data © OpenWeather ／ 警報出典：気象庁ホームページ
