/**
 * Esquema SQLite (equivalente al de sql/esquema.sql de la versión PHP) y
 * catálogo inicial de monedas. Idempotente: se aplica en cada arranque.
 *
 * Convención de moneda: todos los importes se guardan en USD (USDT).
 */
import { ejecutar, run, valor } from './sqlite';

export const VERSION_ESQUEMA = 4;

/** Tabla de operaciones. Extraída para poder reconstruirla en migraciones (un CHECK no se puede alterar). */
const DDL_OPERATIONS = `
CREATE TABLE IF NOT EXISTS operations (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  cartera_id      INTEGER NOT NULL REFERENCES carteras (id) ON DELETE RESTRICT,
  coin_id         INTEGER NOT NULL REFERENCES coins (id) ON DELETE CASCADE,
  type            TEXT    NOT NULL CHECK (type IN ('BUY','SELL','TRANSFER')),
  quantity        REAL    NOT NULL,
  unit_price      REAL    NOT NULL,
  fees            REAL    NOT NULL DEFAULT 0,
  operation_date  TEXT    NOT NULL,
  notes           TEXT    NULL,
  realized_profit REAL    NULL,
  external_ref    TEXT    NULL,
  created_at      TEXT    NOT NULL DEFAULT (datetime('now','localtime')),
  cartera_destino_id INTEGER NULL REFERENCES carteras (id) ON DELETE RESTRICT,
  transfer_id     INTEGER NULL REFERENCES operations (id),
  UNIQUE (cartera_id, external_ref)
);`;

const DDL = `
CREATE TABLE IF NOT EXISTS carteras (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  nombre      TEXT    NOT NULL UNIQUE,
  descripcion TEXT    NULL,
  creada      TEXT    NOT NULL DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS coins (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  symbol           TEXT    NOT NULL UNIQUE,
  name             TEXT    NOT NULL,
  binance_pair     TEXT    NOT NULL,
  chain            TEXT    NULL,
  active           INTEGER NOT NULL DEFAULT 1,
  last_price       REAL    NULL,
  price_updated_at TEXT    NULL,
  sort_order       INTEGER NOT NULL DEFAULT 100
);

${DDL_OPERATIONS}
CREATE INDEX IF NOT EXISTS idx_op_coin_fecha ON operations (coin_id, operation_date);
CREATE INDEX IF NOT EXISTS idx_op_cartera    ON operations (cartera_id, operation_date);

CREATE TABLE IF NOT EXISTS sale_lots (
  id       INTEGER PRIMARY KEY AUTOINCREMENT,
  sale_id  INTEGER NOT NULL REFERENCES operations (id) ON DELETE CASCADE,
  buy_id   INTEGER NOT NULL REFERENCES operations (id) ON DELETE RESTRICT,
  quantity REAL    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sl_buy  ON sale_lots (buy_id);
CREATE INDEX IF NOT EXISTS idx_sl_sale ON sale_lots (sale_id);

CREATE TABLE IF NOT EXISTS transfer_lots (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  transfer_id INTEGER NOT NULL REFERENCES operations (id) ON DELETE CASCADE,
  buy_id      INTEGER NOT NULL REFERENCES operations (id) ON DELETE RESTRICT,
  quantity    REAL    NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tl_buy      ON transfer_lots (buy_id);
CREATE INDEX IF NOT EXISTS idx_tl_transfer ON transfer_lots (transfer_id);

CREATE TABLE IF NOT EXISTS direcciones (
  id                    INTEGER PRIMARY KEY AUTOINCREMENT,
  cartera_id            INTEGER NOT NULL REFERENCES carteras (id) ON DELETE CASCADE,
  coin_id               INTEGER NOT NULL REFERENCES coins (id) ON DELETE CASCADE,
  address               TEXT    NOT NULL,
  etiqueta              TEXT    NULL,
  ultima_sincronizacion TEXT    NULL,
  resultado_ultima      TEXT    NULL,
  creada                TEXT    NOT NULL DEFAULT (datetime('now','localtime')),
  UNIQUE (cartera_id, address)
);

CREATE TABLE IF NOT EXISTS precio_historico (
  par         TEXT NOT NULL,
  fecha       TEXT NOT NULL,
  price_usdt  REAL NULL,
  price_eur   REAL NULL,
  actualizado TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  PRIMARY KEY (par, fecha)
);

CREATE TABLE IF NOT EXISTS ajustes (
  clave TEXT PRIMARY KEY,
  valor TEXT NULL
);

-- Crédito fiscal por compensar de cada ejercicio con pérdidas: lo actualiza el
-- usuario en la pantalla Fiscal conforme presenta las declaraciones.
CREATE TABLE IF NOT EXISTS creditos_fiscales (
  anio        INTEGER PRIMARY KEY,
  credito     REAL NOT NULL DEFAULT 0,
  actualizado TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
`;

