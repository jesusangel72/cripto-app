#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

//! Escritorio con Tauri: la app web (dist/) corre en WebView2 y la base de
//! datos SQLite se guarda en un archivo normal, igual que en la versión
//! Electron (escritura atómica + copia .bak).

use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{AppHandle, Emitter, Manager, State, WindowEvent};

struct Rutas {
    bd: PathBuf,
    tmp: PathBuf,
    copia: AtomicBool,
}

#[derive(Default)]
struct Cierre {
    listo: AtomicBool,
}

/// La base de datos va JUNTO AL EJECUTABLE siempre que su carpeta sea
/// escribible (instalación NSIS de usuario o portable): todo junto y fácil
/// de localizar. Es seguro: el desinstalador de Tauri solo borra los
/// ficheros que él instaló y el directorio queda si queda algo dentro, así
/// que cripto.sqlite sobrevive a desinstalaciones y actualizaciones. Solo
/// si la carpeta no es escribible (USB de solo lectura, etc.) se usa el
/// directorio de datos de la app (%APPDATA%\es.criptocartera.app).
fn carpeta_datos(app: &AppHandle) -> PathBuf {
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(|d| d.to_path_buf()));

    if let Some(dir) = &exe_dir {
        // Prueba de escritura
        let prueba = dir.join(".cripto-escritura");
        let escribible = fs::write(&prueba, b"").is_ok();
        if escribible {
            let _ = fs::remove_file(&prueba);

            // Recuperar la BD si la 1.0.2 la llevó a %APPDATA% (migración
            // inversa). Solo en la instalación NSIS (uninstall.exe presente)
            // para que un portable no robe la BD de la app instalada.
            if dir.join("uninstall.exe").exists() {
                let datos = app
                    .path()
                    .app_data_dir()
                    .unwrap_or_else(|_| std::env::temp_dir());
                let vieja = datos.join("cripto.sqlite");
                let aqui = dir.join("cripto.sqlite");
                if !aqui.exists() && vieja.exists() {
                    if fs::rename(&vieja, &aqui).is_err() {
                        let _ = fs::copy(&vieja, &aqui);
                    }
                    let vieja_copia = datos.join("cripto.sqlite.bak");
                    if vieja_copia.exists() {
                        let _ = fs::copy(&vieja_copia, dir.join("cripto.sqlite.bak"));
                    }
                }
            }

            return dir.clone();
        }
    }

    app.path()
        .app_data_dir()
        .unwrap_or_else(|_| std::env::temp_dir())
}

#[tauri::command]
fn bd_leer(rutas: State<Rutas>) -> Option<Vec<u8>> {
    // Un guardado interrumpido tras borrar el original deja solo el temporal
    for f in [&rutas.bd, &rutas.tmp] {
        if let Ok(bytes) = fs::read(f) {
            return Some(bytes);
        }
    }
    None
}

#[tauri::command]
fn bd_guardar(bytes: Vec<u8>, rutas: State<Rutas>) -> bool {
    if let Some(dir) = rutas.bd.parent() {
        let _ = fs::create_dir_all(dir);
    }
    // Copia del estado anterior una vez por sesión (igual que Electron)
    if !rutas.copia.load(Ordering::SeqCst) && rutas.bd.exists() {
        let bak = rutas.bd.with_file_name("cripto.sqlite.bak");
        if fs::copy(&rutas.bd, &bak).is_ok() {
            rutas.copia.store(true, Ordering::SeqCst);
        }
    }
    // Escritura atómica: temporal → renombrar sobre el original
    fs::write(&rutas.tmp, &bytes).is_ok() && fs::rename(&rutas.tmp, &rutas.bd).is_ok()
}

#[tauri::command]
fn bd_ruta(rutas: State<Rutas>) -> String {
    rutas.bd.display().to_string()
}

