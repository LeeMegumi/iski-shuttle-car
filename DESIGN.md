# DESIGN.md：雪地場控（Snow Dispatch）

這份文件定義接駁車場控系統的介面規則。之後新增畫面或請 AI 修改介面時，以這份為準。
寫法參考 [awesome-design-md](https://github.com/VoltAgent/awesome-design-md) 的 DESIGN.md 結構；元件取自 [Uiverse galaxy](https://github.com/uiverse-io/galaxy)（MIT），來源見 `CREDITS.md`。

## Overview

客服在櫃台一邊接電話一邊操作，司機在車上看手機。所以介面的第一要務是**一眼看懂**：時間大、狀態用顏色區分、按鈕夠大。
氛圍是「雪地」：冷白底、深海軍藍文字、冰河藍強調色，乾淨不花俏。裝飾只用在需要注意的地方（即時定位的脈動、超載的紅色）。

- 客服畫面：淺色，資訊密度中等，左側操作、右側地圖。
- 司機畫面：深色（夜間與雪地反光下都不刺眼），一次只顯示一件事，按鈕滿版。

## Colors

### Brand & Accent
| Token | 值 | 用途 |
|---|---|---|
| `--accent` | `#1E6FD9` 冰河藍 | 主要按鈕、選取中的分頁、待出發狀態 |
| `--accent-soft` | `#E3EEFC` | 強調色的淺底（徽章、hover） |
| `--storm` | `#E08A00` 琥珀 | 風雪模式、天氣係數 > 1 |

### Surface
| Token | 值 | 用途 |
|---|---|---|
| `--bg` | `#F3F6FA` 雪白 | 頁面底色 |
| `--surface` | `#FFFFFF` | 卡片 |
| `--surface-2` | `#F8FAFC` | 卡片內的次要區塊 |
| `--line` | `#DDE4EE` | 分隔線、輸入框邊框 |
| `--night` | `#0B1B2B` | 頂部列、司機畫面底色 |
| `--night-2` | `#15293F` | 司機畫面卡片 |

### Text
| Token | 值 | 用途 |
|---|---|---|
| `--ink` | `#0F1F33` | 主要文字 |
| `--muted` | `#5D6B7E` | 次要說明 |
| `--on-night` | `#EAF2FB` | 深色底上的文字 |

### Semantic
| 狀態 | 色 | 用在哪 |
|---|---|---|
| 行駛中 / 正常 | `--ok #16803C` | 行駛中趟次、定位新鮮 |
| 待出發 | `--accent` | 待出發趟次 |
| 注意 | `--warn #B86E00` | 定位過久、粗估時間、注意報 |
| 危險 | `--danger #C9302C` | 超載、警報、取消 |

## Typography

- 字體：系統字體堆疊 `-apple-system, "Hiragino Sans", "Noto Sans TC", "Noto Sans JP", sans-serif`（中日文都要好看）。
- **時間一律用 `font-variant-numeric: tabular-nums`**，數字對齊才好掃讀。
- 階層：頁面標題 18/700、卡片標題 15/700、內文 14/400、說明 12/400。時間數字 16–18/700（司機畫面 28/700）。

## Layout

- 間距系統以 4 為單位：4、8、12、16、24。
- 客服畫面：桌機兩欄（左 420–560px 操作區，右側地圖）；寬度 < 900px 時改為單欄，地圖在下。
- 卡片內距 16px，卡片間距 12px。

## Elevation & Depth

- 卡片：1px `--line` 邊框 + 極淡陰影 `0 1px 2px rgba(15,31,51,.06)`。
- 浮層（登入、通知）：`0 12px 32px rgba(11,27,43,.18)`。
- 不用玻璃擬態、不用大面積漸層。

## Shapes

- 圓角：輸入框與按鈕 8px、卡片 12px、徽章 999px（膠囊）。司機畫面按鈕 14px。

## Components

### Buttons
- **主要**（`.primary`）：冰河藍實心、白字。每張卡片最多一個。
- **次要**（預設 `button`）：白底、`--line` 邊框，hover 時邊框轉藍。
- **危險**（`.danger`）：白底紅字，只用在取消、刪除。
- 小按鈕（`.small`）高度 28px，用在列表裡。

### 開關（Toggle）
- 「風雪模式」使用 Uiverse 的 toggle（The-Best-Codes），開啟時為琥珀色 `--storm`。

### 勾選框（Checkbox）
- 等待清單的客人勾選使用 Uiverse 的 material checkbox（Gautammsharma），勾選時為海軍藍。

### 即時指示（Pulse）
- 「即時連線中」與「定位新鮮」使用 Uiverse 的脈動圓點（Yaya12085），綠色脈動 = 正常；灰色不動 = 斷線。

### 載入中（Loader）
- 送出操作、重新計算時，頂部列顯示 Uiverse 的五點脈動（adamgiebl），改為冰河藍。

### 狀態徽章
- 膠囊形，淺色底 + 同色深字：`ok`、`warn`、`danger`、`blue`。

### 趟次卡片
- 標題列：趟次編號 + 車名，右側狀態徽章與定位徽章。
- 統計列：出發時間、預估回店（大字）、整趟時間與天氣係數。
- 時間軸：每列「時間｜站名｜客人」，已到站以刪除線淡化。

## Do's and Don'ts

### Do
- 時間永遠放在最左邊、最大。
- 用顏色表示狀態，同時加上文字（色盲也能看懂）。
- 天氣與資料來源標示（OpenWeather、氣象廳、Google）一定要看得到。

### Don't
- 不要在同一張卡片放兩個主要按鈕。
- 不要用紅色表示「行駛中」等正常狀態。
- 不要移除 Uiverse 元件的作者標註（見 `CREDITS.md`）。

## Responsive Behavior

- 斷點：900px（客服畫面單欄化）。
- 觸控目標：司機畫面按鈕至少 56px 高；客服畫面一般按鈕至少 32px。
- 司機畫面支援 iPhone 安全區（`env(safe-area-inset-*)`）。
