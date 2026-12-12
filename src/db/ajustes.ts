/** Ajustes clave/valor persistidos en la base de datos (sustituyen a config.php). */
import { q1, run } from './sqlite';

export const AJUSTES_DEFECTO = {
  moneda: 'EUR',             // moneda de visualización
  cartera: '',               // id de la cartera activa
  etherscan_api_key: '',     // BNB Chain (Etherscan API V2)
  trongrid_api_key: '',      // opcional: evita HTTP 429 en TronGrid
  limite_sync: '50',         // máx. transacciones a importar por sincronización
  fifo_calculado: 'cartera', // 'global' cuando los lotes guardados (sale_lots) ya se calcularon con el FIFO global
  pin_hash: '',              // PIN de bloqueo (PBKDF2); vacío = sin bloqueo
  bloqueo_tras: '1',         // minutos en segundo plano antes de volver a pedir el PIN
  bloqueo_huella: '0',       // '1' = permitir desbloqueo con huella (Android)
  plan_tramos: '{}',         // Planificación: tramos del ahorro editados, JSON { "2026": [{hasta, tipo}] }
  plan_otros: '{}',          // Planificación: otros ingresos del ahorro a mano, JSON { "2026": [{id, tipo, concepto, importe}] }
} as const;

/** Ajustes propios de este dispositivo: no viajan en las copias de seguridad. */
export const AJUSTES_LOCALES: ClaveAjuste[] = ['pin_hash', 'bloqueo_tras', 'bloqueo_huella'];

export type ClaveAjuste = keyof typeof AJUSTES_DEFECTO;

export function leerAjuste(clave: ClaveAjuste): string {
  const f = q1<{ valor: string | null }>('SELECT valor FROM ajustes WHERE clave = ?', [clave]);
  return f?.valor ?? AJUSTES_DEFECTO[clave];
}

export function guardarAjuste(clave: ClaveAjuste, valor: string): void {
  run(
    `INSERT INTO ajustes (clave, valor) VALUES (?, ?)
     ON CONFLICT (clave) DO UPDATE SET valor = excluded.valor`,
    [clave, valor],
  );
}
