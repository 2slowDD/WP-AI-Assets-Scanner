<?php
namespace DrSpeedAIAS\Tests;

use DrSpeedAIAS\Admin\ScannerAjax;
use DrSpeedAIAS\Tests\Support\CuRepoFake;
use DrSpeedAIAS\Tests\Support\RemovalsFixture;
use WP_Mock;
use WP_Mock\Tools\TestCase;

require_once __DIR__ . '/Support/RemovalsFixture.php';

/**
 * The live request behind the result screen (spec 2026-12-29 Rev 5.1 §5, "What the screen shows is
 * counted live"; T3, T3b, T9, T16): what a Sync would end now, and the files older rules still
 * unload that it leaves alone. Through the real scan and the real handler.
 *
 * @runTestsInSeparateProcesses
 * @preserveGlobalState disabled
 */
class RemovalsStateTest extends TestCase {
    use RemovalsFixture;

    public function setUp(): void { parent::setUp(); WP_Mock::setUp(); $this->boot(); }
    public function tearDown(): void { $_POST = []; WP_Mock::tearDown(); parent::tearDown(); }

    /** @return string[] "path: name, name" per page. */
    /** Registered for signed-in users only: WP_Mock fails on a missing hook, and nothing hooks the public one. */
    public function test_the_action_is_registered(): void {
        $ajax = new ScannerAjax();
        WP_Mock::expectActionAdded( 'wp_ajax_drspeed_aias_removals_state', [ $ajax, 'removals_state' ] );
        WP_Mock::expectActionNotAdded( 'wp_ajax_nopriv_drspeed_aias_removals_state', [ $ajax, 'removals_state' ] );
        $ajax->register();
        $this->assertConditionsMet();
    }

    /** T3b — a file with little use, one that loads on one device, two pages; and what is offered. */
    public function test_what_the_screen_is_told(): void {
        $this->old_rule( 'little', $this->aggr );
        $this->old_rule( 'one-device', $this->aggr );
        $this->old_rule( 'little', $this->aggr, [ 'url_pattern' => 'https://site.test' ] );
        $this->old_rule( 'little', $this->aggr, [ 'url_pattern' => 'https://site.test/' ] );
        $this->old_rule( 'loads-now', $this->safe );
        $this->old_rule( 'too-new', $this->aggr, [ 'created_at' => gmdate( 'Y-m-d H:i:s' ) ] );
        $this->scan( 'job-1', [
            $this->page_row( [ 'little' => 'used_16_both', 'one-device' => 'kept_desktop_only', 'loads-now' => 'used_60_both', 'too-new' => 'kept_after_check' ] ),
            $this->page_row( [ 'little' => 'kept_after_check' ], [], 'https://site.test/' ),
        ] );
        CuRepoFake::$log = [];
        $before = $this->options;
        $state  = $this->live( 'job-1' );
        $this->assertTrue( $state['ok'] );
        $this->assertSame( [ 'files' => 1, 'pages' => 1 ], $state['data']['endings'] );
        $this->assertSame( [ 2, 3, 0, [ '/shop: little, one-device', '/: little' ] ], [ $state['data']['kept']['files'], $state['data']['kept']['rules'], $state['data']['kept']['more_pages'], self::lines( $state['data']['kept'] ) ] );
        $this->assertSame( 0, $state['data']['changed']['files'] );
        $this->assertSame( [ $before, [] ], [ $this->options, CuRepoFake::$log ], 'it writes nothing' );
    }

    /** T3b — a line goes once the owner deleted the rule, changed it, or a newer scan removes the file again. */
    public function test_a_line_that_no_longer_holds_is_gone(): void {
        $gone = [
            'deleted'      => fn( $id ) => CuRepoFake::delete_rule( $id ),
            'labelled'     => fn( $id ) => CuRepoFake::$rules[ $id ]['label'] = 'mine',
            'group off'    => fn() => CuRepoFake::update_group( $this->aggr, [ 'enabled' => 0 ] ),
            'a newer scan' => fn() => $this->scan( 'job-2', [ $this->page_row( [ 'file' => 'removable' ] ) ], $this->start + 60 ),
        ];
        foreach ( $gone as $name => $change ) {
            $this->options = [];
            $this->boot();
            CuRepoFake::$persistent = true;
            $id = $this->old_rule( 'file', $this->aggr );
            $this->scan( 'job-1', [ $this->page_row( [ 'file' => 'kept_after_check' ] ) ] );
            CuRepoFake::warm();
            $this->assertSame( 1, $this->live( 'job-1' )['data']['kept']['files'], $name );
            $change( $id );
            $this->assertSame( 0, $this->live( 'job-1' )['data']['kept']['files'], $name );
        }
    }

