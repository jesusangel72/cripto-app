<?php
declare(strict_types=1);

/**
 * Exporta la base de datos MySQL de la versión PHP (carpeta ../cripto) a
 * una copia de seguridad JSON que la app importa en Ajustes → Importar copia.
 *
 * Solo LEE: no modifica la versión PHP ni su base de datos.
 *
 * Uso (desde la carpeta cripto-app):
 *   C:\xampp8\php\php.exe tools\exportar_mysql.php                    → cripto-cartera_mysql.json
 *   C:\xampp8\php\php.exe tools\exportar_mysql.php salida.json
 *   C:\xampp8\php\php.exe tools\exportar_mysql.php salida.json C:\ruta\a\cripto\config.php
 */

if (PHP_SAPI !== 'cli') {
    http_response_code(403);
    exit("Ejecuta este script desde la línea de comandos.\n");
}

$salida = $argv[1] ?? 'cripto-cartera_mysql.json';
$config = $argv[2] ?? __DIR__ . '/../../cripto/config.php';

if (!is_file($config)) {
    fwrite(STDERR, "No se encuentra config.php en: $config\n");
    exit(1);
}
require $config; // define DB_HOST, DB_NAME, DB_USER, DB_PASS y las claves de API

try {
    $db = new PDO('mysql:host=' . DB_HOST . ';dbname=' . DB_NAME . ';charset=utf8mb4', DB_USER, DB_PASS, [
        PDO::ATTR_ERRMODE            => PDO::ERRMODE_EXCEPTION,
        PDO::ATTR_DEFAULT_FETCH_MODE => PDO::FETCH_ASSOC,
    ]);
} catch (Throwable $e) {
    fwrite(STDERR, 'No se pudo conectar a MySQL: ' . $e->getMessage() . "\n");
    exit(1);
}

$tablas = [
    'carteras'         => 'SELECT id, nombre, descripcion, creada FROM carteras ORDER BY id',
    'coins'            => 'SELECT id, symbol, name, binance_pair, chain, active, last_price, price_updated_at, sort_order FROM coins ORDER BY id',
    'operations'       => 'SELECT id, cartera_id, coin_id, type, quantity, unit_price, fees, operation_date, notes,
                                  realized_profit, external_ref, created_at FROM operations ORDER BY id',
    'sale_lots'        => 'SELECT id, sale_id, buy_id, quantity FROM sale_lots ORDER BY id',
    'direcciones'      => 'SELECT id, cartera_id, coin_id, address, etiqueta, ultima_sincronizacion, resultado_ultima, creada
                           FROM direcciones ORDER BY id',
    'precio_historico' => 'SELECT par, fecha, price_usdt, price_eur, actualizado FROM precio_historico ORDER BY par, fecha',
];

$datos = [];
foreach ($tablas as $t => $sql) {
    try {
        $datos[$t] = $db->query($sql)->fetchAll();
    } catch (Throwable $e) {
        if (in_array($t, ['direcciones', 'precio_historico'], true)) {
            $datos[$t] = []; // tablas opcionales en instalaciones antiguas
            continue;
        }
        fwrite(STDERR, "Error leyendo la tabla $t: " . $e->getMessage() . "\n");
        exit(1);
    }
}

// Ajustes equivalentes de config.php
$ajustes = [
    ['clave' => 'moneda', 'valor' => defined('DEFAULT_MONEDA') ? DEFAULT_MONEDA : 'EUR'],
    ['clave' => 'limite_sync', 'valor' => (string) (defined('LIMITE_SYNC') ? LIMITE_SYNC : 50)],
    ['clave' => 'etherscan_api_key', 'valor' => defined('ETHERSCAN_API_KEY') ? ETHERSCAN_API_KEY : ''],
    ['clave' => 'trongrid_api_key', 'valor' => defined('TRONGRID_API_KEY') ? TRONGRID_API_KEY : ''],
];
$datos['ajustes'] = $ajustes;

$respaldo = [
    'formato'   => 'cripto-cartera-respaldo',
    'version'   => 1,
    'origen'    => 'mysql',
    'exportado' => date('Y-m-d H:i:s'),
    'tablas'    => $datos,
];

$json = json_encode($respaldo, JSON_UNESCAPED_UNICODE | JSON_PRESERVE_ZERO_FRACTION);
if ($json === false || file_put_contents($salida, $json) === false) {
    fwrite(STDERR, "No se pudo escribir $salida\n");
    exit(1);
}

printf(
    "Exportado a %s: %d cartera(s), %d operación(es), %d lote(s) FIFO, %d dirección(es), %d precio(s) históricos.\n",
    $salida,
    count($datos['carteras']),
    count($datos['operations']),
    count($datos['sale_lots']),
    count($datos['direcciones']),
    count($datos['precio_historico'])
);