#[tauri::command]
fn bd_mostrar(rutas: State<Rutas>) {
    // Explorer es quisquilloso: si el argumento entero acaba entrecomillado
    // (ruta con espacios, p. ej. «…\AppData\Local\Cripto Cartera Fiscal FIFO\…»), no
    // reconoce el verbo /select y abre su carpeta por defecto (Documentos).
    // Hay que montar la línea de comandos a mano: /select, fuera de las
    // comillas y la ruta dentro.
    use std::os::windows::process::CommandExt;
    let _ = std::process::Command::new("explorer")
        .raw_arg(format!("/select,\"{}\"", rutas.bd.display()))
        .spawn();
}

/// Enlaces externos (exploradores de bloques) en el navegador del sistema.
#[tauri::command]
fn abrir_externo(url: String) {
    if url.starts_with("http://") || url.starts_with("https://") {
        let _ = std::process::Command::new("rundll32")
            .args(["url.dll,FileProtocolHandler"])
            .arg(&url)
            .spawn();
    }
}

/// Exportar archivos (copia JSON, CSV) con el diálogo nativo «Guardar como»:
/// WebView2 en Tauri no gestiona las descargas `<a download>` de blobs.
/// Devuelve false si el usuario cancela.
#[tauri::command]
async fn guardar_archivo(app: AppHandle, nombre: String, contenido: String) -> Result<bool, String> {
    use tauri_plugin_dialog::DialogExt;
    let mut dialogo = app.dialog().file().set_file_name(&nombre);
    if let Some((_, ext)) = nombre.rsplit_once('.') {
        dialogo = dialogo.add_filter(ext.to_uppercase(), &[ext]);
    }
    let Some(ruta) = dialogo.blocking_save_file() else {
        return Ok(false);
    };
    let ruta = ruta.into_path().map_err(|e| e.to_string())?;
    fs::write(&ruta, contenido).map_err(|e| e.to_string())?;
    Ok(true)
}

/// Windows Hello: ¿hay PIN, huella o cara configurados en Windows?
/// Devuelve "" si está disponible o el motivo si no.
#[tauri::command]
async fn hello_estado() -> String {
    tauri::async_runtime::spawn_blocking(|| {
        use windows::Security::Credentials::UI::{UserConsentVerifier, UserConsentVerifierAvailability as D};
        match UserConsentVerifier::CheckAvailabilityAsync().and_then(|op| op.get()) {
            Ok(D::Available) => String::new(),
            Ok(D::DeviceNotPresent) => "Este equipo no tiene ningún método de Windows Hello.".into(),
            Ok(D::NotConfiguredForUser) => "Windows Hello no está configurado: actívalo en Configuración de Windows → Cuentas → Opciones de inicio de sesión.".into(),
            Ok(D::DisabledByPolicy) => "Windows Hello está desactivado por una directiva del equipo.".into(),
            Ok(D::DeviceBusy) => "Windows Hello está ocupado. Inténtalo de nuevo.".into(),
            Ok(_) => "Windows Hello no está disponible.".into(),
            Err(e) => format!("No se pudo consultar Windows Hello: {e}"),
        }
    })
    .await
    .unwrap_or_else(|e| format!("No se pudo consultar Windows Hello: {e}"))
}

