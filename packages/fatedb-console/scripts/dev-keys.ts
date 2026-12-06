// A stand-in for a Cloudflare Access team: a signing key, the certs it publishes, and the tokens it
// would sign. Tests and the console's local instance serve the certs to the instance in Miniflare,
// so the instance checks tokens exactly as it does behind Access.

export type AccessKeys = Readonly<{
  certs: Readonly<{ keys: readonly (JsonWebKey & { kid?: string })[] }>;
  sign(claims: Readonly<Record<string, unknown>>): Promise<string>;
}>;

const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url");

export async function accessKeys(kid = "local-key"): Promise<AccessKeys> {
  const generated = await crypto.subtle.generateKey(
    { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
    true,
    ["sign", "verify"],
  );
  if (!("publicKey" in generated) || !("privateKey" in generated)) {
    throw new Error("expected an RSA CryptoKeyPair");
  }
  const pair = generated;
  const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const key: JsonWebKey & { kid: string } = { ...jwk, kid, alg: "RS256", use: "sig" };
  return {
    certs: { keys: [key] },
    async sign(claims) {
      const head = encode({ alg: "RS256", kid, typ: "JWT" });
      const body = encode(claims);
      const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey, new TextEncoder().encode(`${head}.${body}`));
      return `${head}.${body}.${Buffer.from(signature).toString("base64url")}`;
    },
  };
}

/** The claims Access signs for a person who signed in, valid for `seconds`. */
export function personClaims(teamDomain: string, aud: string, email: string, seconds = 3600): Record<string, unknown> {
  const now = Math.floor(Date.now() / 1000);
  return { iss: `https://${teamDomain}`, aud: [aud], email, sub: "local-user", iat: now, nbf: now, exp: now + seconds, type: "app" };
}
