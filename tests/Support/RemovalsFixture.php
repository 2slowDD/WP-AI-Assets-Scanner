<?php
namespace DrSpeedAIAS\Tests\Support;

use DrSpeedAIAS\Admin\ScannerAjax;
use DrSpeedAIAS\ScanHistory;
use DrSpeedAIAS\Scanner\LastPushSyncUndo;
use DrSpeedAIAS\Scanner\SyncRun;
use WP_Mock;

require_once __DIR__ . '/CuRepoFake.php';
require_once __DIR__ . '/FakeLockDb.php';

/** wp_send_json_error( …, 403 ) and a failed nonce end the request, so nothing after them may run. */
class RequestRefused extends \RuntimeException {}
/** The server kills the request: nothing after this moment is written, not even by a catch or a shutdown function. */
class RequestKilled extends \RuntimeException {}

/**
 * The real path of the Sync fix (spec 2026-12-29 Rev 5.1 §7): the scanner's answer goes through the
 * real do_build_result(), the stored scan through the real Sync, live and Undo requests. Faked are
 * only WordPress' own functions, the scanner's HTTP answer and Code Unloader (CuRepoFake).
 *
 * A test class that uses it needs @runTestsInSeparateProcesses and @preserveGlobalState disabled:
 * Code Unloader's class name is aliased to the fake.
 */
trait RemovalsFixture {
    private string $page = 'https://site.test/shop/';
    /** The same page as a rule names it: UrlPattern drops the last slash. */
    private string $rule_page = 'https://site.test/shop';
    /** @var array<string,mixed> */
    private array $options = [];
    private array $transients = [];
    private array $worker = [];
    private ?array $reply = null;
    private bool $killed = false;
    private bool $may_manage = true;
    private bool $nonce_ok = true;
    /** Each request does one step of the run, as on a very slow server. */
    private bool $slow = false;
    /** @var array<string,array{0:int,1:callable}> Option => [ n, fn ]: fn runs right after the n-th save of it. */
    private array $after_save = [];
    /** @var array<string,int[]> Option => which of its next saves the database refuses (1 = the next one; 0 = all). */
    private array $refuse_save = [];
    /** @var array{0:int,1:callable}|null [ n, fn ]: fn runs once, between the n-th option read or write of a request and what follows it. */
    private ?array $moment = null;
    /** What WordPress remembers of the options inside one request; null = "not there". */
    private array $known = [];
    private FakeLockDb $db;
    /** When the owner's older rules were written, and when the scan started. */
    private int $old = 0;
    private int $start = 0;
    private int $safe = 0;
    private int $aggr = 0;

