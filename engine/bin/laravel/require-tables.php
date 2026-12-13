<?php
/*
 * Conveyor slot prepare step (Laravel), shipped as {engine}/bin/laravel/require-tables.php: fail fast when a slot's databases lack the tables the app needs,
 * so a run ends as env_failed before coding instead of skipping DB tests.
 * Run from a Laravel app root:  php require-tables.php mysql:users,user_contacts order_tealive:orders,outlets
 * Each argument is <connection>:<table>[,<table>...]. Exit 0 all present, 1 otherwise.
 */
require getcwd() . '/vendor/autoload.php';
$app = require getcwd() . '/bootstrap/app.php';
$app->make(Illuminate\Contracts\Console\Kernel::class)->bootstrap();

$missing = [];
foreach (array_slice($argv, 1) as $arg) {
    [$conn, $list] = array_pad(explode(':', $arg, 2), 2, '');
    try {
        $schema = Illuminate\Support\Facades\Schema::connection($conn);
        $db = Illuminate\Support\Facades\DB::connection($conn)->getDatabaseName();
        foreach (array_filter(explode(',', $list)) as $t) {
            if (!$schema->hasTable($t)) $missing[] = "$db.$t (connection $conn)";
        }
    } catch (Throwable $e) {
        $missing[] = "connection $conn: " . $e->getMessage();
    }
}
if ($missing) {
    fwrite(STDERR, "Slot database is missing what the app needs:\n  - " . implode("\n  - ", $missing) .
        "\nFix the slot's prepare steps (migrations from the repo that owns these tables).\n");
    exit(1);
}
echo "slot databases ok\n";