/// Pide la verificación de Windows Hello sobre la ventana de la app.
/// Ok(true) si se verifica, Ok(false) si se cancela, Err con el motivo si falla.
#[tauri::command]
async fn hello_verificar(app: AppHandle, mensaje: String) -> Result<bool, String> {
    let ventana = app.get_webview_window("main").ok_or("Ventana no encontrada")?;
    let hwnd = ventana.hwnd().map_err(|e| e.to_string())?.0 as isize;
    tauri::async_runtime::spawn_blocking(move || {
        use windows::core::{factory, HSTRING};
        use windows_future::IAsyncOperation;
        use windows::Security::Credentials::UI::{UserConsentVerificationResult as R, UserConsentVerifier};
        use windows::Win32::Foundation::HWND;
        use windows::Win32::System::WinRT::IUserConsentVerifierInterop;

        // La variante «ForWindow» coloca el diálogo encima de nuestra ventana (en una app
        // de escritorio, RequestVerificationAsync no sabe a qué ventana pertenece).
        let interop = factory::<UserConsentVerifier, IUserConsentVerifierInterop>().map_err(|e| e.to_string())?;
        let op: IAsyncOperation<R> = unsafe {
            interop.RequestVerificationForWindowAsync(HWND(hwnd as *mut _), &HSTRING::from(mensaje))
        }
        .map_err(|e| e.to_string())?;
        match op.get().map_err(|e| e.to_string())? {
            R::Verified => Ok(true),
            R::Canceled => Ok(false),
            R::DeviceNotPresent | R::NotConfiguredForUser => Err("Windows Hello no está configurado.".into()),
            R::DisabledByPolicy => Err("Windows Hello está desactivado por una directiva.".into()),
            R::DeviceBusy => Err("Windows Hello está ocupado.".into()),
            R::RetriesExhausted => Err("Demasiados intentos fallidos de Windows Hello.".into()),
            _ => Err("Windows Hello no pudo verificarte.".into()),
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

/// La página terminó de guardar al cerrar: destruir la ventana.
#[tauri::command]
fn app_listo_cerrar(app: AppHandle) {
    if let Some(v) = app.get_webview_window("main") {
        let _ = v.destroy();
    }
}

/// Script inyectado en la página: expone `criptoEscritorio` (la misma API que
/// el preload de Electron) y manda los enlaces externos al navegador.
const INICIO_JS: &str = r#"(() => {
  const inv = window.__TAURI__.core.invoke;
  window.criptoEscritorio = {
    leer: async () => { const a = await inv('bd_leer'); return a ? Uint8Array.from(a) : null; },
    guardar: (bytes) => inv('bd_guardar', { bytes: Array.from(bytes) }),
    ruta: () => inv('bd_ruta'),
    mostrarEnCarpeta: () => inv('bd_mostrar'),
    guardarArchivo: (nombre, contenido) => inv('guardar_archivo', { nombre, contenido }),
    helloEstado: () => inv('hello_estado'),
    helloVerificar: (mensaje) => inv('hello_verificar', { mensaje }),
    alCerrar: (fn) => {
      window.__TAURI__.event.listen('app:cerrando', async () => {
        try { await fn(); } finally { inv('app_listo_cerrar'); }
      });
    },
  };
  const abierta = window.open.bind(window);
  window.open = (url, destino, rasgos) => {
    if (typeof url === 'string' && /^https?:/i.test(url)) { inv('abrir_externo', { url }); return null; }
    return abierta(url, destino, rasgos);
  };
})();"#;

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            bd_leer,
            bd_guardar,
            bd_ruta,
            bd_mostrar,
            guardar_archivo,
            hello_estado,
            hello_verificar,
            abrir_externo,
            app_listo_cerrar
        ])
        .setup(|app| {
            let dir = carpeta_datos(app.handle());
            let bd = dir.join("cripto.sqlite");
            let tmp = dir.join("cripto.sqlite.tmp");
            app.manage(Rutas {
                bd,
                tmp,
                copia: AtomicBool::new(false),
            });
            app.manage(Cierre::default());

            tauri::WebviewWindowBuilder::new(app, "main", tauri::WebviewUrl::default())
                .title("Cripto Cartera Fiscal FIFO")
                .inner_size(1400.0, 900.0)
                .min_inner_size(380.0, 500.0)
                .center()
                .background_color(tauri::window::Color(11, 15, 23, 255))
                .initialization_script(INICIO_JS)
                .build()?;
            Ok(())
        })
        .on_window_event(|window, event| {
            // Al cerrar: la página guarda los cambios pendientes antes de salir
            // (máx. 3 s, como en Electron)
            if let WindowEvent::CloseRequested { api, .. } = event {
                let app = window.app_handle().clone();
                let listo = app.state::<Cierre>().listo.load(Ordering::SeqCst);
                if listo {
                    return; // guardado ya terminado: cierre normal
                }
                api.prevent_close();
                let _ = window.emit("app:cerrando", ());
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_secs(3));
                    if let Some(v) = app.get_webview_window("main") {
                        let _ = v.destroy();
                    }
                });
            }
        })
        .run(tauri::generate_context!())
        .expect("error al ejecutar la aplicación Tauri");
}
