<?php
namespace DrSpeedAIAS\Tests;

use DrSpeedAIAS\Admin\ScannerAjax;
use DrSpeedAIAS\Tests\Support\CuStateStubs;
use WP_Mock;
use WP_Mock\Tools\TestCase;

require_once __DIR__ . '/Support/CuStateStubs.php';
require_once __DIR__ . '/SnapshotManagerTest.php';   // FakeRuleRepository

/** A Code Unloader repository whose rule read fails (e.g. a build without the method, a broken cache). */
class ThrowingCuRuleRepository {
    public static function get_all_groups(): array {
        return [ (object) [ 'id' => 7, 'name' => 'Mine', 'enabled' => 1 ] ];
    }

    public static function get_all_rules(): array {
        throw new \RuntimeException( 'rule read failed' );
    }
}

/**
 * drspeed_aias_detect_plugins tells the screen whether Push/Sync can run right now, read from
 * the real RulePusher (no repository injected): Code Unloader active AND its class loaded.
 *
 * Every test runs in its own process: several test files alias a fake over
 * CodeUnloader\Core\RuleRepository when PHPUnit loads them, so in the shared process the class
 * always exists and "Code Unloader's class is missing" could not be tested.
 *
 * @runTestsInSeparateProcesses
 * @preserveGlobalState disabled
 */
class DetectPluginsCuPayloadTest extends TestCase {
    public function setUp(): void { parent::setUp(); WP_Mock::setUp(); }
    public function tearDown(): void { WP_Mock::tearDown(); parent::tearDown(); }

    private function run_detect( bool $cu_active ): array {
        WP_Mock::userFunction( 'check_ajax_referer' )->andReturn( true );
        WP_Mock::userFunction( 'current_user_can' )->with( 'manage_options' )->andReturn( true );
        WP_Mock::userFunction( 'is_plugin_active' )->with( 'code-unloader/code-unloader.php' )->andReturn( $cu_active );
        WP_Mock::userFunction( 'is_plugin_active' )->andReturn( false );
        WP_Mock::userFunction( 'get_plugin_data' )->andReturn( [ 'Version' => '1.4.12' ] );
        CuStateStubs::defaults();
        WP_Mock::userFunction( 'get_option' )->andReturnUsing( fn( $name, $default = false ) => $default );   // no API key: no balance request
        WP_Mock::userFunction( 'get_transient' )->andReturn( '' );
        WP_Mock::userFunction( 'admin_url' )->andReturnUsing( fn( $p = '' ) => 'https://site.test/wp-admin/' . $p );
        WP_Mock::userFunction( 'wp_remote_get' )->never();

        $captured = null;
        WP_Mock::userFunction( 'wp_send_json_success' )->once()->andReturnUsing( function ( $data ) use ( &$captured ) { $captured = $data; } );
        ( new ScannerAjax() )->detect_plugins();
        $this->assertIsArray( $captured );
        return $captured;
    }

    public function test_cu_absent_reports_no_push(): void {
        $this->assertFalse( class_exists( 'CodeUnloader\\Core\\RuleRepository', false ), 'Code Unloader is not loaded in this process' );
        $data = $this->run_detect( false );
        $this->assertSame( false, $data['can_push'] );
        $this->assertSame( false, $data['has_active_cu_rules'] );
        $this->assertSame( 'missing', $data['cu_state'] );
    }

    public function test_cu_active_but_its_class_missing_reports_no_push(): void {
        $data = $this->run_detect( true );
        $this->assertSame( false, $data['can_push'], 'active without the repository class cannot push' );
        $this->assertSame( false, $data['has_active_cu_rules'] );
        $this->assertSame( 'active', $data['cu_state'] );
    }

    public function test_cu_active_with_its_class_reports_push_and_active_rules(): void {
        class_alias( FakeRuleRepository::class, 'CodeUnloader\\Core\\RuleRepository' );
        FakeRuleRepository::reset();
        FakeRuleRepository::$groups = [ [ 'id' => 5, 'name' => 'Mine', 'enabled' => 1 ] ];
        FakeRuleRepository::$rules  = [ [ 'id' => 201, 'group_id' => 5, 'url_pattern' => '/a/', 'match_type' => 'exact', 'asset_handle' => 'x', 'asset_type' => 'js', 'device_type' => 'all', 'label' => null ] ];

        $data = $this->run_detect( true );
        $this->assertSame( true, $data['can_push'] );
        $this->assertSame( true, $data['has_active_cu_rules'] );
    }

    public function test_cu_active_with_only_disabled_rules_reports_push_without_active_rules(): void {
        class_alias( FakeRuleRepository::class, 'CodeUnloader\\Core\\RuleRepository' );
        FakeRuleRepository::reset();
        FakeRuleRepository::$groups = [ [ 'id' => 6, 'name' => 'Off', 'enabled' => 0 ] ];
        FakeRuleRepository::$rules  = [ [ 'id' => 202, 'group_id' => 6, 'url_pattern' => '/b/', 'match_type' => 'exact', 'asset_handle' => 'y', 'asset_type' => 'css', 'device_type' => 'all', 'label' => null ] ];

        $data = $this->run_detect( true );
        $this->assertSame( true, $data['can_push'] );
        $this->assertSame( false, $data['has_active_cu_rules'], 'rules in a disabled group are not active' );
    }

    public function test_a_failing_cu_rule_read_keeps_push_and_the_rest_of_the_payload(): void {
        class_alias( ThrowingCuRuleRepository::class, 'CodeUnloader\\Core\\RuleRepository' );
        $log = tempnam( sys_get_temp_dir(), 'drspeed-aias-log' );
        ini_set( 'error_log', $log );

        $data = $this->run_detect( true );
        $this->assertSame( true, $data['can_push'], 'Code Unloader is active and loaded: a failed rule read must not hide Sync and Push' );
        $this->assertSame( false, $data['has_active_cu_rules'] );
        foreach ( [ 'balance', 'cu_state', 'cu_actions' ] as $key ) {
            $this->assertArrayHasKey( $key, $data );
        }
        $this->assertSame( 'active', $data['cu_state'] );
        $this->assertStringContainsString( 'rule read failed', (string) file_get_contents( $log ), 'the failure is logged server-side' );
        @unlink( $log );
    }

    public function test_a_failing_push_check_reports_no_push_and_keeps_the_rest_of_the_payload(): void {
        // The class lookup itself fails (a broken autoloader), so can_push() throws before any rule read.
        spl_autoload_register( function ( $class ) {
            if ( 'CodeUnloader\\Core\\RuleRepository' === $class ) {
                throw new \RuntimeException( 'class lookup failed' );
            }
        } );
        $log = tempnam( sys_get_temp_dir(), 'drspeed-aias-log' );
        ini_set( 'error_log', $log );

        $data = $this->run_detect( true );
        $this->assertSame( false, $data['can_push'] );
        $this->assertSame( false, $data['has_active_cu_rules'] );
        $this->assertSame( 'active', $data['cu_state'] );
        $this->assertArrayHasKey( 'balance', $data );
        $this->assertStringContainsString( 'class lookup failed', (string) file_get_contents( $log ), 'the failure is logged server-side' );
        @unlink( $log );
    }
}