    private function boot( string $repo = CuRepoFake::class ): void {
        if ( ! class_exists( 'CodeUnloader\\Core\\RuleRepository', false ) ) {
            class_alias( $repo, 'CodeUnloader\\Core\\RuleRepository' );
        }
        CuRepoFake::reset();
        $this->start     = time() - 600;
        $this->old       = $this->start - 86400;
        $this->safe      = CuRepoFake::create_group( 'AA Scanner — Safe', 'safe' );
        $this->aggr      = CuRepoFake::create_group( 'AA Scanner — Aggressive', 'aggressive' );
        CuRepoFake::$log = [];
        $GLOBALS['wpdb'] = $this->db = new FakeLockDb();
        ini_set( 'error_log', (string) tempnam( sys_get_temp_dir(), 'aas-removals' ) );

        $stub = static fn( string $name, callable $fn ) => WP_Mock::userFunction( $name )->andReturnUsing( $fn );
        $stub( 'get_home_url', fn() => 'https://site.test' );
        $stub( 'wp_parse_url', fn( $url, $part = -1 ) => parse_url( (string) $url, $part ) );
        $stub( '__', fn( $text ) => $text );
        $stub( 'wp_remote_get', fn() => [] );
        $stub( 'wp_remote_retrieve_response_code', fn() => 200 );
        $stub( 'wp_remote_retrieve_body', fn() => json_encode( $this->worker ) );
        $this->refuse_save = $this->after_save = $this->known = [];
        $this->moment      = null;
        $stub( 'get_option', function ( $name, $default = false ) {
            if ( 'drspeed_aias_railway_url' === $name ) { return 'https://cu-scanner-railway-production.up.railway.app'; } // On the plugin's host list; wp_remote_get() is a stub.
            if ( 'drspeed_aias_api_key' === $name ) { return 'key-for-tests'; }
            if ( ! array_key_exists( $name, $this->known ) ) { $this->known[ $name ] = $this->options[ $name ] ?? null; }
            $value = $this->known[ $name ] ?? $default;
            $this->tick();
            return $value;
        } );
        $stub( 'update_option', function ( $name, $value ) {
            $this->tick();
            if ( $this->killed ) { return false; }
            if ( isset( $this->refuse_save[ $name ] ) ) {
                $no                         = array_intersect( [ 0, 1 ], $this->refuse_save[ $name ] );
                $this->refuse_save[ $name ] = array_map( static fn( $n ) => 0 === $n ? 0 : $n - 1, array_filter( $this->refuse_save[ $name ], static fn( $n ) => 1 !== $n ) );
                if ( [] !== $no ) { return false; }
            }
            $this->options[ $name ] = $this->known[ $name ] = $value;
            if ( isset( $this->after_save[ $name ] ) && 0 === --$this->after_save[ $name ][0] ) {
                $fn = $this->after_save[ $name ][1];
                unset( $this->after_save[ $name ] );
                $fn();
            }
            return true;
        } );
        $stub( 'delete_option', function ( $name ) {
            $this->tick();
            if ( ! $this->killed ) { unset( $this->options[ $name ], $this->known[ $name ] ); }
            return true;
        } );
        $stub( 'get_transient', fn( $name ) => $this->transients[ $name ] ?? false );
        $stub( 'set_transient', function ( $name, $value ) { $this->transients[ $name ] = $value; return true; } );
        $stub( 'delete_transient', function ( $name ) { unset( $this->transients[ $name ] ); return true; } );
        $stub( 'wp_cache_delete', function ( $key, $group = '' ) {
            if ( '' === $group && ! $this->killed ) { unset( CuRepoFake::$cache[ $key ] ); }
            if ( 'options' === $group && isset( $this->known[ $key ] ) ) { unset( $this->known[ $key ] ); } // "Not there" is kept elsewhere (`notoptions`) and stays.
            return true;
        } );
        $stub( 'wp_json_encode', fn( $value, $flags = 0 ) => json_encode( $value, $flags ) );
        $stub( 'apply_filters', fn( $tag, $value = null ) => $value );
        $stub( 'do_action', fn() => null );
        $stub( 'get_current_user_id', fn() => 1 );
        $stub( 'is_plugin_active', fn() => true );
        $stub( 'sanitize_text_field', fn( $v ) => is_scalar( $v ) ? trim( strip_tags( (string) $v ) ) : '' );
        $stub( 'sanitize_key', fn( $v ) => strtolower( (string) preg_replace( '/[^a-z0-9_\-]/i', '', (string) $v ) ) );
        $stub( 'wp_unslash', fn( $v ) => $v );
        $stub( 'absint', fn( $v ) => abs( (int) $v ) );
        $stub( 'number_format_i18n', fn( $n ) => number_format( (float) $n ) );
        $stub( 'check_ajax_referer', function () { if ( ! $this->nonce_ok ) { throw new RequestRefused( 'nonce' ); } return 1; } );
        $stub( 'current_user_can', fn() => $this->may_manage );
        $stub( 'wp_send_json_success', function ( $data = null ) { $this->reply ??= $this->killed ? null : [ 'ok' => true, 'data' => $data ]; } );
        $stub( 'wp_send_json_error', function ( $data = null, $status = null ) {
            $this->reply ??= $this->killed ? null : [ 'ok' => false, 'data' => $data ];
            if ( 403 === $status ) { throw new RequestRefused( 'forbidden' ); }
        } );
    }

    private function tick(): void {
        if ( null !== $this->moment && 0 === --$this->moment[0] ) {
            $fn           = $this->moment[1];
            $this->moment = null;
            $fn();
        }
    }

    /** What PHP forgets when a request ends. */
    private function new_request(): void {
        CuRepoFake::new_request();
        $this->known = [];
    }

    // ---- The scanner's answer ------------------------------------------------------------------

    /** One result row as the scanner's own code wrote it (tests/fixtures/removals/scanner-rows.json). */
    private static function row( string $kind, string $handle ): array {
        static $rows = null;
        $rows ??= json_decode( (string) file_get_contents( __DIR__ . '/../fixtures/removals/scanner-rows.json' ), true )['rows'];
        return [ 'handle' => $handle ] + $rows[ $kind ];
    }

    /** @param array<string,string> $files Handle => kind of row. */
    private function page_row( array $files, array $extra = [], ?string $url = null ): array {
        $assets = [];
        foreach ( $files as $handle => $kind ) { $assets[] = self::row( $kind, $handle ); }
        return $extra + [ 'url' => $url ?? $this->page, 'status' => 'done', 'assets' => $assets ];
    }

