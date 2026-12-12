/**
 * Copias de seguridad en JSON: exportación completa e importación
 * (reemplaza todos los datos). El mismo formato lo genera
 * tools/exportar_mysql.php a partir de la base de datos MySQL de la
 * versión PHP, para migrar los datos existentes.
 */
import { ahoraLocal } from '../core/fechas';
import { AJUSTES_LOCALES } from './ajustes';
import { aplicarEsquema } from './esquema';
import { q, run, tx } from './sqlite';

const esAjusteLocal = (clave: unknown) => (AJUSTES_LOCALES as string[]).includes(String(clave));

export const FORMATO_RESPALDO = 'cripto-cartera-respaldo';

/** Tablas en orden de dependencias (padres primero) y sus columnas. */
const TABLAS: Record<string, string[]> = {
  carteras: ['id', 'nombre', 'descripcion', 'creada'],
  coins: ['id', 'symbol', 'name', 'binance_pair', 'chain', 'active', 'last_price', 'price_updated_at', 'sort_order'],
  operations: ['id', 'cartera_id', 'coin_id', 'type', 'quantity', 'unit_price', 'fees', 'operation_date', 'notes',
    'realized_profit', 'external_ref', 'created_at', 'cartera_destino_id', 'transfer_id'],
  sale_lots: ['id', 'sale_id', 'buy_id', 'quantity'],
  transfer_lots: ['id', 'transfer_id', 'buy_id', 'quantity'],
  direcciones: ['id', 'cartera_id', 'coin_id', 'address', 'etiqueta', 'ultima_sincronizacion', 'resultado_ultima', 'creada'],
  precio_historico: ['par', 'fecha', 'price_usdt', 'price_eur', 'actualizado'],
  ajustes: ['clave', 'valor'],
};

export interface Respaldo {
  formato: string;
  version: number;
  origen?: string;
  exportado: string;
  tablas: Record<string, Record<string, unknown>[]>;
}

export function exportarRespaldo(): Respaldo {
  const tablas: Respaldo['tablas'] = {};
  for (const [t, cols] of Object.entries(TABLAS)) {
    tablas[t] = q(`SELECT ${cols.join(', ')} FROM ${t}`);
  }
  // El PIN y el bloqueo son del dispositivo: restaurar la copia en otro no debe bloquearlo
  tablas.ajustes = tablas.ajustes.filter(f => !esAjusteLocal(f.clave));
  return { formato: FORMATO_RESPALDO, version: 1, origen: 'app', exportado: ahoraLocal(), tablas };
}

/** Valida y reemplaza todos los datos por los del respaldo. Devuelve un resumen. */
export function importarRespaldo(datos: unknown): Record<string, number> {
  const r = datos as Respaldo;
  if (!r || typeof r !== 'object' || r.formato !== FORMATO_RESPALDO || typeof r.tablas !== 'object') {
    throw new Error('El archivo no es una copia de seguridad de Cripto Cartera Fiscal FIFO.');
  }
  for (const t of ['carteras', 'coins', 'operations', 'sale_lots']) {
    if (!Array.isArray(r.tablas[t])) {
      throw new Error('Copia de seguridad incompleta: falta la tabla «' + t + '».');
    }
  }

  const resumen: Record<string, number> = {};
  tx(() => {
    const orden = Object.keys(TABLAS);
    for (const t of [...orden].reverse()) {
      if (t === 'ajustes') {
        if (!Array.isArray(r.tablas.ajustes)) continue; // conserva los ajustes actuales
        // Conserva el PIN y el bloqueo de ESTE dispositivo
        run(`DELETE FROM ajustes WHERE clave NOT IN (${AJUSTES_LOCALES.map(() => '?').join(', ')})`, AJUSTES_LOCALES);
        continue;
      }
      run(`DELETE FROM ${t}`);
    }
    for (const t of orden) {
      let filas = r.tablas[t];
      if (!Array.isArray(filas)) continue;
      if (t === 'ajustes') filas = filas.filter(f => !esAjusteLocal((f as Record<string, unknown>).clave));
      const cols = TABLAS[t];
      const sql = `INSERT INTO ${t} (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`;
      for (const f of filas) {
        run(sql, cols.map(c => {
          const v = (f as Record<string, unknown>)[c];
          return v === undefined || v === null ? null : typeof v === 'number' ? v : String(v);
        }));
      }
      resumen[t] = filas.length;
    }
    // Catálogo de monedas nuevo y cartera por defecto si faltan
    aplicarEsquema();
  });
  return resumen;
}
