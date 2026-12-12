/** Gestión de carteras: crear, renombrar, eliminar y activar (port de carteras.php). */
import { q, q1, run, valor } from '../../db/sqlite';
import { ErrorValidacion } from '../../core/estado';
import { fechaCorta } from '../../core/fechas';
import { e } from '../../core/formato';
import { cambiarCartera, carteraActual } from '../../core/preferencias';
import { ir, refrescar, type Pagina } from '../app';
import { confirmar, pedirTexto } from '../dialogo';

function crearCartera(nombre: string, descripcion: string | null): number {
  if (nombre === '') throw new ErrorValidacion('El nombre de la cartera es obligatorio.');
  if (q1('SELECT id FROM carteras WHERE nombre = ?', [nombre])) throw new ErrorValidacion('Ya existe una cartera con ese nombre.');
  return run('INSERT INTO carteras (nombre, descripcion) VALUES (?, ?)', [nombre, descripcion]).id;
}

function renombrarCartera(id: number, nombre: string): void {
  if (!(id > 0) || nombre === '') throw new ErrorValidacion('Datos incompletos.');
  if (q1('SELECT id FROM carteras WHERE nombre = ? AND id <> ?', [nombre, id])) throw new ErrorValidacion('Ya existe una cartera con ese nombre.');
  run('UPDATE carteras SET nombre = ? WHERE id = ?', [nombre, id]);
}

function eliminarCartera(id: number): void {
  if (Number(valor('SELECT COUNT(*) FROM operations WHERE cartera_id = ?', [id])) > 0) {
    throw new ErrorValidacion('No se puede eliminar: la cartera tiene operaciones. Elimínalas primero o vacía la cartera.');
  }
  run('DELETE FROM carteras WHERE id = ?', [id]);
  // Si era la activa, carteraActual() elige otra; si no, la activa no cambia
}

export async function paginaCarteras(): Promise<Pagina> {
  const activa = carteraActual();
  const carteras = q<{ id: number; nombre: string; descripcion: string | null; creada: string; n_ops: number; n_dirs: number }>(
    `SELECT c.*,
            (SELECT COUNT(*) FROM operations o WHERE o.cartera_id = c.id) AS n_ops,
            (SELECT COUNT(*) FROM direcciones d WHERE d.cartera_id = c.id) AS n_dirs
     FROM carteras c ORDER BY c.nombre`,
  );

  const html = `
<div class="alert alert-error" id="cart-error" hidden></div>
<section class="panel">
  <h2>Mis carteras</h2>
  <div class="table-wrap">
  <table class="tabla">
    <thead><tr><th>Nombre</th><th class="col-opt">Descripción</th><th class="num">Ops</th><th class="num col-opt">Wallets</th><th class="col-opt">Creada</th><th></th></tr></thead>
    <tbody>
    ${carteras.map(c => {
      const esActiva = c.id === activa.id;
      return `<tr class="${esActiva ? 'fila-activa' : ''}">
        <td><b>${e(c.nombre)}</b>${esActiva ? ' <span class="badge badge-buy">ACTIVA</span>' : ''}</td>
        <td class="muted col-opt">${e(c.descripcion ?? '')}</td>
        <td class="num">${c.n_ops}</td>
        <td class="num col-opt">${c.n_dirs}</td>
        <td class="muted col-opt">${e(fechaCorta(c.creada))}</td>
        <td class="num acciones-op"><div class="acciones-cartera">
          ${esActiva ? '' : `<button type="button" class="btn btn-mini js-activar" data-id="${c.id}">Activar</button>`}
          <button type="button" class="btn btn-mini js-renombra" data-id="${c.id}" data-nombre="${e(c.nombre)}">Renombrar</button>
          <button type="button" class="btn btn-mini btn-danger js-elimina" data-id="${c.id}" data-nombre="${e(c.nombre)}" title="Eliminar cartera">✕</button>
        </div></td>
      </tr>`;
    }).join('')}
    </tbody>
  </table>
  </div>
</section>

<section class="panel">
  <h2>Nueva cartera</h2>
  <form id="form-cartera" class="form-grid">
    <label>Nombre <input type="text" name="nombre" maxlength="60" required placeholder="p. ej. Trading a largo plazo"></label>
    <label>Descripción <input type="text" name="descripcion" maxlength="255" placeholder="Opcional"></label>
    <div class="span-2 form-actions"><button type="submit" class="btn btn-primary">Crear cartera</button></div>
  </form>
</section>`;

  return {
    titulo: 'Carteras',
    subtitulo: 'Crea y organiza distintos portfolios',
    html,
    montar(raiz) {
      const errBox = raiz.querySelector<HTMLElement>('#cart-error')!;
      const conError = async (fn: () => void | Promise<void>) => {
        errBox.hidden = true;
        try {
          await fn();
        } catch (err) {
          errBox.textContent = (err as Error).message;
          errBox.hidden = false;
          window.scrollTo(0, 0);
        }
      };

      raiz.querySelector<HTMLFormElement>('#form-cartera')!.addEventListener('submit', ev => {
        ev.preventDefault();
        const fd = new FormData(ev.target as HTMLFormElement);
        void conError(() => {
          const id = crearCartera(String(fd.get('nombre') ?? '').trim(), String(fd.get('descripcion') ?? '').trim() || null);
          cambiarCartera(id);
          ir('');
        });
      });
      raiz.querySelectorAll<HTMLButtonElement>('.js-activar').forEach(b => b.addEventListener('click', () => {
        cambiarCartera(parseInt(b.dataset.id ?? '0', 10));
        ir('');
      }));
      raiz.querySelectorAll<HTMLButtonElement>('.js-renombra').forEach(b => b.addEventListener('click', async () => {
        const nombre = await pedirTexto('Nuevo nombre de la cartera', b.dataset.nombre ?? '');
        if (!nombre || !nombre.trim()) return;
        void conError(async () => {
          renombrarCartera(parseInt(b.dataset.id ?? '0', 10), nombre.trim());
          await refrescar();
        });
      }));
      raiz.querySelectorAll<HTMLButtonElement>('.js-elimina').forEach(b => b.addEventListener('click', async () => {
        if (!(await confirmar('¿Eliminar la cartera «' + (b.dataset.nombre ?? '') + '» y sus wallets asociadas?', 'Eliminar', true))) return;
        void conError(async () => {
          eliminarCartera(parseInt(b.dataset.id ?? '0', 10));
          await refrescar();
        });
      }));
    },
  };
}