    /** A finished scan, through the real do_build_result(). Returns the stored scan. */
    private function scan( string $job, array $pages, ?int $started = null, array $answer = [] ): array {
        $this->new_request();
        ( new ScanHistory() )->create_record( $job, 'site.test', count( $pages ), 'running' );
        $this->options['drspeed_aias_history'][0]['created_at'] = gmdate( 'c', $started ?? $this->start );
        $this->worker = $answer + [ 'status' => 'complete', 'total' => count( $pages ), 'completed' => count( $pages ), 'pages' => $pages, 'flags' => [] ];
        $this->new_request();
        ( new ScannerAjax() )->do_build_result( $job, 'token' );
        return $this->stored( $job );
    }

    private function stored( string $job ): array {
        return (array) json_decode( (string) ( $this->options[ 'drspeed_aias_json_' . $job ] ?? '' ), true );
    }

    // ---- Code Unloader's rows ------------------------------------------------------------------

    /** A row an earlier scan wrote and nobody changed. */
    private function old_rule( string $handle, int $group, array $over = [] ): int {
        return CuRepoFake::seed( $over + [ 'url_pattern' => $this->rule_page, 'asset_handle' => $handle, 'group_id' => $group, 'created_at' => gmdate( 'Y-m-d H:i:s', $this->old ) ] );
    }

    /** @return string[] 'handle device' of every row in the table, sorted. */
    private static function table( ?array $rules = null ): array {
        $out = array_map( static fn( $r ) => ( (array) $r )['asset_handle'] . ' ' . ( (array) $r )['device_type'], $rules ?? CuRepoFake::$rules );
        sort( $out );
        return $out;
    }

    // ---- Requests ------------------------------------------------------------------------------

    private function request( callable $handler, array $post ): ?array {
        $_POST                         = $post + [ 'nonce' => 'n' ];
        $_SERVER['REQUEST_TIME_FLOAT'] = microtime( true ) - ( $this->slow ? 60 : 0 );
        $this->reply                   = null;
        $this->new_request();
        try {
            $handler( new ScannerAjax() );
        } catch ( RequestRefused $e ) {
            $this->reply ??= [ 'ok' => false, 'data' => $e->getMessage() ];
        }
        if ( $this->killed ) {
            $this->killed  = false;
            $this->db->row = null; // The lock runs out.
            return null;
        }
        return $this->reply;
    }

    private function sync_step( string $job, int $offset = 0, array $post = [] ): ?array {
        return $this->request( static fn( $ajax ) => $ajax->sync_to_cu(), $post + [ 'job_id' => $job, 'batch' => '1', 'offset' => (string) $offset ] );
    }

    /** Sync the way the screen does it: request after request until it is done. @return array[] every reply. */
    private function sync( string $job, int $offset = 0 ): array {
        $replies = [];
        for ( $i = 0; $i < 300; $i++ ) {
            $reply     = $this->sync_step( $job, $offset );
            $replies[] = $reply;
            if ( null === $reply || ! $reply['ok'] || $reply['data']['done'] ) { return $replies; }
            $offset = $reply['data']['next_offset'];
        }
        self::fail( 'The Sync never finished.' );
    }

    private function live( string $job, array $post = [] ): ?array {
        return $this->request( static fn( $ajax ) => $ajax->removals_state(), $post + [ 'job_id' => $job ] );
    }

    private function undo(): ?array {
        return $this->request( static fn( $ajax ) => $ajax->undo_last_push_sync(), [] );
    }

    /** The same site in another browser tab while a request of this one is still running. */
    private function other_tab( callable $fn ): ?array {
        [ $post, $reply, $slow, $row, $known ] = [ $_POST, $this->reply, $this->slow, $this->db->row, $this->known ];
        $this->slow = false;
        $answer     = $fn();
        [ $_POST, $this->reply, $this->slow, $this->db->row, $this->known ] = [ $post, $reply, $slow, $row, $known ];
        return $answer;
    }

    private function kill(): void {
        $this->killed = true;
        throw new RequestKilled( 'killed' );
    }

    // ---- Records -------------------------------------------------------------------------------

    private function undo_record(): ?array { return $this->options['drspeed_aias_last_push_sync_undo'] ?? null; }

    private function run_record(): ?array { return $this->options[ SyncRun::OPTION ] ?? null; }

    /** @return string[] Handles named by one group of a reply. */
    private static function names( array $group ): array {
        return array_map( static function ( $n ) {
            $about = array_filter( [ $n['type'], '' === $n['only'] ? '' : $n['only'] . ' only' ] );
            return $n['name'] . ( [] === $about ? '' : ' (' . implode( ', ', $about ) . ')' );
        }, $group['names'] );
    }

    /** @return string[] 'path: name, name' of every page shown. */
    private static function lines( array $group ): array {
        return array_map( static fn( $p ) => $p['path'] . ': ' . implode( ', ', self::names( $p ) ) . ( $p['more'] ? " +{$p['more']}" : '' ), $group['pages'] );
    }
}
