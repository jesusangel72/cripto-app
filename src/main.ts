/** Arranque: motor SQLite, base de datos persistida, esquema y enrutador. */
import './estilos.css';
import './movil.css';
import { App } from '@capacitor/app';
import wasmUrl from 'sql.js/dist/sql-wasm.wasm?url';
import { aplicarEsquema } from './db/esquema';
import { abrir, alModificar, iniciarMotor } from './db/sqlite';
import { sincronizarModoFifo } from './core/fifo';
import { cargarPreferencias } from './core/preferencias';
import { guardarAhora, marcarCambio } from './persistencia';
import { cargarBaseDatos, escritorio, esNativo, sincronizarBarrasSistema } from './plataforma';
import { iniciarRouter } from './ui/app';
import { bloquear, vigilarSegundoPlano } from './ui/bloqueo';

// Navegación como barra inferior en pantallas estrechas y, en la app nativa (Android),
// siempre, sea cual sea el ancho (tablets, plegables o pantalla apaisada superan los 720px)
const estrecha = matchMedia('(max-width: 720px)');
const marcarTabBar = () => document.body.classList.toggle('tab-bar', esNativo || estrecha.matches);
marcarTabBar();
estrecha.addEventListener('change', marcarTabBar);

// Iconos de las barras del sistema acordes al tema, también si cambia el del dispositivo
sincronizarBarrasSistema();
matchMedia('(prefers-color-scheme: light)').addEventListener('change', sincronizarBarrasSistema);

async function arrancar(): Promise<void> {
  await iniciarMotor(() => wasmUrl);
  abrir(await cargarBaseDatos());
  aplicarEsquema();
  cargarPreferencias();
  sincronizarModoFifo(); // lotes calculados con otro modo FIFO (versión anterior o copia restaurada)
  alModificar(marcarCambio);
  marcarCambio(); // primer guardado (esquema recién creado o migrado)

  // Guardado inmediato al pasar a segundo plano o cerrar
  if (esNativo) {
    void App.addListener('pause', () => void guardarAhora());
    void App.addListener('backButton', ({ canGoBack }) => {
      if (canGoBack && location.hash && location.hash !== '#/') history.back();
      else void App.minimizeApp();
    });
  }
  // Escritorio: la ventana espera a que se guarde antes de cerrarse
  escritorio?.alCerrar(guardarAhora);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') void guardarAhora();
  });
  window.addEventListener('pagehide', () => void guardarAhora());

  // PIN antes de pintar nada; después, volver a pedirlo al regresar a la app
  await bloquear();
  vigilarSegundoPlano();
  iniciarRouter();
}

arrancar().catch(err => {
  console.error(err);
  const app = document.getElementById('app');
  if (app) {
    app.innerHTML = '<main class="wrap"><div class="alert alert-error">No se pudo iniciar la aplicación: '
      + String((err as Error)?.message ?? err).replace(/</g, '&lt;') + '</div></main>';
  }
});
