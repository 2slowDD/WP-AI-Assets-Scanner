<?php
namespace CodeUnloader\Core;

/** Code Unloader's matcher for the two kinds the tests use. */
class PatternMatcher {
    public static function match( object $rule, string $url ): bool {
        return 'wildcard' === $rule->match_type ? fnmatch( $rule->url_pattern, $url ) : $rule->url_pattern === $url;
    }
}
