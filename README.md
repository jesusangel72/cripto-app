# Cripto Cartera Fiscal FIFO · App (Android / navegador / escritorio)

Versión **sin servidor** del gestor de carteras cripto con FIFO. Es un port de la versión
PHP (`../cripto`, que sigue intacta) a **TypeScript + SQLite (sql.js/WASM) + Capacitor**.
Todos los datos se guardan en el propio dispositivo.

- Mismas funciones que la versión PHP: varias carteras, compras y ventas con FIFO,
  importación de wallets (BTC, ETH, BNB, SOL, TRX, ADA), resumen fiscal con CSV,
  precios en vivo de Binance y visualización en EUR o USD.
- **Transferencias entre wallets de la misma cartera**: entradas (+) y salidas (−) que no computan
  como compra/venta ni entran en el FIFO o el resumen fiscal, pero sí mueven la posición y el valor
  de la cartera. Al importar una wallet, entradas y salidas se registran como compra/venta (no se
  pueden distinguir) y luego pueden reclasificarse editando la operación en la pantalla de la moneda.
- Motor FIFO verificado contra la versión PHP con datos reales (ver *Tests*).
- `config.php` e `install.php` se sustituyen por la pantalla **Ajustes** (claves de API,
  copias de seguridad, datos de ejemplo).
- **Catálogo de monedas gestionable** (pantalla **Monedas**): añade cualquier cripto por su ticker
  (se comprueba que el par `TICKERUSDT` existe en Binance), edítala, reordénala, desactívala o elimínala.
- **Importar movimientos desde CSV** a la cartera activa (con archivo de ejemplo) y **simular una venta**
  en la pantalla de cada moneda (resultado FIFO sin registrar nada).
- **FIFO global** (criterio de Hacienda, una sola persona): las ventas de cualquier cartera consumen las
  compras más antiguas de todas. Se guardan así los lotes consumidos y el beneficio de cada venta, y cualquier
  alta, edición o borrado recalcula la moneda en todas las carteras. Las carteras solo separan dónde está
  cada saldo (exchanges, wallets frías…): cada una muestra su saldo real (compras − ventas ± traspasos) al
  coste medio de los lotes globales que quedan. Un traspaso mueve la cantidad completa y copia al destino
  los lotes libres de la cartera de origen; lo que exceda esos lotes viaja sin lote.
- **Datos para la declaración**: valor de transmisión, valor de adquisición y resultado por moneda, y
  aviso del **Modelo 721** si el saldo a 31/12 de todas las carteras supera 50.000 €.
- **Gráfico de evolución** de la cartera (1M/6M/1A/Todo): valor diario frente a lo invertido.
- **Bloqueo con PIN** (y huella en Android o Windows Hello en el escritorio Tauri) desde Ajustes → Seguridad. El PIN se guarda como hash PBKDF2,
  no viaja en las copias de seguridad y **no cifra** los datos. Si se olvida, solo queda borrar los datos
  y restaurar una copia.

## Requisitos

| Para… | Necesitas |
|------|-----------|
| Desarrollar y probar en el navegador | Node.js ≥ 20 |
| Generar el APK de Android | + **Android Studio** (SDK 35) y un **JDK 21** (lo exige el plugin Filesystem; el JBR de Android Studio es Java 25 y no sirve como toolchain 21) |
| Generar el ejecutable Tauri | + Rust (`cargo`) |

## Desarrollo en el navegador

```bash
npm install
npm run dev          # http://localhost:5173
npm test             # tests unitarios (vitest)
npm run build        # comprueba tipos y genera dist/
```

En el navegador, la base de datos se guarda en IndexedDB (una por navegador y origen).

> No abras `index.html` con doble clic (`file://`): el navegador bloquea los módulos y el motor
> SQLite. Usa `npm run dev`, o bien la versión compilada a través de XAMPP:
> **http://localhost/cripto-app/dist/** (después de `npm run build`).

## Android

