// The console's built files, by path. This module is a stand-in: the package's build writes the
// real one to dist/server/console-assets.js from packages/poneglyph-console (scripts/console-assets.ts),
// so the repository carries no build output and the tests run without building the console.

export type ConsoleAsset = Readonly<{ type: string; body: string; base64: boolean }>;

export const CONSOLE_ASSETS: Readonly<Record<string, ConsoleAsset>> = {};
