// Proof of Mind checks in the browser (same rules as backend/src/proof/canonical.ts and verify-mind.ts):
// sha256 via WebCrypto, canonical JSON, Merkle path, hash chain replay, agent account read straight from Solana.
export const ZERO32 = "0".repeat(64);

export function canonical(v: unknown): string {
  if (v === null || v === undefined) return "null";
  if (typeof v === "number") return Number.isFinite(v) ? JSON.stringify(v) : "null";
  if (typeof v === "string" || typeof v === "boolean") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map((x) => (x === undefined ? "null" : canonical(x))).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(",")}}`;
}

const toHex = (b: ArrayBuffer) => Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, "0")).join("");
const fromHex = (h: string) => Uint8Array.from(h.match(/../g) ?? [], (x) => parseInt(x, 16));
async function shaBytes(...parts: Uint8Array[]): Promise<string> {
  const n = parts.reduce((s, p) => s + p.length, 0);
  const all = new Uint8Array(n);
  let o = 0;
  for (const p of parts) { all.set(p, o); o += p.length; }
  return toHex(await crypto.subtle.digest("SHA-256", all));
}
export const sha256Text = (s: string) => shaBytes(new TextEncoder().encode(s));

export async function rootFromPath(leaf: string, path: { side: "left" | "right"; hash: string }[]) {
  let h = leaf;
  const one = new Uint8Array([1]);
  for (const s of path) h = s.side === "right" ? await shaBytes(one, fromHex(h), fromHex(s.hash)) : await shaBytes(one, fromHex(s.hash), fromHex(h));
  return h;
}
export async function chainReplay(entries: { entry: string; count: number }[]) {
  let h = ZERO32, n = 0;
  for (const e of entries) { h = await shaBytes(fromHex(h), fromHex(e.entry)); n += e.count; }
  return { logHash: h, logCount: n };
}

// public RPCs that answer browser requests (api.mainnet-beta.solana.com answers 403 to browser origins)
const RPC: Record<string, string[]> = {
  "mainnet-beta": ["https://solana-rpc.publicnode.com", "https://api.mainnet-beta.solana.com"],
  devnet: ["https://api.devnet.solana.com", "https://solana-devnet-rpc.publicnode.com"],
};
/** Reads log_count (u64 @256) and log_hash (@264) of the agent account directly from a public Solana RPC. */
export async function readAgentAccount(cluster: string, account: string) {
  let last: unknown = null;
  for (const url of RPC[cluster] ?? RPC["mainnet-beta"]) {
    try {
      const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getAccountInfo", params: [account, { encoding: "base64", commitment: "confirmed" }] }) });
      const j = await r.json();
      if (!j.result?.value) throw new Error(j.error?.message ?? "agent account not found");
      const d = Uint8Array.from(atob(j.result.value.data[0]), (c) => c.charCodeAt(0));
      const dv = new DataView(d.buffer);
      return { owner: j.result.value.owner as string, logCount: Number(dv.getBigUint64(256, true)), logHash: toHex(d.slice(264, 296).buffer), rpc: url };
    } catch (e) { last = e; }
  }
  throw last ?? new Error("no RPC answered");
}
