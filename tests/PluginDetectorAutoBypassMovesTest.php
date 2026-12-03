<?php
namespace DrSpeedAIAS\Tests;

use DrSpeedAIAS\Admin\ScannerAjax;
use DrSpeedAIAS\Scanner\PluginDetector;
use WP_Mock;
use WP_Mock\Tools\TestCase;

/**
 * A plugin that honours a per-request "off" parameter gets the green automatic-bypass row,
 * and its parameter reaches every same-host scan URL exactly once.
 */
class PluginDetectorAutoBypassMovesTest extends TestCase {
    public function setUp(): void {
        parent::setUp();
        WP_Mock::setUp();
        // Plugin constant the payload builder embeds; not defined by bootstrap.php.
        if ( ! defined( 'DRSPEED_AIAS_WPSERVICE_BASE' ) ) {
            define( 'DRSPEED_AIAS_WPSERVICE_BASE', 'https://wpservice.pro' );
        }
    }
    public function tearDown(): void { WP_Mock::tearDown(); parent::tearDown(); }

    /** @return array<string,array{0:string,1:string,2:string,3:string}> file, slug, label, parameter */
    public function provide_moves(): array {
        return [
            'Perfmatters'       => [ 'perfmatters/perfmatters.php', 'perfmatters', 'Perfmatters', 'perfmattersoff' ],
            'Asset CleanUp'     => [ 'wp-asset-clean-up/wpacu.php', 'wp-asset-clean-up', 'Asset CleanUp', 'wpacu_no_load' ],
            'Asset CleanUp Pro' => [ 'wp-asset-clean-up-pro/wpacu.php', 'wp-asset-clean-up-pro', 'Asset CleanUp', 'wpacu_no_load' ],
            'NitroPack'         => [ 'nitropack/main.php', 'nitropack', 'NitroPack', 'nonitro' ],
        ];
    }

    private function stub_wp( string $active_file ): void {
        WP_Mock::userFunction( 'is_plugin_active' )->with( $active_file )->andReturn( true );
        WP_Mock::userFunction( 'is_plugin_active' )->andReturn( false );
        WP_Mock::userFunction( 'get_plugins' )->andReturn( [] );
        WP_Mock::userFunction( 'current_user_can' )->andReturn( false );
        WP_Mock::userFunction( 'get_option' )->andReturnUsing(
            fn( string $name, $default = '' ) => 'drspeed_aias_secret' === $name ? 'test-scanner-secret' : $default
        );
        WP_Mock::userFunction( 'home_url' )->andReturn( 'https://example.com' );
        WP_Mock::userFunction( 'is_ssl' )->andReturn( true );
        WP_Mock::userFunction( 'wp_parse_url' )->andReturnUsing(
            function ( string $url, ?int $component = null ) {
                $parts = parse_url( $url );
                if ( null === $component ) {
                    return $parts;
                }
                $map = [ PHP_URL_SCHEME => 'scheme', PHP_URL_HOST => 'host', PHP_URL_PATH => 'path', PHP_URL_QUERY => 'query' ];
                return $parts[ $map[ $component ] ?? '' ] ?? null;
            }
        );
        WP_Mock::userFunction( 'sanitize_url' )->andReturnUsing( fn( $u ) => $u );
        WP_Mock::userFunction( 'esc_url_raw' )->andReturnUsing( fn( $u ) => $u );
        WP_Mock::userFunction( 'set_url_scheme' )->andReturnUsing( fn( string $url, $scheme = null ) => $url );
        WP_Mock::userFunction( 'add_query_arg' )->andReturnUsing(
            function ( $args, $url = '' ) {
                if ( empty( $args ) ) {
                    return $url;
                }
                $sep = ( strpos( (string) $url, '?' ) === false ) ? '?' : '&';
                return $url . $sep . http_build_query( $args );
            }
        );
    }

    /** @dataProvider provide_moves */
    public function test_detect_lists_it_as_an_automatic_bypass_only( string $file, string $slug, string $label, string $param ): void {
        $this->stub_wp( $file );
        $result = ( new PluginDetector() )->detect();

        $this->assertSame( [ $param ], $result['auto_bypass'][ $slug ] ?? null, "$label is an automatic bypass" );
        $this->assertSame( $label, $result['auto_bypass_labels'][ $slug ] ?? null );
        $this->assertArrayNotHasKey( $label, $result['soft_warn'], "$label is no longer a warning row" );
        $this->assertArrayNotHasKey( $label, $result['soft_block'], "$label is not a gate" );
    }

    /** @dataProvider provide_moves */
    public function test_detect_typed_returns_it_as_class_a( string $file, string $slug, string $label, string $param ): void {
        $this->stub_wp( $file );
        $typed = ( new PluginDetector() )->detect_typed();

        $this->assertArrayHasKey( $file, $typed, "$label is detected by its real main file" );
        $this->assertSame( 'A', $typed[ $file ]['class'] );
        $this->assertSame( $param, $typed[ $file ]['bypass_query'] );
    }

    /** @dataProvider provide_moves */
    public function test_a_same_host_scan_url_carries_the_parameter_exactly_once( string $file, string $slug, string $label, string $param ): void {
        $this->stub_wp( $file );
        $intent = [
            'urls'                  => [ 'https://example.com/a', 'https://example.com/b?x=1' ],
            'submitted_urls'        => [ 'https://example.com/a', 'https://example.com/b?x=1' ],
            'extra_time_urls'       => [],
            'extra_time_count'      => 0,
            'page_count'            => 2,
            'target_bypass_per_url' => [],
            'target_stack_summary'  => null,
        ];

        [ $payload ] = ( new ScannerAjax() )->build_submit_payload( $intent, 'FIXED_BYPASS_TOKEN' );

        $urls = array_column( $payload['pages'], 'url' );
        $this->assertCount( 2, $urls, 'both pages were built (non-vacuity)' );
        foreach ( $urls as $url ) {
            $this->assertSame( 1, substr_count( $url, $param ), "'$param' appears exactly once in $url" );
        }
    }

    public function test_swift_performance_keeps_its_gate(): void {
        $this->stub_wp( 'swift-performance-lite/performance.php' );
        $result = ( new PluginDetector() )->detect();
        $this->assertArrayHasKey( 'Swift Performance', $result['soft_block'], 'Swift has no off parameter, so the confirm gate stays' );
        $this->assertArrayNotHasKey( 'swift-performance-lite', $result['auto_bypass'] );
    }
}
