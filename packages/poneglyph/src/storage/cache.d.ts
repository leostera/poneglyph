export {};

declare global {
  interface CacheStorage {
    /** The Workers runtime's cache in the colo serving the request (https://developers.cloudflare.com/workers/runtime-apis/cache/). */
    readonly default: Cache;
  }
}
