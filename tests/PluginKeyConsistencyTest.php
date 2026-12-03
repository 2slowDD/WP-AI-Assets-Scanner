<?php
namespace DrSpeedAIAS\Tests;

use DrSpeedAIAS\Scanner\BypassHandler;
use DrSpeedAIAS\Scanner\PluginDetector;
use PHPUnit\Framework\TestCase;

/**
 * One plugin, one main-file key. The detector keeps several lists keyed by "folder/main-file.php";
 * a list that spells a plugin's main file differently from its neighbours never matches
 * is_plugin_active(), so its row or gate silently never appears.
 */
class PluginKeyConsistencyTest extends TestCase {
    /** @return string[] plugin-file keys of a class constant (map keys, or list values) */
    private function keys_of( string $class, string $const ): array {
        $value = ( new \ReflectionClass( $class ) )->getConstant( $const );
        $this->assertIsArray( $value, "$const exists" );
        $this->assertNotEmpty( $value, "$const is not empty (non-vacuity)" );
        $out = [];
        foreach ( $value as $k => $v ) {
            $out[] = is_int( $k ) ? (string) $v : (string) $k;
        }
        return $out;
    }

    /** @return array<string,string[]> list name => keys */
    private function lists(): array {
        return [
            'AUTO_BYPASS'        => $this->keys_of( PluginDetector::class, 'AUTO_BYPASS' ),
            'SOFT_BLOCK'         => $this->keys_of( PluginDetector::class, 'SOFT_BLOCK' ),
            'SOFT_WARN'          => $this->keys_of( PluginDetector::class, 'SOFT_WARN' ),
            'SECURITY_WARN'      => $this->keys_of( PluginDetector::class, 'SECURITY_WARN' ),
            'OPTIMIZERS'         => $this->keys_of( PluginDetector::class, 'OPTIMIZERS' ),
            'PAGE_CACHE_PLUGINS' => $this->keys_of( PluginDetector::class, 'PAGE_CACHE_PLUGINS' ),
            'HOOK_REMOVAL_MAP'   => $this->keys_of( BypassHandler::class, 'HOOK_REMOVAL_MAP' ),
        ];
    }

    public function test_a_plugin_folder_is_keyed_by_one_main_file_in_every_list(): void {
        $by_folder = [];
        foreach ( $this->lists() as $list => $keys ) {
            foreach ( $keys as $key ) {
                $this->assertMatchesRegularExpression( '#^[^/]+/[^/]+\.php$#', $key, "$list key shape" );
                $by_folder[ explode( '/', $key )[0] ][ $key ][] = $list;
            }
        }
        $this->assertGreaterThan( 15, count( $by_folder ), 'the lists were read (non-vacuity)' );
        // Collect every split folder first, so one run names all of them.
        $split = [];
        foreach ( $by_folder as $folder => $variants ) {
            if ( count( $variants ) !== 1 ) {
                $split[ $folder ] = $variants;
            }
        }
        $this->assertSame( [], $split, 'A plugin folder has more than one main-file key (folder => key => lists): ' . json_encode( $split ) );
    }

    public function test_every_hook_removal_key_is_an_optimizer_key(): void {
        $optimizers = $this->keys_of( PluginDetector::class, 'OPTIMIZERS' );
        foreach ( $this->keys_of( BypassHandler::class, 'HOOK_REMOVAL_MAP' ) as $key ) {
            $this->assertContains( $key, $optimizers, "HOOK_REMOVAL_MAP key '$key' is not an OPTIMIZERS key, so its entry can never be reached" );
        }
    }

    public function test_an_auto_bypass_parameter_equals_the_optimizer_bypass_query(): void {
        $auto       = ( new \ReflectionClass( PluginDetector::class ) )->getConstant( 'AUTO_BYPASS' );
        $optimizers = ( new \ReflectionClass( PluginDetector::class ) )->getConstant( 'OPTIMIZERS' );
        $checked    = 0;
        foreach ( $auto as $file => $row ) {
            if ( ! isset( $optimizers[ $file ] ) || ! in_array( $optimizers[ $file ]['class'], [ 'A', 'A_star' ], true ) ) {
                continue;
            }
            $this->assertSame( [ $optimizers[ $file ]['bypass_query'] ], $row[1], "AUTO_BYPASS and OPTIMIZERS disagree on the parameter for '$file' — the scan URL would carry two different keys" );
            $checked++;
        }
        $this->assertGreaterThan( 0, $checked, 'at least one plugin sits in both lists (non-vacuity)' );
    }
}
