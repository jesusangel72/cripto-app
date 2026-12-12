/** Migración v1 → v2: el CHECK de operations pasa a admitir TRANSFER. */
import { describe, expect, it } from 'vitest';
import { VERSION_ESQUEMA, aplicarEsquema } from '../src/db/esquema';
import { abrir, ejecutar, iniciarMotor, q1, run, valor } from '../src/db/sqlite';

/** Crea una BD con el esquema v1 (CHECK sin TRANSFER) y una compra dentro. */
function bdAntigua(): { carteraId: number; coinId: number; opId: number } {
  ejecutar(`
    CREATE TABLE carteras (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      nombre      TEXT    NOT NULL UNIQUE,
      descripcion TEXT    NULL,
      creada      TEXT    NOT NULL DEFAULT (datetime('now','localtime'))
    );
    CREATE TABLE coins (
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
    CREATE TABLE operations (
      id              INTEGER PRIMARY KEY AUTOINCREMENT,
      cartera_id      INTEGER NOT NULL REFERENCES carteras (id) ON DELETE RESTRICT,
      coin_id         INTEGER NOT NULL REFERENCES coins (id) ON DELETE CASCADE,
      type            TEXT    NOT NULL CHECK (type IN ('BUY','SELL')),
      quantity        REAL    NOT NULL,
      unit_price      REAL    NOT NULL,
      fees            REAL    NOT NULL DEFAULT 0,
      operation_date  TEXT    NOT NULL,
      notes           TEXT    NULL,
      realized_profit REAL    NULL,
      external_ref    TEXT    NULL,
      created_at      TEXT    NOT NULL DEFAULT (datetime('now','localtime')),
      UNIQUE (cartera_id, external_ref)
    );
    CREATE INDEX idx_op_coin_fecha ON operations (coin_id, operation_date);
  `);
  const carteraId = run("INSERT INTO carteras (nombre) VALUES ('Antigua')").id;
  const coinId = run("INSERT INTO coins (symbol, name, binance_pair) VALUES ('BTC', 'Bitcoin', 'BTCUSDT')").id;
  const opId = run(
    "INSERT INTO operations (cartera_id, coin_id, type, quantity, unit_price, fees, operation_date) VALUES (?, ?, 'BUY', 1, 50000, 0, '2026-01-01 00:00:00')",
    [carteraId, coinId],
  ).id;
  return { carteraId, coinId, opId };
}

describe('Migración de esquema v1 → v2 (TRANSFER)', () => {
  it('reconstruye operations conservando los datos y admite transferencias', async () => {
    await iniciarMotor();
    abrir();
    const { carteraId, coinId, opId } = bdAntigua();

    aplicarEsquema();

    // El CHECK de la tabla reconstruida admite TRANSFER
    const sqlTabla = String(valor("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'operations'"));
    expect(sqlTabla).toContain("'TRANSFER'");

    // La compra previa sobrevive intacta
    const op = q1<{ id: number; type: string; quantity: number; cartera_id: number; coin_id: number }>(
      'SELECT id, type, quantity, cartera_id, coin_id FROM operations WHERE id = ?', [opId],
    );
    expect(op).toEqual({ id: opId, type: 'BUY', quantity: 1, cartera_id: carteraId, coin_id: coinId });

    // Ahora se puede insertar una transferencia y los índices siguen ahí
    run(
      "INSERT INTO operations (cartera_id, coin_id, type, quantity, unit_price, fees, operation_date) VALUES (?, ?, 'TRANSFER', 1, 50000, 0, '2026-01-02 00:00:00')",
      [carteraId, coinId],
    );
    expect(Number(valor("SELECT COUNT(*) FROM operations WHERE type = 'TRANSFER'"))).toBe(1);
    expect(valor("SELECT COUNT(*) FROM sqlite_master WHERE type = 'index' AND name = 'idx_op_coin_fecha'")).toBe(1);

    // Idempotente: reaplicar el esquema no cambia nada ni duplica catálogo
    const nOps = Number(valor('SELECT COUNT(*) FROM operations'));
    const nCoins = Number(valor('SELECT COUNT(*) FROM coins'));
    aplicarEsquema();
    expect(Number(valor('SELECT COUNT(*) FROM operations'))).toBe(nOps);
    expect(Number(valor('SELECT COUNT(*) FROM coins'))).toBe(nCoins);
    expect(String(valor("SELECT valor FROM ajustes WHERE clave = 'version_esquema'"))).toBe(String(VERSION_ESQUEMA));
  });
});
