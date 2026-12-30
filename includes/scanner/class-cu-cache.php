<?php
namespace DrSpeedAIAS\Scanner;

defined( 'ABSPATH' ) || exit;

/**
 * Removes Code Unloader's stored copies where it does not do so itself (spec 2026-12-29 Rev 5.1 §5).
 *
 * RuleRepository::create_rule() leaves its stored rule list in place, and nothing ever clears the
 * copy of a single rule. On a site with a persistent object cache (Redis, Memcached) a new rule then
 * has no effect until something else clears the list, and a deleted rule still seems to be there.
 * Only copies go here, never data; it does no harm once Code Unloader clears them itself.
 */
final class CuCache {
    /** The rule list pages are served from, and the two copies that feed Code Unloader's own screen. */
    private const LISTS = [ 'cdunloader_all_rules', 'cdunloader_rules_count', 'cdunloader_distinct_url_patterns' ];

    public static function forget_lists(): void {
        foreach ( self::LISTS as $key ) {
            wp_cache_delete( $key );
        }
    }

    public static function forget_rule( int $rule_id ): void {
        wp_cache_delete( 'cdunloader_rule_' . $rule_id );
    }

    public static function forget_group( int $group_id ): void {
        wp_cache_delete( 'cdunloader_group_' . $group_id );
    }
}
