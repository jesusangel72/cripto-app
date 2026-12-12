/**
 * Diálogo para pedir un texto (sustituye a window.prompt(), que no existe en algunos entornos).
 * Devuelve el texto o null si se cancela.
 */
import { e } from '../core/formato';

/**
 * Diálogo con un formulario. `alEnviar` recibe los datos; si lanza, el error
 * se muestra dentro del diálogo y este sigue abierto. Resuelve true al
 * guardar y false al cancelar.
 */
export function dialogoFormulario(
  titulo: string,
  camposHtml: string,
  alEnviar: (datos: FormData) => Promise<void>,
  textoBoton = 'Guardar',
  alAbrir?: (form: HTMLFormElement) => void,
): Promise<boolean> {
  return new Promise(resolver => {
    const dlg = document.createElement('dialog');
    dlg.className = 'dialogo';
    dlg.innerHTML = `<form class="form-grid" novalidate>
      <h2 class="span-2">${e(titulo)}</h2>
      ${camposHtml}
      <div class="alert alert-error span-2" data-error hidden></div>
      <div class="span-2 form-actions">
        <button type="submit" class="btn btn-primary">${e(textoBoton)}</button>
        <button type="button" class="btn" data-cancelar>Cancelar</button>
      </div>
    </form>`;
    document.body.appendChild(dlg);
    const form = dlg.querySelector('form')!;
    const error = dlg.querySelector<HTMLElement>('[data-error]')!;
    const enviar = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    let guardado = false;

    dlg.querySelector('[data-cancelar]')!.addEventListener('click', () => dlg.close());
    dlg.addEventListener('close', () => {
      dlg.remove();
      resolver(guardado);
    });
    form.addEventListener('submit', async ev => {
      ev.preventDefault();
      error.hidden = true;
      enviar.disabled = true;
      try {
        await alEnviar(new FormData(form));
        guardado = true;
        dlg.close();
      } catch (err) {
        error.textContent = (err as Error).message;
        error.hidden = false;
        enviar.disabled = false;
      }
    });
    alAbrir?.(form);
    dlg.showModal();
    form.querySelector<HTMLInputElement>('input:not([type=hidden])')?.focus();
  });
}

/**
 * Confirmación con el estilo de la app (sustituye a window.confirm()).
 * Resuelve true solo si se pulsa el botón de aceptar; Esc o Cancelar = false.
 */
export function confirmar(texto: string, textoBoton = 'Aceptar', peligro = false): Promise<boolean> {
  return new Promise(resolver => {
    const dlg = document.createElement('dialog');
    dlg.className = 'dialogo';
    dlg.innerHTML = `<form method="dialog">
      <p class="dialogo-texto">${e(texto)}</p>
      <div class="form-actions">
        <button type="submit" class="btn ${peligro ? 'btn-danger' : 'btn-primary'}" value="ok">${e(textoBoton)}</button>
        <button type="submit" class="btn" value="">Cancelar</button>
      </div>
    </form>`;
    document.body.appendChild(dlg);
    dlg.addEventListener('close', () => {
      dlg.remove();
      resolver(dlg.returnValue === 'ok');
    });
    dlg.showModal();
    // En acciones destructivas el foco empieza en Cancelar: Intro no borra por accidente
    dlg.querySelector<HTMLButtonElement>(peligro ? 'button[value=""]' : 'button[value="ok"]')!.focus();
  });
}

export function pedirTexto(titulo: string, valorInicial = '', maxLength = 60): Promise<string | null> {
  return new Promise(resolver => {
    const dlg = document.createElement('dialog');
    dlg.className = 'dialogo';
    dlg.innerHTML = `<form method="dialog">
      <label>${e(titulo)}<input type="text" name="valor" maxlength="${maxLength}" value="${e(valorInicial)}" required></label>
      <div class="form-actions">
        <button type="submit" class="btn btn-primary" value="ok">Aceptar</button>
        <button type="button" class="btn" data-cancelar>Cancelar</button>
      </div>
    </form>`;
    document.body.appendChild(dlg);
    const input = dlg.querySelector('input')!;
    dlg.querySelector('[data-cancelar]')!.addEventListener('click', () => dlg.close(''));
    dlg.addEventListener('close', () => {
      const ok = dlg.returnValue === 'ok';
      dlg.remove();
      resolver(ok ? input.value : null);
    });
    dlg.showModal();
    input.select();
  });
}
