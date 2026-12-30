<?php
/**
 * Runs the real ScannerAjax::download_json() to its real `exit` and prints what a browser would get.
 * A process of its own, because `exit` would end PHPUnit. Stored scan on stdin.
 */
define( 'ABSPATH', __DIR__ . '/' );
require dirname( __DIR__, 2 ) . '/vendor/autoload.php';
$map = require dirname( __DIR__, 2 ) . '/includes/autoload-map.php';
spl_autoload_register( static function ( $class ) use ( $map ) {
    if ( isset( $map[ $class ] ) ) { require dirname( __DIR__, 2 ) . '/' . $map[ $class ]; }
} );
$stored = stream_get_contents( STDIN );
function check_ajax_referer( $action, $arg ) { return 1; }
function current_user_can( $cap ) { return 'manage_options' === $cap; }
function sanitize_text_field( $v ) { return (string) $v; }
function wp_unslash( $v ) { return $v; }
function wp_json_encode( $v, $flags = 0 ) { return json_encode( $v, $flags ); }
function wp_die( $why = '' ) { exit( 'wp_die: ' . $why ); }
function get_option( $name, $default = false ) { global $stored; return 'drspeed_aias_json_job-1' === $name ? $stored : $default; }
$_GET['job_id'] = 'job-1';
( new DrSpeedAIAS\Admin\ScannerAjax() )->download_json();
