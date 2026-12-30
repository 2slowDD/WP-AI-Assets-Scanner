<?php
/** Stand-in for PHP's zip extension where a machine lacks it: keeps the entries, writes no file. */
if ( ! class_exists( 'ZipArchive', false ) ) {
    class ZipArchive {
        public const CREATE    = 1;
        public const OVERWRITE = 8;
        /** @var array<string,string> */
        public static array $entries = [];
        public function open( string $file, int $flags = 0 ): bool { return true; }
        public function addFromString( string $name, string $content ): bool { self::$entries[ $name ] = $content; return true; }
        public function getFromName( string $name ): string|false { return self::$entries[ $name ] ?? false; }
        public function close(): bool { return true; }
    }
}