    /** T3b — text 13b: a rule with the owner's label, and one in an older scanner group they switched on; gone when that group goes off. */
    public function test_rules_the_owner_changed_are_named_apart(): void {
        $older = CuRepoFake::create_group( 'AA Scanner — Safe v2' );
        $this->old_rule( 'labelled', $this->aggr, [ 'label' => 'mine' ] );
        $this->old_rule( 'in-older-group', $older );
        $this->old_rule( 'labelled-little-use', $this->aggr, [ 'label' => 'mine' ] );
        $this->scan( 'job-1', [ $this->page_row( [ 'labelled' => 'used_60_both', 'in-older-group' => 'used_16_both', 'labelled-little-use' => 'used_16_both' ] ) ] );
        $state = $this->live( 'job-1' )['data'];
        $this->assertSame( [ 0, 0, [ '/shop: labelled, in-older-group' ] ], [ $state['endings']['files'], $state['kept']['files'], self::lines( $state['changed'] ) ] );
        CuRepoFake::update_group( $older, [ 'enabled' => 0 ] );
        $this->assertSame( [ '/shop: labelled' ], self::lines( $this->live( 'job-1' )['data']['changed'] ) );
    }

    /** Texts 13, 13b — a stylesheet and a script of one name are told apart, across both lists; a file whose rows cover both devices is not said to be one device's. */
    public function test_names_that_would_be_mistaken(): void {
        $this->old_rule( 'swiper', $this->aggr );
        $this->old_rule( 'swiper', $this->aggr, [ 'asset_type' => 'js', 'label' => 'mine' ] );
        $this->old_rule( 'half', $this->aggr );
        $this->old_rule( 'half', $this->aggr, [ 'device_type' => 'desktop' ] );
        $this->old_rule( 'phone', $this->aggr, [ 'device_type' => 'mobile', 'label' => 'mine' ] );
        $this->scan( 'job-1', [ $this->page_row( [ 'half' => 'used_40_mobile_only' ], [ 'assets' => [
            self::row( 'kept_after_check', 'swiper' ), self::row( 'script_used_60', 'swiper' ), self::row( 'used_40_mobile_only', 'half' ), self::row( 'used_60_both', 'phone' ) ] ] ) ] );
        $state = $this->live( 'job-1' )['data'];
        $this->assertSame( [ [ '/shop: swiper (css), half (desktop only)' ], [ '/shop: swiper (js), phone (mobile only)' ] ], [ self::lines( $state['kept'] ), self::lines( $state['changed'] ) ] );
    }

    /** T3b — at most five pages and ten names, the rest is counted. */
    public function test_long_lists_are_cut(): void {
        $pages = [];
        for ( $p = 1; $p <= 7; $p++ ) {
            $files = [];
            for ( $f = 1; $f <= 12; $f++ ) {
                $this->old_rule( "f$f", $this->aggr, [ 'url_pattern' => "https://site.test/p$p" ] );
                $files[ "f$f" ] = 'kept_after_check';
            }
            $pages[] = $this->page_row( $files, [], "https://site.test/p$p/" );
        }
        $this->scan( 'job-1', $pages );
        $kept = $this->live( 'job-1' )['data']['kept'];
        $this->assertSame( [ 12, 84, 5, 2, 10, 2 ], [ $kept['files'], $kept['rules'], count( $kept['pages'] ), $kept['more_pages'], count( $kept['pages'][0]['names'] ), $kept['pages'][0]['more'] ] );
    }

    /** After a Sync the endings are gone from the screen, the named files stay. */
    public function test_after_a_sync(): void {
        $this->old_rule( 'ends', $this->aggr );
        $this->old_rule( 'kept', $this->aggr );
        $this->scan( 'job-1', [ $this->page_row( [ 'ends' => 'used_60_both', 'kept' => 'kept_after_check' ] ) ] );
        $this->assertSame( 1, $this->live( 'job-1' )['data']['endings']['files'] );
        $this->sync( 'job-1' );
        $this->assertSame( [ 0, 1 ], [ $this->live( 'job-1' )['data']['endings']['files'], $this->live( 'job-1' )['data']['kept']['files'] ] );
    }

    /** T16 — refused without a nonce and for a user without manage_options; an unknown or damaged scan is an error, not a fatal. */
    public function test_who_may_ask_and_what_is_no_scan(): void {
        $this->old_rule( 'file', $this->aggr );
        $this->scan( 'job-1', [ $this->page_row( [ 'file' => 'kept_after_check' ] ) ] );
        $this->nonce_ok = false;
        $this->assertSame( [ 'ok' => false, 'data' => 'nonce' ], $this->live( 'job-1' ) );
        $this->nonce_ok   = true;
        $this->may_manage = false;
        $this->assertSame( [ 'ok' => false, 'data' => 'Forbidden' ], $this->live( 'job-1' ) );
        $this->may_manage = true;
        $this->assertTrue( $this->live( 'job-1' )['ok'] );
        $this->assertFalse( $this->live( 'unknown' )['ok'] );
        $this->assertFalse( $this->live( 'job-1', [ 'job_id' => [ 'x' ] ] )['ok'] );
        $this->options['drspeed_aias_json_job-1'] = '{"removals_unproven":"x","removals_to_end":[[]],"removals_ended":5,"scanned_patterns":{"a":[]}}';
        $state = $this->live( 'job-1' );
        $this->assertSame( [ true, 0, 0, 0 ], [ $state['ok'], $state['data']['endings']['files'], $state['data']['kept']['files'], $state['data']['changed']['files'] ] );
    }
}
