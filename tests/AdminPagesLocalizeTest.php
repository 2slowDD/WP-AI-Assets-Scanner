<?php
namespace DrSpeedAIAS\Tests;

use DrSpeedAIAS\Admin\AdminPages;
use WP_Mock;
use WP_Mock\Tools\TestCase;

defined( 'DRSPEED_AIAS_ASSET_VERSION' ) || define( 'DRSPEED_AIAS_ASSET_VERSION', '0.0.0-test' );

/**
 * 1.9.14 (R12/R13) — drspeedAias.thousandsSep through the REAL AdminPages::enqueue_assets() on the
 * scanner screen (P17: the production localize call runs, not a helper). WP_Locale stores a space
 * thousands separator as the entity '&nbsp;'; the page must hand scanner.js the decoded character
 * (U+00A0), which it writes as text, so Sync's counts group like Push's number_format_i18n().
 */
class AdminPagesLocalizeTest extends TestCase {
    /** @var array<string,array> object name => localized data */
    private array $localized = [];
    private $saved_locale = null;

    public function setUp(): void {
        parent::setUp();
        WP_Mock::setUp();
        $this->localized    = [];
        $this->saved_locale = $GLOBALS['wp_locale'] ?? null;
        WP_Mock::userFunction( 'wp_enqueue_style' )->andReturn( true );
        WP_Mock::userFunction( 'wp_enqueue_script' )->andReturn( true );
        WP_Mock::userFunction( 'wp_localize_script' )->andReturnUsing( function ( $handle, $name, $data ) {
            $this->localized[ $name ] = $data;
            return true;
        } );
        WP_Mock::userFunction( 'admin_url' )->andReturnUsing( fn( $p = '' ) => 'https://site.test/wp-admin/' . $p );
        WP_Mock::userFunction( 'wp_create_nonce' )->andReturn( 'nonce' );
        WP_Mock::userFunction( 'get_home_url' )->andReturn( 'https://site.test' );
        WP_Mock::userFunction( 'get_current_user_id' )->andReturn( 1 );
        WP_Mock::userFunction( 'get_option' )->andReturnUsing( fn( $name, $default = false ) => $default );
        WP_Mock::userFunction( 'get_user_meta' )->andReturn( '' );
        WP_Mock::userFunction( 'get_transient' )->andReturn( false );
        WP_Mock::userFunction( 'is_plugin_active' )->andReturn( false );
        WP_Mock::userFunction( '__' )->andReturnUsing( fn( $s ) => $s );
    }

    public function tearDown(): void {
        if ( null === $this->saved_locale ) {
            unset( $GLOBALS['wp_locale'] );
        } else {
            $GLOBALS['wp_locale'] = $this->saved_locale;
        }
        WP_Mock::tearDown();
        parent::tearDown();
    }

    private function locale( string $thousands_sep ): void {
        $GLOBALS['wp_locale'] = (object) [ 'number_format' => [ 'thousands_sep' => $thousands_sep, 'decimal_point' => ',' ] ];
    }

    public function test_an_nbsp_entity_separator_is_localized_as_the_character(): void {
        $this->locale( '&nbsp;' );
        ( new AdminPages() )->enqueue_assets( 'toplevel_page_drspeed-aias' );
        $this->assertArrayHasKey( 'drspeedAias', $this->localized, 'the real enqueue localized drspeedAias (non-vacuity)' );
        $this->assertSame( "\u{00A0}", $this->localized['drspeedAias']['thousandsSep'] );
    }

    public function test_a_plain_separator_passes_through(): void {
        $this->locale( '.' );
        ( new AdminPages() )->enqueue_assets( 'toplevel_page_drspeed-aias' );
        $this->assertSame( '.', $this->localized['drspeedAias']['thousandsSep'] );
    }

    public function test_no_wp_locale_falls_back_to_a_comma(): void {
        unset( $GLOBALS['wp_locale'] );
        ( new AdminPages() )->enqueue_assets( 'toplevel_page_drspeed-aias' );
        $this->assertSame( ',', $this->localized['drspeedAias']['thousandsSep'] );
    }
}
