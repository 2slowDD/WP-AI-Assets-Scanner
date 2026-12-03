<?php
namespace DrSpeedAIAS\Tests;

use DrSpeedAIAS\Scanner\PluginDetector;
use WP_Mock;
use WP_Mock\Tools\TestCase;

/**
 * Code Unloader's install state and what the current user may do about it, through the real
 * PluginDetector::detect() with only WordPress functions stubbed.
 */
class PluginDetectorCuStateTest extends TestCase {
    private const CU     = 'code-unloader/code-unloader.php';
    private const ACTION = 'activate-plugin_code-unloader/code-unloader.php';

    public function setUp(): void {
        parent::setUp();
        WP_Mock::setUp();
        WP_Mock::userFunction( 'get_option' )->andReturnUsing( fn( $k, $default = false ) => $default );
    }
    public function tearDown(): void { WP_Mock::tearDown(); parent::tearDown(); }

    /**
     * @param array{active?:bool,installed?:bool,can_activate?:bool,can_install?:bool,wp?:string,multisite?:bool} $s
     */
    private function detect_with( array $s ): array {
        $s += [ 'active' => false, 'installed' => false, 'can_activate' => true, 'can_install' => true, 'wp' => '6.5', 'multisite' => false ];

        WP_Mock::userFunction( 'is_plugin_active' )->with( self::CU )->andReturn( $s['active'] );
        WP_Mock::userFunction( 'is_plugin_active' )->andReturn( false );
        WP_Mock::userFunction( 'get_plugin_data' )->andReturn( [ 'Version' => '1.4.12' ] );
        WP_Mock::userFunction( 'get_plugins' )->andReturn( $s['installed'] ? [ self::CU => [ 'Name' => 'Code Unloader' ] ] : [ 'hello.php' => [ 'Name' => 'Hello Dolly' ] ] );
        WP_Mock::userFunction( 'current_user_can' )->with( 'activate_plugin', self::CU )->andReturn( $s['can_activate'] );
        WP_Mock::userFunction( 'current_user_can' )->with( 'install_plugins' )->andReturn( $s['can_install'] );
        WP_Mock::userFunction( 'get_bloginfo' )->with( 'version' )->andReturn( $s['wp'] );
        WP_Mock::userFunction( 'is_multisite' )->andReturn( $s['multisite'] );
        WP_Mock::userFunction( 'admin_url' )->andReturnUsing( fn( $p = '' ) => 'https://site.test/wp-admin/' . $p );
        WP_Mock::userFunction( 'wp_create_nonce' )->with( self::ACTION )->andReturn( 'n0nce-for-activate' );
        WP_Mock::userFunction( 'wp_create_nonce' )->andReturn( 'wrong-action-nonce' );
        // WordPress's add_query_arg() does not encode values.
        WP_Mock::userFunction( 'add_query_arg' )->andReturnUsing(
            fn( array $args, string $url ) => $url . '?' . implode( '&', array_map( fn( $k, $v ) => $k . '=' . $v, array_keys( $args ), $args ) )
        );
        // Like core's wp_nonce_url(): the result is HTML-escaped ('&' becomes '&amp;'), which breaks
        // a URL that travels in JSON. Stubbed so a switch to it fails on that assertion, not on a missing stub.
        WP_Mock::userFunction( 'wp_nonce_url' )->andReturnUsing(
            fn( string $url, $action = -1, string $name = '_wpnonce' ) => str_replace( '&', '&amp;', $url . '&' . $name . '=n0nce-for-activate' )
        );

        return ( new PluginDetector() )->detect();
    }

    public function test_active(): void {
        $r = $this->detect_with( [ 'active' => true, 'installed' => true ] );
        $this->assertSame( 'active', $r['cu_state'] );
        $this->assertSame( [ 'install' => false, 'activate_via' => '', 'activate_url' => '' ], $r['cu_actions'] );
        $this->assertFalse( $r['cu_missing'], 'cu_missing keeps its value' );
    }