/** [símbolo, nombre, par Binance, cadena de importación | null, orden] */
export const MONEDAS_INICIALES: [string, string, string, string | null, number][] = [
  ['BTC', 'Bitcoin', 'BTCUSDT', 'btc', 1],
  ['ETH', 'Ethereum', 'ETHUSDT', 'eth', 2],
  ['BNB', 'BNB', 'BNBUSDT', 'bnb', 3],
  ['SOL', 'Solana', 'SOLUSDT', 'sol', 4],
  ['XRP', 'XRP', 'XRPUSDT', null, 5],
  ['ADA', 'Cardano', 'ADAUSDT', 'ada', 6],
  ['DOGE', 'Dogecoin', 'DOGEUSDT', null, 7],
  ['DOT', 'Polkadot', 'DOTUSDT', null, 8],
  ['LINK', 'Chainlink', 'LINKUSDT', null, 9],
  ['POL', 'Polygon', 'POLUSDT', null, 10],
  ['LTC', 'Litecoin', 'LTCUSDT', null, 11],
  ['TRX', 'TRON', 'TRXUSDT', 'trx', 12],
  ['AVAX', 'Avalanche', 'AVAXUSDT', null, 13],
  ['SHIB', 'Shiba Inu', 'SHIBUSDT', null, 14],
  ['UNI', 'Uniswap', 'UNIUSDT', null, 15],
  ['ATOM', 'Cosmos', 'ATOMUSDT', null, 16],
  ['XLM', 'Stellar', 'XLMUSDT', null, 17],
  ['ETC', 'Ethereum Classic', 'ETCUSDT', null, 18],
  ['NEAR', 'NEAR Protocol', 'NEARUSDT', null, 19],
  ['APT', 'Aptos', 'APTUSDT', null, 20],
];

/** Crea tablas, catálogo de monedas y la cartera por defecto. */
export function aplicarEsquema(): void {
  ejecutar(DDL);
  migrarTransferencias();
  migrarTransferenciasCartera();

  // El catálogo inicial se siembra UNA vez: después el usuario lo gestiona
  // (pantalla Monedas) y las monedas eliminadas no deben reaparecer.
  if (valor("SELECT valor FROM ajustes WHERE clave = 'catalogo_sembrado'") === null) {
    for (const [sym, nom, par, chain, orden] of MONEDAS_INICIALES) {
      run(
        'INSERT OR IGNORE INTO coins (symbol, name, binance_pair, chain, sort_order) VALUES (?, ?, ?, ?, ?)',
        [sym, nom, par, chain, orden],
      );
    }
    run("INSERT OR REPLACE INTO ajustes (clave, valor) VALUES ('catalogo_sembrado', '1')");
  }

  if (Number(valor('SELECT COUNT(*) FROM carteras')) === 0) {
    run("INSERT INTO carteras (nombre, descripcion) VALUES ('Principal', 'Cartera principal')");
  }

  run(
    `INSERT INTO ajustes (clave, valor) VALUES ('version_esquema', ?)
     ON CONFLICT (clave) DO UPDATE SET valor = excluded.valor`,
    [String(VERSION_ESQUEMA)],
  );
}

/** Migración v2 → v3: columnas de traspaso entre carteras / entrada externa (en BD nueva ya existen). */
function migrarTransferenciasCartera(): void {
  const sqlTabla = String(valor("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'operations'") ?? '');
  if (!sqlTabla.includes('cartera_destino_id')) {
    ejecutar(`
      ALTER TABLE operations ADD COLUMN cartera_destino_id INTEGER NULL REFERENCES carteras (id) ON DELETE RESTRICT;
      ALTER TABLE operations ADD COLUMN transfer_id INTEGER NULL REFERENCES operations (id);
    `);
  }
  ejecutar('CREATE INDEX IF NOT EXISTS idx_op_transfer_id ON operations (transfer_id)');
}

/**
 * Migración v1 → v2: el CHECK de operations no admitía 'TRANSFER' (movimientos
 * entre wallets de la misma cartera). SQLite no puede alterar un CHECK, así que
 * la tabla se reconstruye copiando las filas, con las claves ajenas desactivadas
 * durante el intercambio. En una BD nueva el CHECK ya es v2 y no se toca nada.
 */
function migrarTransferencias(): void {
  const sqlTabla = valor("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'operations'");
  if (sqlTabla === null || String(sqlTabla).includes("'TRANSFER'")) {
    return;
  }
  const crearNueva = DDL_OPERATIONS.replace('CREATE TABLE IF NOT EXISTS operations', 'CREATE TABLE operations_nueva');
  ejecutar(`
    PRAGMA foreign_keys = OFF;
    BEGIN;
    ${crearNueva}
    INSERT INTO operations_nueva
      (id, cartera_id, coin_id, type, quantity, unit_price, fees, operation_date, notes, realized_profit, external_ref, created_at)
    SELECT id, cartera_id, coin_id, type, quantity, unit_price, fees, operation_date, notes, realized_profit, external_ref, created_at
      FROM operations;
    DROP TABLE operations;
    ALTER TABLE operations_nueva RENAME TO operations;
    COMMIT;
    PRAGMA foreign_keys = ON;
  `);
  // Los índices de operations cayeron con la tabla vieja: se recrean (IF NOT EXISTS).
  ejecutar(DDL);
}
