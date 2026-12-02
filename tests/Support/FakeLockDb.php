<?php
namespace DrSpeedAIAS\Tests\Support;

/**
 * $wpdb stand-in for the one lock row. prepare() keeps each statement's arguments so query()
 * can act on them; $stale_read makes get_var() return an old value once (a contender that read
 * before another request's write — the r3 L1 race).
 */
class FakeLockDb {
    public string $options = 'wp_options';
    public ?string $row = null;
    public ?string $stale_read = null;
    public array $log = [];
    private array $args = [];

    public function esc_like( string $text ): string { return addcslashes( $text, '_%\\' ); }

    public function prepare( string $query, ...$args ): string {
        $sql = vsprintf( str_replace( '%s', "'%s'", $query ), $args );
        $this->args[ $sql ] = $args;
        return $sql;
    }

    public function get_var( string $sql ) {
        $this->log[] = $sql;
        if ( null !== $this->stale_read ) { $v = $this->stale_read; $this->stale_read = null; return $v; }
        return $this->row;
    }

    public function query( string $sql ) {
        $this->log[] = $sql;
        $a = $this->args[ $sql ] ?? [];
        if ( str_starts_with( $sql, 'INSERT IGNORE' ) ) {
            if ( null !== $this->row ) { return 0; }
            $this->row = $a[1];
            return 1;
        }
        if ( str_starts_with( $sql, 'DELETE' ) && str_contains( $sql, ' LIKE ' ) ) {
            $prefix = stripslashes( rtrim( $a[1], '%' ) );
            if ( null === $this->row || ! str_starts_with( $this->row, $prefix ) ) { return 0; }
            $this->row = null;
            return 1;
        }
        if ( str_starts_with( $sql, 'DELETE' ) ) {
            if ( $this->row !== $a[1] ) { return 0; }
            $this->row = null;
            return 1;
        }
        return false;
    }
}
