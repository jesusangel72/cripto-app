/** Estado de la sesión en memoria (se persiste en la tabla `ajustes`). */
export type Moneda = 'EUR' | 'USD';

export const estado = {
  moneda: 'EUR' as Moneda,
  /** Pantallas siempre en EUR (Fiscal): no se persiste, solo dura el renderizado. */
  eurForzado: false,
  /** Modo privado (icono del ojo): oculta importes y cantidades; se guarda en localStorage. */
  privado: (() => {
    try {
      return localStorage.getItem('cripto-privado') === '1';
    } catch {
      return false;
    }
  })(),
};

/** Error de validación de datos del usuario (equivale a InvalidArgumentException). */
export class ErrorValidacion extends Error {
  constructor(mensaje: string) {
    super(mensaje);
    this.name = 'ErrorValidacion';
  }
}
