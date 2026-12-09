import pg from 'pg';

const { Pool } = pg;

const connectionString = process.env.DATABASE_URL;

const useSsl = process.env.PGSSL === 'true';
export const pool = new Pool({
  connectionString,
  ssl: useSsl ? { rejectUnauthorized: false } : undefined,
  max: 5,
});

export const q = (text, params) => pool.query(text, params);

// 店舖預設值：新潟県南魚沼郡湯沢町大字湯沢2448
// 座標為概略值；設定 GOOGLE_MAPS_SERVER_KEY 後啟動時會自動用地址校正，也可在「設定」頁手動修改。
const DEFAULT_SHOP = {
  name: '店舖',
  address: '〒949-6101 新潟県南魚沼郡湯沢町大字湯沢2448',
  lat: 36.9340,
  lng: 138.8160,
  geocoded: false,
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value JSONB NOT NULL
);

CREATE TABLE IF NOT EXISTS vehicles (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  plate TEXT,
  seats INT NOT NULL DEFAULT 8,
  ski_capacity INT NOT NULL DEFAULT 8,
  driver_name TEXT,
  notes TEXT,
  archived BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 定位裝置（公務 iPhone）。vehicle_id 是「目前綁定的車」，換車時改這個欄位即可。
CREATE TABLE IF NOT EXISTS devices (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  token TEXT NOT NULL UNIQUE,
  vehicle_id INT REFERENCES vehicles(id) ON DELETE SET NULL,
  last_lat DOUBLE PRECISION,
  last_lng DOUBLE PRECISION,
  last_speed DOUBLE PRECISION,
  last_heading DOUBLE PRECISION,
  last_accuracy DOUBLE PRECISION,
  last_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS stops (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  address TEXT,
  lat DOUBLE PRECISION,
  lng DOUBLE PRECISION,
  notes TEXT,
  archived BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS trips (
  id SERIAL PRIMARY KEY,
  vehicle_id INT REFERENCES vehicles(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'planned', -- planned / en_route / done / cancelled
  planned_departure TIMESTAMPTZ,
  departed_at TIMESTAMPTZ,
  returned_at TIMESTAMPTZ,
  base_duration_s INT,
  weather_factor DOUBLE PRECISION,
  est_duration_s INT,
  est_return_at TIMESTAMPTZ,
  distance_m INT,
  polyline TEXT,
  route_source TEXT, -- google / estimate
  route_updated_at TIMESTAMPTZ,
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS trip_stops (
  id SERIAL PRIMARY KEY,
  trip_id INT NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
  seq INT NOT NULL,
  stop_id INT NOT NULL REFERENCES stops(id),
  leg_duration_s INT,
  leg_distance_m INT,
  eta TIMESTAMPTZ,
  arrived_at TIMESTAMPTZ,
  UNIQUE (trip_id, seq)
);

CREATE TABLE IF NOT EXISTS bookings (
  id SERIAL PRIMARY KEY,
  customer_name TEXT NOT NULL,
  phone TEXT,
  party_size INT NOT NULL DEFAULT 1,
  ski_count INT NOT NULL DEFAULT 0,
  stop_id INT REFERENCES stops(id),
  direction TEXT NOT NULL DEFAULT 'to_shop', -- to_shop（接來店舖）/ from_shop（送回去）
  requested_time TIMESTAMPTZ,
  notes TEXT,
  status TEXT NOT NULL DEFAULT 'waiting', -- waiting / assigned / done / cancelled
  trip_id INT REFERENCES trips(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS locations (
  id BIGSERIAL PRIMARY KEY,
  device_id INT REFERENCES devices(id) ON DELETE CASCADE,
  vehicle_id INT REFERENCES vehicles(id) ON DELETE SET NULL,
  lat DOUBLE PRECISION NOT NULL,
  lng DOUBLE PRECISION NOT NULL,
  speed DOUBLE PRECISION,
  heading DOUBLE PRECISION,
  accuracy DOUBLE PRECISION,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS locations_vehicle_time ON locations (vehicle_id, recorded_at DESC);

CREATE TABLE IF NOT EXISTS weather_snapshots (
  id BIGSERIAL PRIMARY KEY,
  data JSONB NOT NULL,
  factor DOUBLE PRECISION NOT NULL,
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
`;

export async function migrate() {
  await q(SCHEMA);
  await q(
    `INSERT INTO settings (key, value) VALUES ('shop', $1) ON CONFLICT (key) DO NOTHING`,
    [JSON.stringify(DEFAULT_SHOP)],
  );
  await q(
    `INSERT INTO settings (key, value) VALUES ('weather_mode', $1) ON CONFLICT (key) DO NOTHING`,
    [JSON.stringify({ manual: false, factor: 1.5 })],
  );
}

export async function getSetting(key) {
  const { rows } = await q('SELECT value FROM settings WHERE key = $1', [key]);
  return rows[0]?.value ?? null;
}

export async function setSetting(key, value) {
  await q(
    `INSERT INTO settings (key, value) VALUES ($1, $2)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [key, JSON.stringify(value)],
  );
}

// 定期清掉 14 天前的定位紀錄，讓資料庫維持在免費／Hobby 方案的容量內。
export async function pruneLocations() {
  await q(`DELETE FROM locations WHERE recorded_at < now() - interval '14 days'`);
  await q(`DELETE FROM weather_snapshots WHERE recorded_at < now() - interval '30 days'`);
}
