/**
 * Ajustes (sustituye a config.php e install.php): claves de API, límite de
 * sincronización, copias de seguridad, datos de ejemplo y borrado total.
 */
import { guardarAjuste, leerAjuste } from '../../db/ajustes';
import { aplicarEsquema } from '../../db/esquema';
import { exportarRespaldo, importarRespaldo } from '../../db/respaldo';
import { run, valor } from '../../db/sqlite';
import { cargarDatosDemo, hayOperaciones } from '../../core/demo';
import { hoyYmd } from '../../core/fechas';
import { recalcularTodo, sincronizarModoFifo } from '../../core/fifo';
import { e } from '../../core/formato';
import { cargarPreferencias } from '../../core/preferencias';
import { establecerPin, hayPin, huellaActivada, minutosBloqueo, quitarPin, validarFormatoPin, verificarPin } from '../../core/seguridad';
import { elegirArchivoTexto, entregarArchivo, escritorio, esNativo, sincronizarBarrasSistema } from '../../plataforma';
import { guardarAhora } from '../../persistencia';
import { ir, refrescar, type Pagina } from '../app';
import { AVISO_PIN, biometriaSoportada, estadoHuella, nombreBiometria, pedirHuella, ultimoErrorHuella } from '../bloqueo';
import { confirmar, dialogoFormulario } from '../dialogo';
import { toast } from '../toast';

/** Tema por dispositivo (localStorage): index.html lo aplica antes de pintar. */
const CLAVE_TEMA = 'cripto-tema';
function temaGuardado(): string {
  try {
    return localStorage.getItem(CLAVE_TEMA) ?? '';
  } catch {
    return '';
  }
}

const campoPin = (nombre: string, etiqueta: string) => `<label class="span-2">${etiqueta}
  <input type="password" name="${nombre}" inputmode="numeric" pattern="[0-9]*" maxlength="8" autocomplete="off" required>
</label>`;

/** Comprueba el PIN actual (con la espera tras varios fallos); lanza si no es correcto. */
async function exigirPinActual(pin: string): Promise<void> {
  const r = await verificarPin(pin);
  if (!r.ok) {
    throw new Error(r.esperaMs > 0 ? 'Demasiados intentos. Espera ' + Math.ceil(r.esperaMs / 1000) + ' s.' : 'El PIN actual no es correcto.');
  }
}

function pinNuevo(fd: FormData): string {
  const a = String(fd.get('nuevo') ?? '');
  validarFormatoPin(a);
  if (a !== String(fd.get('repetir') ?? '')) throw new Error('Los dos PIN nuevos no coinciden.');
  return a;
}

function montarSeguridad(raiz: HTMLElement, avisar: (msg: string, error?: boolean) => void): void {
  raiz.querySelector('#btn-activar-pin')?.addEventListener('click', async () => {
    const ok = await dialogoFormulario('Activar PIN',
      campoPin('nuevo', 'PIN nuevo (4 a 8 dígitos)') + campoPin('repetir', 'Repite el PIN'),
      async fd => {
        await establecerPin(pinNuevo(fd));
        await guardarAhora();
      }, 'Activar');
    if (ok) {
      await refrescar();
      avisar('PIN activado. Se pedirá al abrir la app.');
    }
  });

  raiz.querySelector('#btn-cambiar-pin')?.addEventListener('click', async () => {
    const ok = await dialogoFormulario('Cambiar PIN',
      campoPin('actual', 'PIN actual') + campoPin('nuevo', 'PIN nuevo (4 a 8 dígitos)') + campoPin('repetir', 'Repite el PIN nuevo'),
      async fd => {
        const nuevo = pinNuevo(fd);
        await exigirPinActual(String(fd.get('actual') ?? ''));
        await establecerPin(nuevo);
        await guardarAhora();
      }, 'Cambiar');
    if (ok) avisar('PIN cambiado.');
  });

  raiz.querySelector('#btn-quitar-pin')?.addEventListener('click', async () => {
    const ok = await dialogoFormulario('Quitar PIN', campoPin('actual', 'PIN actual'), async fd => {
      await exigirPinActual(String(fd.get('actual') ?? ''));
      quitarPin();
      await guardarAhora();
    }, 'Quitar PIN');
    if (ok) {
      await refrescar();
      avisar('PIN desactivado: la app ya no está bloqueada.');
    }
  });

  const form = raiz.querySelector<HTMLFormElement>('#form-bloqueo');
  if (!form) return;
  form.querySelector<HTMLSelectElement>('select[name="bloqueo_tras"]')!.addEventListener('change', ev => {
    guardarAjuste('bloqueo_tras', (ev.target as HTMLSelectElement).value);
  });
  const chkHuella = form.querySelector<HTMLInputElement>('input[name="bloqueo_huella"]');
  if (!chkHuella) return; // navegador y escritorio: solo PIN
  const motivo = raiz.querySelector<HTMLElement>('#motivo-huella')!;
  void estadoHuella().then(r => {
    chkHuella.disabled = !r.disponible;
    motivo.textContent = r.disponible
      ? 'Al abrir la app se pedirá ' + nombreBiometria + '; el PIN sigue sirviendo siempre.'
      : r.motivo;
    if (!r.disponible && chkHuella.checked) {
      // Activada antes pero ya no disponible (p. ej. se borraron las huellas): se desactiva
      chkHuella.checked = false;
      guardarAjuste('bloqueo_huella', '0');
    }
  });
  chkHuella.addEventListener('change', async () => {
    if (chkHuella.checked && !(await pedirHuella(esNativo ? 'Confirma tu huella para activarla' : 'Confirma tu identidad para activar Windows Hello en Cripto Cartera Fiscal FIFO'))) {
      chkHuella.checked = false;
      avisar('No se pudo verificar ' + nombreBiometria + ': no se ha activado.' + (ultimoErrorHuella ? ' (' + ultimoErrorHuella + ')' : ''), true);
      return;
    }
    guardarAjuste('bloqueo_huella', chkHuella.checked ? '1' : '0');
  });
}

