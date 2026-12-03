<?php
namespace DrSpeedAIAS\Tests;

use DrSpeedAIAS\Admin\AdminPages;
use WP_Mock;
use WP_Mock\Tools\TestCase;

defined( 'DRSPEED_AIAS_ASSET_VERSION' ) || define( 'DRSPEED_AIAS_ASSET_VERSION', '0.0.0-test' );

/**
 * The scanner screen — and only it — loads WordPress's own plugin installer script and prints
 * WordPress's own credentials dialog, the latter only for users who may install plugins.
 */
class AdminPagesCuInstallAssetsTest extends TestCase {
    /** @var array<string,array> handle => deps */
    private array $deps = [];

    public function setUp(): void {
        parent::setUp();
        WP_Mock::setUp();
        $this->deps = [];
        $GLOBALS['wp_locale'] = (object) [ 'number_format' => [ 'thousands_sep' => ',', 'decimal_point' => '.' ] ];
        WP_Mock::userFunction( 'wp_enqueue_style' )->andReturn( true );
        WP_Mock::userFunction( 'wp_enqueue_script' )->andReturnUsing( function ( $handle, $src = '', $deps = [] ) {
            $this->deps[ $handle ] = $deps;
            return true;
        } );
        WP_Mock::userFunction( 'wp_localize_script' )->andReturn( true );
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
        unset( $GLOBALS['wp_locale'] );
        WP_Mock::tearDown();
        parent::tearDown();
    }

    public function test_the_scanner_screen_loads_the_core_installer_script_and_hooks_the_footer(): void {
        $pages = new AdminPages();
        WP_Mock::expectActionAdded( 'admin_footer', [ $pages, 'print_cu_install_footer' ] );

        $pages->enqueue_assets( 'toplevel_page_drspeed-aias' );

        $this->assertSame( [ 'updates' ], $this->deps['drspeed-aias-scanner'] ?? null );
        $this->assertConditionsMet();
    }

    /** @dataProvider provide_other_screens */
    public function test_no_other_screen_changes( $hook ): void {
        $pages = new AdminPages();
        WP_Mock::expectActionNotAdded( 'admin_footer', [ $pages, 'print_cu_install_footer' ] );

        $pages->enqueue_assets( $hook );

        $this->assertArrayNotHasKey( 'drspeed-aias-scanner', $this->deps );
        foreach ( $this->deps as $handle => $deps ) {
            $this->assertNotContains( 'updates', (array) $deps, "$handle must not pull in the installer script" );
        }
        $this->assertConditionsMet();
    }

    public function provide_other_screens(): array {
        return [
            'settings'  => [ 'dr-speed-ai-assets-scanner_page_drspeed-aias-settings' ],
            'history'   => [ 'dr-speed-ai-assets-scanner_page_drspeed-aias-history' ],
            'plugins'   => [ 'plugins.php' ],
            'dashboard' => [ 'index.php' ],
            'null hook' => [ null ],
        ];
    }

    public function test_the_footer_prints_core_dialogs_for_a_user_who_can_install_plugins(): void {
        WP_Mock::userFunction( 'current_user_can' )->with( 'install_plugins' )->andReturn( true );
        WP_Mock::userFunction( 'wp_print_request_filesystem_credentials_modal' )->once();
        WP_Mock::userFunction( 'wp_print_admin_notice_templates' )->once();

        ( new AdminPages() )->print_cu_install_footer( '' );
        $this->assertConditionsMet();
    }

    public function test_the_footer_prints_nothing_without_install_plugins(): void {
        WP_Mock::userFunction( 'current_user_can' )->with( 'install_plugins' )->andReturn( false );
        WP_Mock::userFunction( 'wp_print_request_filesystem_credentials_modal' )->never();
        WP_Mock::userFunction( 'wp_print_admin_notice_templates' )->never();

        ( new AdminPages() )->print_cu_install_footer( null );
        $this->assertConditionsMet();
    }
}