1. Instala **Android Studio** (https://developer.android.com/studio). En el primer arranque,
   deja que instale el SDK. Después no hace falta volver a abrirlo.
2. Configura las variables de entorno de Windows (y reinicia VS Code):
   - `JAVA_HOME = C:\Program Files\Android\Android Studio\jbr`
   - `ANDROID_HOME = %LOCALAPPDATA%\Android\Sdk`
   - Añade al `PATH`: `%ANDROID_HOME%\platform-tools`
3. Móvil conectado por USB con la **depuración USB** activada (Ajustes → Opciones de desarrollador),
   o un emulador creado en Android Studio → Device Manager.

```bash
npm run android:run   # compila, sincroniza e instala en el móvil o emulador (elige el dispositivo)
npm run android:apk   # genera android/app/build/outputs/apk/debug/app-debug.apk
```

Puedes instalar el `app-debug.apk` directamente en el móvil (hay que permitir "orígenes
desconocidos"). Para publicar en Google Play hace falta un build de release firmado:
`cd android && gradlew.bat bundleRelease` más un keystore
(https://capacitorjs.com/docs/android/deploying-to-google-play).

Después de cambiar el código web, `npm run android:sync` copia `dist/` al proyecto Android.

**Icono:** coloca un `assets/icon.png` de 1024×1024 y ejecuta `npx @capacitor/assets generate --android`.

## Migrar los datos de la versión PHP

Con MySQL arrancado en XAMPP:

```bash
C:\xampp8\php\php.exe tools\exportar_mysql.php
```

Esto genera `cripto-cartera_mysql.json` con carteras, operaciones, lotes FIFO, wallets, precios
históricos y las claves de API de `config.php`. El script **solo lee**. Pasa el archivo al móvil
(por Drive, correo o USB) e impórtalo en **Ajustes → Importar copia**.

La misma pantalla exporta copias (`.json`) de la app, que sirven para pasar los datos entre el
móvil y el PC. En Android, además, la base de datos entra en la copia de seguridad automática
del sistema.

## Windows (escritorio)

### Tauri

```bash
npm run tauri:exe   # instaladores NSIS y MSI en src-tauri/target/release/bundle/
```

La base de datos `cripto.sqlite` se guarda junto al ejecutable si la carpeta admite escritura; si no,
en `%APPDATA%\es.criptocartera.app`. La exportación de archivos (copia JSON, CSV) usa el diálogo
nativo «Guardar como».

Los instaladores no están firmados: la primera vez Windows SmartScreen avisará
("Más información → Ejecutar de todas formas").

- Los datos que tengas en el navegador (`localhost/cripto-app/dist/`) no se comparten con los
  del escritorio. Para pasarlos, usa Ajustes → Exportar copia en uno e Importar copia en el otro.

## Estructura

```
src/
├── main.ts              Arranque: SQLite, esquema, persistencia, router
├── persistencia.ts      Guardado automático (tras cada cambio y al pasar a segundo plano)
├── plataforma.ts        Archivo SQLite (Android: almacenamiento de la app · web: IndexedDB), compartir/descargar
├── db/
│   ├── sqlite.ts        Consultas síncronas y transacciones (sql.js)
│   ├── esquema.ts       Tablas (equivalentes a sql/esquema.sql) y catálogo de 20 monedas
│   ├── ajustes.ts       Ajustes clave/valor (sustituye a config.php)
│   └── respaldo.ts      Exportar/importar copias JSON
├── core/                Lógica de negocio (port 1:1 de src/*.php)
│   ├── fifo.ts          Motor FIFO, posiciones, beneficio fiscal
│   ├── binance.ts       Precios, velas y caché de cierres diarios
│   ├── preferencias.ts  Moneda EUR/USD, cartera activa, tipos de cambio por fecha
│   ├── importadores.ts  BTC · ETH · BNB · SOL · TRX · ADA
│   ├── importar.ts      Sincronización de wallets
│   ├── operaciones.ts   Alta, edición y borrado (antes api/operaciones.php)
│   ├── fiscal.ts        Resumen fiscal, datos para la Renta, Modelo 721 y CSV
│   ├── importarCsv.ts   Importación de movimientos desde CSV
│   ├── historico.ts     Serie diaria de valor e invertido de la cartera
│   ├── seguridad.ts     PIN de bloqueo (PBKDF2) e intentos fallidos
│   └── evolucion.ts     Rentabilidades y series 1D/1S/1M/1A
└── ui/                  Router por hash y páginas (cartera, moneda, wallets, fiscal, carteras, ajustes)
tools/exportar_mysql.php Migración desde la versión PHP
tests/                   vitest
android/                 Proyecto nativo generado por Capacitor
```

## Diferencias con la versión PHP

- **Corregido: beneficio fiscal con comisiones de compra.** `beneficioFiscalVenta()` en PHP
  restaba la comisión prorrateada multiplicada otra vez por la cantidad vendida. El valor
  "Realizado" y el resumen fiscal salían mal siempre que las compras tenían comisión. Con los
  datos de ejemplo, la venta de ADA daba −5.558 $ en lugar de +1.189,75 $. Ahora, en USD, el
  beneficio fiscal coincide exactamente con el FIFO técnico.
- **Corregido: cantidades de Cardano.** El importador ADA dividía entre 10⁶ dos veces, así que
  las transacciones se descartaban por ser casi cero.
- Los precios históricos para importar se piden **por rangos** (una petición cada 1000 días) en
  lugar de dos por transacción. El resultado es el mismo y se tarda mucho menos.
- Sin conexión, la conversión a EUR usa el último cambio guardado (en PHP usaba 1:1).
- Hay una pantalla Ajustes en lugar de `config.php`. Ya no hay instalador.
- El catálogo de monedas se gestiona desde la app. Las 20 iniciales se crean solo la primera vez,
  así que las que elimines no reaparecen. No se puede eliminar una moneda con operaciones o wallets
  (se borrarían en cascada) ni desactivar una con posición abierta.
- Si un par deja de cotizar en Binance, ya no se quedan sin precio todas las demás monedas.
- Los precios unitarios se guardan con 12 decimales (antes 8) y se muestran con decimales adaptativos,
  así que las monedas de céntimos (PEPE, SHIB…) ya no aparecen como 0,00 €.

## Tests

`npm test` ejecuta los tests unitarios: FIFO (casos de ejemplo, retrodatados, borrados,
transacciones y transferencias con signo), esquema (migración v1 → v2), formato (idéntico a
`number_format`), importadores (parsers y Base58 de TRON comparados con PHP) y copias de seguridad.

**Paridad con datos reales (opcional):** exporta MySQL con `tools/exportar_mysql.php datos.json` y ejecuta

```bash
set CRIPTO_MYSQL_JSON=datos.json
npm test
```

El test importa tus datos, recalcula el FIFO de todas las monedas en TypeScript y comprueba que
los lotes y beneficios son **idénticos** a los que guardó PHP. Con `CRIPTO_REF_JSON` (valores
calculados por el código PHP) compara también posiciones y beneficio fiscal en USD y en EUR.
