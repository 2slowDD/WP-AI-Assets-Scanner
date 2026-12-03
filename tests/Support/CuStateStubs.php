<?php
namespace DrSpeedAIAS\Tests\Support;

use WP_Mock;

/**
 * Neutral answers for the two WordPress functions PluginDetector::detect() asks when Code
 * Unloader is not active: "nothing installed, and this user may not activate plugins". Call it
 * AFTER a test's own, more specific current_user_can()->with( … ) stubs.
 */
final class CuStateStubs {
    public static function defaults(): void {
        WP_Mock::userFunction( 'get_plugins' )->andReturn( [] );
        WP_Mock::userFunction( 'current_user_can' )->andReturn( false );
    }
}