    public function test_inactive_is_not_missing_but_cu_missing_stays_true(): void {
        $r = $this->detect_with( [ 'installed' => true ] );
        $this->assertSame( 'inactive', $r['cu_state'] );
        $this->assertTrue( $r['cu_missing'], 'cu_missing still means "not active" (back-compat)' );
        $this->assertFalse( $r['cu_actions']['install'], 'nothing to install when the plugin is already on the site' );
        $this->assertSame( 'ajax', $r['cu_actions']['activate_via'] );
    }

    public function test_missing_on_wp_65_installs_and_activates_over_ajax(): void {
        $r = $this->detect_with( [] );
        $this->assertSame( 'missing', $r['cu_state'] );
        $this->assertSame( [ 'install' => true, 'activate_via' => 'ajax', 'activate_url' => '' ], $r['cu_actions'] );
    }

    public function test_missing_below_65_single_site_uses_the_activate_link(): void {
        $r = $this->detect_with( [ 'wp' => '6.4.3' ] );
        $this->assertTrue( $r['cu_actions']['install'] );
        $this->assertSame( 'link', $r['cu_actions']['activate_via'] );

        $url = $r['cu_actions']['activate_url'];
        $this->assertStringNotContainsString( '&amp;', $url, 'the URL is not HTML-escaped' );
        $parts = parse_url( $url );
        $this->assertSame( 'site.test', $parts['host'] );
        $this->assertSame( '/wp-admin/plugins.php', $parts['path'] );
        parse_str( $parts['query'], $q );
        $this->assertSame( 'activate', $q['action'] );
        $this->assertSame( self::CU, $q['plugin'] );
        $this->assertSame( 'n0nce-for-activate', $q['_wpnonce'], "the nonce was created for exactly '" . self::ACTION . "'" );
        $this->assertCount( 3, $q, 'no other parameter' );
    }

    public function test_a_release_candidate_of_65_is_not_treated_as_65(): void {
        $r = $this->detect_with( [ 'wp' => '6.5-RC1' ] );
        $this->assertSame( 'link', $r['cu_actions']['activate_via'], 'the activate AJAX action is only promised from 6.5 final' );
    }

    public function test_multisite_below_65_offers_nothing(): void {
        $r = $this->detect_with( [ 'wp' => '6.4.3', 'multisite' => true ] );
        $this->assertSame( [ 'install' => false, 'activate_via' => '', 'activate_url' => '' ], $r['cu_actions'] );
    }

    public function test_multisite_on_65_uses_ajax(): void {
        $r = $this->detect_with( [ 'multisite' => true ] );
        $this->assertSame( [ 'install' => true, 'activate_via' => 'ajax', 'activate_url' => '' ], $r['cu_actions'] );
    }

    public function test_without_install_plugins_there_is_no_install(): void {
        // DISALLOW_FILE_MODS and a multisite non-super-admin both surface as this capability being false.
        $r = $this->detect_with( [ 'can_install' => false ] );
        $this->assertSame( 'missing', $r['cu_state'] );
        $this->assertFalse( $r['cu_actions']['install'] );
        $this->assertSame( 'ajax', $r['cu_actions']['activate_via'] );
    }

    public function test_without_activate_plugin_there_is_nothing_at_all(): void {
        $r = $this->detect_with( [ 'can_activate' => false ] );
        $this->assertSame( [ 'install' => false, 'activate_via' => '', 'activate_url' => '' ], $r['cu_actions'], 'nobody is left with an installed plugin they cannot activate' );
    }

    public function test_inactive_below_65_single_site_gets_a_link(): void {
        $r = $this->detect_with( [ 'installed' => true, 'wp' => '6.2' ] );
        $this->assertSame( 'link', $r['cu_actions']['activate_via'] );
        $this->assertNotSame( '', $r['cu_actions']['activate_url'] );
        $this->assertFalse( $r['cu_actions']['install'] );
    }
}
