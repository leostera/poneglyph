// JSON between a test and its driver Worker, with the JavaScript values JSON cannot hold tagged by
// their type, so a test can send them and see which type came back: {bigint}, {date}, {bytes}.

export function stringify(value: unknown): string {
  return JSON.stringify(value, function (this: Record<string, unknown>, key: string, item: unknown) {
    const raw = this[key];
    if (raw instanceof Date) return { date: raw.toISOString() };
    if (typeof item === "bigint") return { bigint: item.toString() };
    if (item instanceof Uint8Array) return { bytes: [...item] };
    return item;
  });
}

export function parse<T = unknown>(text: string): T {
  return JSON.parse(text, (_key, item: unknown) => {
    if (typeof item !== "object" || item === null || Array.isArray(item)) return item;
    const keys = Object.keys(item);
    if (keys.length !== 1) return item;
    if ("bigint" in item && typeof item.bigint === "string") return BigInt(item.bigint);
    if ("date" in item && typeof item.date === "string") return new Date(item.date);
    if ("bytes" in item && Array.isArray(item.bytes) && item.bytes.every((n): n is number => typeof n === "number")) return new Uint8Array(item.bytes);
    return item;
  });
}

export const json = (body: unknown, init?: ResponseInit): Response =>
  new Response(stringify(body), { ...init, headers: { "content-type": "application/json" } });
