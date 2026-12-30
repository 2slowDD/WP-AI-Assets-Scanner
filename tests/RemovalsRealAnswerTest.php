<?php
namespace DrSpeedAIAS\Tests;

use DrSpeedAIAS\Tests\Support\RemovalsFixture;
use WP_Mock;
use WP_Mock\Tools\TestCase;

require_once __DIR__ . '/Support/RemovalsFixture.php';

/**
 * Whole answers of the scanner's status address as they came from scans (names and addresses replaced, its bot-check notes left out),
 * through the real do_build_result(). Every file of the answer has an older row in the Aggressive group;
 * what must end and what may only be named is worked out here from the raw answer, without the code under test.
 *
 * @runTestsInSeparateProcesses
 * @preserveGlobalState disabled
 */
class RemovalsRealAnswerTest extends TestCase {
    use RemovalsFixture;

    public function setUp(): void { parent::setUp(); WP_Mock::setUp(); $this->boot(); }
    public function tearDown(): void { $_POST = $_GET = []; WP_Mock::tearDown(); parent::tearDown(); }

    public function test_real_answers(): void {
        $files = glob( __DIR__ . '/fixtures/removals/status-answer-*.json' );
        $this->assertGreaterThanOrEqual( 2, count( $files ) );
        $seen = [ 'ends' => 0, 'mark' => 0 ];
        foreach ( $files as $i => $file ) {
            $this->options = [];
            $this->boot();
            $answer = json_decode( (string) file_get_contents( $file ), true );
            $want   = [];
            $named  = [];
            foreach ( $answer['pages'] as $page ) {
                foreach ( $page['assets'] as $asset ) {
                    $id = $this->old_rule( $asset['handle'], $this->aggr, [
                        'url_pattern' => rtrim( $page['url'], '/' ),
                        'asset_type'  => 'script' === $asset['type'] ? 'js' : 'css',
                    ] );
                    foreach ( [ 'desktop', 'mobile' ] as $device ) {
                        $share        = $asset[ $device ]['coverage'] ?? null;
                        if ( true !== ( $asset[ $device ]['loaded'] ?? null ) || 'needed' !== ( $asset[ $device ]['bucket'] ?? null ) ) { continue; }
                        if ( 0.001 === $share ) {
                            $named[ $id ][] = $device;
                            $seen['mark']++;
                        } elseif ( is_numeric( $share ) && $share > 0.25 ) {
                            $want[ $id ][] = $device;
                            $seen['ends']++;
                        }
                    }
                }
            }
            $scan = $this->scan( "job-$i", $answer['pages'], null, array_diff_key( $answer, [ 'pages' => 0 ] ) );
            $this->assertArrayHasKey( 'rules', $scan, basename( $file ) );
            $this->assertSame( $want, array_column( $scan['removals_to_end'] ?? [], 'ends_on', 'row_id' ), basename( $file ) );
            $this->assertSame( $named, array_column( $scan['removals_unproven'] ?? [], 'devices', 'row_id' ), basename( $file ) . ': kept after a check, so it is only named' );
        }
        $this->assertGreaterThan( 0, $seen['ends'], 'one answer has a file in use above a quarter' );
        $this->assertGreaterThan( 0, $seen['mark'], 'one answer has the mark of a failed check (0.001)' );
    }
}
