<?php
namespace DrSpeedAIAS\Tests;

use PHPUnit\Framework\TestCase;

/**
 * The scanner screen's Scan readiness panel never tells a user to switch off rate limiting,
 * bot protection or a firewall before scanning. The single exception is the advice shown after
 * a scan was actually rate-limited, which lives in one function: drspeedAiasThrottleAdvice().
 */
class NoPreScanDisableAdviceTest extends TestCase {
    /** "disable / turn off / switch off / deactivate … <a protection>" within one sentence. */
    private const ADVICE = '/\b(disabl\w*|turn(?:ing|ed)?\s+off|switch(?:ing|ed)?\s+off|deactivat\w*)\b[^.<>]{0,90}\b(rate[- ]limit\w*|bot[- ](?:protection|blocking|fight)\w*|WAF|firewall|Wordfence|Cloudflare)\b/i';

    /** The sentences this release removed; none may come back anywhere on the scanner screen. */
    private const REMOVED = [
        'Temporarily disable rate limiting before scanning',
        'Temporarily disable before scanning',
        'temporarily disable bot protection before scanning',
        'temporarily disable rate limiting and bot blocking',
        'Before you scan:',
        'cu-bot-notice',
    ];

    private function read( string $rel ): string {
        $src = file_get_contents( DRSPEED_AIAS_DIR . $rel );
        $this->assertIsString( $src );
        $this->assertNotSame( '', $src, "$rel was read (non-vacuity)" );
        return $src;
    }

    /** @return array{0:string,1:string} [ the function's body, the source without that body ] */
    private function split_function( string $src, string $name ): array {
        $start = strpos( $src, 'function ' . $name . '(' );
        $this->assertNotFalse( $start, "$name() exists" );
        $open  = strpos( $src, '{', $start );
        $depth = 0;
        for ( $i = $open, $n = strlen( $src ); $i < $n; $i++ ) {
            if ( '{' === $src[ $i ] ) {
                $depth++;
            } elseif ( '}' === $src[ $i ] && 0 === --$depth ) {
                return [ substr( $src, $open, $i - $open + 1 ), substr( $src, 0, $open ) . substr( $src, $i + 1 ) ];
            }
        }
        $this->fail( "$name() has no closing brace" );
    }

    public function test_security_reasons_do_not_ask_the_user_to_disable_anything(): void {
        $src = $this->read( 'includes/scanner/class-plugin-detector.php' );
        $this->assertSame( 1, preg_match( '/private const SECURITY_WARN = \[(.*?)\n    \];/s', $src, $m ), 'SECURITY_WARN block found' );
        $this->assertStringContainsString( 'Wordfence', $m[1], 'the block has content (non-vacuity)' );
        $this->assertSame( 0, preg_match( self::ADVICE, $m[1] ), 'a SECURITY_WARN reason advises disabling protection' );
        $this->assertSame( 0, preg_match( '/\bdisabl|\bturn off\b/i', $m[1] ), 'a SECURITY_WARN reason says "disable"' );
        foreach ( self::REMOVED as $gone ) {
            $this->assertStringNotContainsString( $gone, $src );
        }
    }

    public function test_the_scanner_page_template_has_no_such_advice(): void {
        $src = $this->read( 'admin/views/scanner-page.php' );
        $this->assertStringContainsString( 'cu-readiness-card', $src, 'this is the scanner template (non-vacuity)' );
        $this->assertSame( 0, preg_match( self::ADVICE, $src ), 'the scanner template advises disabling protection' );
        foreach ( self::REMOVED as $gone ) {
            $this->assertStringNotContainsString( $gone, $src );
        }
    }

    public function test_scanner_js_keeps_such_advice_only_inside_the_after_throttle_function(): void {
        $src = $this->read( 'admin/js/scanner.js' );
        [ $advice_body, $rest ] = $this->split_function( $src, 'drspeedAiasThrottleAdvice' );

        $this->assertSame( 1, preg_match( self::ADVICE, $advice_body ), 'the after-throttle advice is where this test expects it (non-vacuity: the exclusion is real)' );
        $this->assertStringNotContainsString( 'Temporarily raise or disable Wordfence', $rest, 'the after-throttle sentence exists only inside drspeedAiasThrottleAdvice()' );
        foreach ( self::REMOVED as $gone ) {
            $this->assertStringNotContainsString( $gone, $rest );
        }

        // The Step 1 panel is built by detectPlugins(); the credit badge used to reveal the bot notice.
        foreach ( [ 'detectPlugins', 'updateCreditBadge', 'renderReadinessSummary' ] as $fn ) {
            [ $body ] = $this->split_function( $src, $fn );
            $this->assertSame( 0, preg_match( self::ADVICE, $body ), "$fn() advises disabling protection" );
        }
    }
}
