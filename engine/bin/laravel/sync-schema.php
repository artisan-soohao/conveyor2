<?php
/*
 * Conveyor slot prepare step (Laravel + MySQL), shipped as {engine}/bin/laravel/sync-schema.php: give each slot database the table structure of a local source
 * database on the same MySQL server (no data), so the app's own `migrate` only has to run
 * what the branch adds. Run from the slot (a Laravel app root):
 *   php sync-schema.php <connection>=<source_db>[:<table>,<table>...] [...]
 * e.g. mysql=user_tealive:data_types,data_rows order_tealive=order_tealive
 * Every claim rebuilds each slot database: drops its tables (slots are reused across tickets, so
 * another branch's migrations must not linger), recreates every source table (CREATE TABLE ...
 * LIKE: structure and indexes, no foreign keys), copies the `migrations` rows and the rows of the
 * tables listed after ':' (reference data migrations depend on). A source database that does not
 * exist is skipped: the slot database is left empty for the app's own migrations.
 * Only drops databases whose name contains "_slot"; never writes to the source database.
 */
require getcwd() . '/vendor/autoload.php';
$app = require getcwd() . '/bootstrap/app.php';
$app->make(Illuminate\Contracts\Console\Kernel::class)->bootstrap();
use Illuminate\Support\Facades\DB;

$q = fn($n) => '`' . str_replace('`', '``', $n) . '`';
$fail = 0;
foreach (array_slice($argv, 1) as $arg) {
    [$conn, $spec] = array_pad(explode('=', $arg, 2), 2, '');
    [$src, $dataList] = array_pad(explode(':', $spec, 2), 2, '');
    $dataTables = array_filter(explode(',', $dataList));
    $target = config("database.connections.$conn.database");
    if (!$target || !$src) { fwrite(STDERR, "bad argument or unknown connection: $arg\n"); $fail = 1; continue; }
    if (!str_contains($target, '_slot')) { fwrite(STDERR, "refusing: $conn's database $target is not a slot database (no _slot in its name)\n"); $fail = 1; continue; }
    if ($target === $src) { fwrite(STDERR, "refusing: connection $conn points at the source database $src itself\n"); $fail = 1; continue; }
    // A connection to the server without selecting the (possibly missing) target database.
    config(["database.connections.__sync" => array_merge(config("database.connections.$conn"), ['database' => null])]);
    $db = DB::connection('__sync');
    $db->statement("CREATE DATABASE IF NOT EXISTS {$q($target)} CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci");
    $tables = fn($s) => array_map(fn($r) => $r->t, $db->select(
        "SELECT TABLE_NAME t FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_TYPE = 'BASE TABLE'", [$s]));
    $db->statement('SET FOREIGN_KEY_CHECKS=0');
    $dropped = 0;
    foreach ($tables($target) as $t) { $db->statement("DROP TABLE {$q($target)}.{$q($t)}"); $dropped++; }
    $made = 0; $rows = 0;
    if (!$db->select('SELECT 1 FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?', [$src])) {
        echo "$conn: $target emptied ($dropped tables); source $src does not exist here, left for migrations\n";
        $db->statement('SET FOREIGN_KEY_CHECKS=1'); DB::purge('__sync'); continue;
    }
    $srcTables = $tables($src);
    foreach ($srcTables as $t) { $db->statement("CREATE TABLE {$q($target)}.{$q($t)} LIKE {$q($src)}.{$q($t)}"); $made++; }
    foreach (array_merge(['migrations'], $dataTables) as $t) {
        if (!in_array($t, $srcTables, true)) { if ($t !== 'migrations') fwrite(STDERR, "warning: $src.$t not found, no rows copied\n"); continue; }
        $rows += $db->affectingStatement("INSERT INTO {$q($target)}.{$q($t)} SELECT * FROM {$q($src)}.{$q($t)}");
    }
    $db->statement('SET FOREIGN_KEY_CHECKS=1');
    echo "$conn: $target rebuilt from $src: $dropped dropped, $made created, $rows rows copied\n";
    DB::purge('__sync');
}
exit($fail);