export async function paginaAjustes(): Promise<Pagina> {
  const nOps = Number(valor('SELECT COUNT(*) FROM operations'));
  const nCarteras = Number(valor('SELECT COUNT(*) FROM carteras'));
  const nPrecios = Number(valor('SELECT COUNT(*) FROM precio_historico'));
  const pin = hayPin();

  const html = `
<div class="alert alert-ok" id="ajustes-ok" hidden></div>
<div class="alert alert-error" id="ajustes-error" hidden style="white-space: pre-line"></div>

<section class="panel">
  <h2>Claves de API (importación de wallets)</h2>
  <form id="form-claves" class="form-grid" autocomplete="off">
    <label>Clave de Etherscan (BNB Chain)
      <input type="text" name="etherscan_api_key" value="${e(leerAjuste('etherscan_api_key'))}" placeholder="Obligatoria para BNB" autocapitalize="off" spellcheck="false">
    </label>
    <label>Clave de TronGrid (opcional)
      <input type="text" name="trongrid_api_key" value="${e(leerAjuste('trongrid_api_key'))}" placeholder="Evita límites HTTP 429" autocapitalize="off" spellcheck="false">
    </label>
    <label>Máx. transacciones por sincronización
      <input type="number" name="limite_sync" min="1" max="1000" step="1" value="${e(leerAjuste('limite_sync'))}">
    </label>
    <div class="span-2 form-actions"><button type="submit" class="btn btn-primary">Guardar ajustes</button></div>
  </form>
  <p class="muted small">Claves gratuitas en etherscan.io y trongrid.io. BTC, ETH, SOL y ADA usan APIs públicas sin clave.</p>
</section>

<section class="panel">
  <h2>Apariencia</h2>
  <form id="form-tema" class="form-grid">
    <label>Tema
      <select name="tema">
        <option value="">Automático (el del sistema)</option>
        <option value="oscuro"${temaGuardado() === 'oscuro' ? ' selected' : ''}>Oscuro</option>
        <option value="claro"${temaGuardado() === 'claro' ? ' selected' : ''}>Claro</option>
      </select>
    </label>
  </form>
</section>

<section class="panel">
  <h2>Seguridad</h2>
  ${pin ? `
  <p class="muted small">🔒 La app pide un PIN al abrirse.</p>
  <form id="form-bloqueo" class="form-grid">
    <label>Volver a pedir el PIN al regresar a la app tras…
      <select name="bloqueo_tras">
        ${[[0, 'salir de ella (siempre)'], [1, '1 minuto'], [5, '5 minutos'], [15, '15 minutos']].map(([v, t]) =>
          `<option value="${v}"${minutosBloqueo() === v ? ' selected' : ''}>${t}</option>`).join('')}
      </select>
    </label>
    ${biometriaSoportada ? `<label class="check" id="fila-huella">
      <span><input type="checkbox" name="bloqueo_huella"${huellaActivada() ? ' checked' : ''} disabled> Desbloquear también con ${nombreBiometria}</span>
      <span class="muted small" id="motivo-huella">Comprobando ${nombreBiometria}…</span>
    </label>` : ''}
  </form>
  <div class="form-actions">
    <button type="button" class="btn" id="btn-cambiar-pin">Cambiar PIN</button>
    <button type="button" class="btn btn-danger" id="btn-quitar-pin">Quitar PIN</button>
  </div>` : `
  <p class="muted small">Protege el acceso a la app con un PIN de 4 a 8 dígitos${esNativo ? ' (y la huella, si tu móvil la tiene)' : biometriaSoportada ? ' (y Windows Hello, si lo tienes configurado)' : ''}.</p>
  <div class="form-actions"><button type="button" class="btn btn-primary" id="btn-activar-pin">Activar PIN</button></div>`}
  <p class="muted small">${AVISO_PIN} Si lo olvidas no se puede recuperar: tendrías que borrar los datos y restaurar una copia.
  El PIN no se incluye en las copias de seguridad.</p>
</section>

<section class="panel">
  <h2>Copia de seguridad</h2>
  <p class="muted small">Los datos se guardan solo en este dispositivo (${nCarteras} cartera(s), ${nOps} operación(es),
  ${nPrecios} cierres de precio en caché). Exporta una copia para pasarla a otro dispositivo o para no perderla.</p>
  <div class="form-actions">
    <button type="button" class="btn btn-primary" id="btn-exportar">⤓ Exportar copia (JSON)</button>
    <button type="button" class="btn" id="btn-importar">⤒ Importar copia…</button>
  </div>
  <p class="muted small">Importar <b>reemplaza todos los datos</b> de este dispositivo. Para migrar desde la versión PHP,
  genera el archivo con <code>tools/exportar_mysql.php</code> (ver README) e impórtalo aquí.</p>
</section>

<section class="panel">
  <h2>Datos</h2>
  <div class="form-actions">
    ${!hayOperaciones() ? '<button type="button" class="btn" id="btn-demo">Cargar datos de ejemplo</button>' : ''}
    ${hayOperaciones() ? '<button type="button" class="btn" id="btn-recalcular-fifo">⟳ Recalcular FIFO (todas las monedas)</button>' : ''}
    <button type="button" class="btn btn-danger" id="btn-borrar">Borrar todos los datos</button>
  </div>
  <p class="muted small">Los datos de ejemplo incluyen compras y ventas de BTC, ETH, SOL, ADA, DOGE y LINK,
  con una venta de BTC que consume dos lotes para verificar el cálculo FIFO.
  ⟳ Recalcular FIFO reasigna los lotes consumidos por cada venta en orden cronológico
  (FIFO global, en todas las carteras).</p>
</section>

<section class="panel">
  <h2>Acerca de</h2>
  <p class="muted small">Cripto Cartera Fiscal FIFO ${e(__APP_VERSION__)} · ${escritorio ? 'escritorio' : esNativo ? 'app nativa' : 'navegador'} · SQLite local.
  Precios: API pública de Binance. Sin servidor ni cuentas: nada sale del dispositivo salvo las consultas
  de precios y de las direcciones públicas que sincronices.</p>
</section>`;

  return {
    titulo: 'Ajustes',
    subtitulo: 'Configuración, copias de seguridad y datos',
    html,
    montar(raiz) {
      const ok = raiz.querySelector<HTMLElement>('#ajustes-ok')!;
      const ko = raiz.querySelector<HTMLElement>('#ajustes-error')!;
      const avisar = (msg: string, error = false) => {
        ok.hidden = error;
        ko.hidden = !error;
        (error ? ko : ok).textContent = msg;
        window.scrollTo(0, 0);
      };

      raiz.querySelector<HTMLSelectElement>('#form-tema select')!.addEventListener('change', ev => {
        const tema = (ev.target as HTMLSelectElement).value;
        try {
          if (tema) localStorage.setItem(CLAVE_TEMA, tema);
          else localStorage.removeItem(CLAVE_TEMA);
        } catch {
          // sin almacenamiento: se aplica solo en esta sesión
        }
        if (tema) document.documentElement.dataset.tema = tema;
        else delete document.documentElement.dataset.tema;
        sincronizarBarrasSistema();
      });

      montarSeguridad(raiz, avisar);

      raiz.querySelector<HTMLFormElement>('#form-claves')!.addEventListener('submit', ev => {
        ev.preventDefault();
        const fd = new FormData(ev.target as HTMLFormElement);
        guardarAjuste('etherscan_api_key', String(fd.get('etherscan_api_key') ?? '').trim());
        guardarAjuste('trongrid_api_key', String(fd.get('trongrid_api_key') ?? '').trim());
        const lim = Math.min(1000, Math.max(1, parseInt(String(fd.get('limite_sync') ?? '50'), 10) || 50));
        guardarAjuste('limite_sync', String(lim));
        avisar('Ajustes guardados.');
      });

      raiz.querySelector('#btn-exportar')!.addEventListener('click', async () => {
        try {
          await guardarAhora();
          const json = JSON.stringify(exportarRespaldo());
          await entregarArchivo('cripto-cartera_' + hoyYmd() + '.json', json, 'application/json');
        } catch (err) {
          avisar('No se pudo exportar: ' + (err as Error).message, true);
        }
      });

      raiz.querySelector('#btn-importar')!.addEventListener('click', async () => {
        let texto: string | null;
        try {
          texto = await elegirArchivoTexto('application/json,.json');
        } catch (err) {
          avisar((err as Error).message, true);
          return;
        }
        if (texto === null) return;
        let datos: unknown;
        try {
          datos = JSON.parse(texto.replace(/^﻿/, ''));
        } catch (err) {
          avisar('El archivo no es un JSON válido (' + texto.length + ' caracteres leídos: '
            + (err as Error).message + ').', true);
          return;
        }
        if (!(await confirmar('Se reemplazarán TODOS los datos de este dispositivo por los de la copia. ¿Continuar?', 'Reemplazar datos', true))) return;
        try {
          const r = importarRespaldo(datos);
          cargarPreferencias();
          sincronizarModoFifo(); // la copia puede venir calculada con otro modo FIFO
          await guardarAhora();
          toast('Copia importada: ' + (r.carteras ?? 0) + ' cartera(s), ' + (r.operations ?? 0) + ' operación(es), '
            + (r.direcciones ?? 0) + ' dirección(es).', 'ok');
          ir('');
        } catch (err) {
          avisar('No se pudo importar: ' + (err as Error).message, true);
        }
      });

      raiz.querySelector('#btn-demo')?.addEventListener('click', async () => {
        try {
          const n = cargarDatosDemo();
          toast('Datos de ejemplo cargados (' + n + ' operaciones, FIFO calculado).', 'ok');
          ir('');
        } catch (err) {
          avisar((err as Error).message, true);
        }
      });

      raiz.querySelector('#btn-recalcular-fifo')?.addEventListener('click', async () => {
        if (!(await confirmar('¿Recalcular el FIFO de TODAS las monedas y carteras?\n\n'
          + 'Se reasignarán los lotes consumidos por cada venta según el orden cronológico de las operaciones.', 'Recalcular'))) return;
        try {
          const r = recalcularTodo();
          await guardarAhora();
          const avisosTxt = r.avisos.length ? '\n\nAvisos:\n' + r.avisos.join('\n') : '';
          toast('FIFO recalculado: ' + r.ventas + ' venta(s) procesadas.' + avisosTxt, r.avisos.length ? 'warn' : 'ok');
          await refrescar();
        } catch (err) {
          avisar('No se pudo recalcular: ' + (err as Error).message, true);
        }
      });

      raiz.querySelector('#btn-borrar')!.addEventListener('click', async () => {
        if (!(await confirmar('¿Borrar TODAS las carteras, operaciones y direcciones de este dispositivo?', 'Borrar todo', true))) return;
        if (!(await confirmar('Esta acción no se puede deshacer. Si no has exportado una copia, se perderán. ¿Borrar definitivamente?', 'Borrar definitivamente', true))) return;
        for (const t of ['transfer_lots', 'sale_lots', 'direcciones', 'operations', 'carteras', 'precio_historico']) {
          run(`DELETE FROM ${t}`);
        }
        guardarAjuste('cartera', '');
        aplicarEsquema();
        await guardarAhora();
        await refrescar();
        avisar('Datos borrados.');
      });
    },
  };
}
