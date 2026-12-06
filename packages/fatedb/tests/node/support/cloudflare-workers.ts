// What storage modules import from `cloudflare:workers`, for tests that run them in Node: there is
// no request context to extend, so work started in the background just runs.
export function waitUntil(_promise: Promise<unknown>): void {}
