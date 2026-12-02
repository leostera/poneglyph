// The release, and the Workers compatibility date it is tested with. Shared by the config helper,
// which runs in Node, and the instance, which runs in Workers.

/** This package's version; tests/node/cloudflare.test.ts checks it against package.json. */
export const VERSION = "0.6.0";
/** The compatibility date this version of Poneglyph is tested with. */
export const COMPATIBILITY_DATE = "2026-10-13";
