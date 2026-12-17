/** Daily limits, as the owner writes them (SOL, ETH, BTC) and as the controller keeps them (lamports, wei, sats). */
import type { Limits, Policy, PolicyChain } from "./types.js";

export const LIMIT_UNITS = {
  sol: { chain: "solana", key: "lamports", decimals: 9 },
  eth: { chain: "evm", key: "wei", decimals: 18 },
  btc: { chain: "bitcoin", key: "sats", decimals: 8 },
} as const satisfies Record<string, { chain: PolicyChain; key: keyof Limits; decimals: number }>;
export type LimitUnit = keyof typeof LIMIT_UNITS;
const UNITS = Object.keys(LIMIT_UNITS) as LimitUnit[];

/** "1.5" → base units, exactly; null when it is not a plain decimal or has more places than the coin. */
export function toBase(v: unknown, decimals: number): bigint | null {
  const s = typeof v === "number" ? (Number.isFinite(v) ? v.toLocaleString("en-US", { useGrouping: false, maximumFractionDigits: 18 }) : "") : typeof v === "string" ? v.trim() : "";
  const m = /^(\d{1,12})(?:\.(\d+))?$/.exec(s);
  if (!m || (m[2] ?? "").length > decimals) return null;
  return BigInt(m[1] + (m[2] ?? "").padEnd(decimals, "0"));
}
export function fromBase(n: bigint, decimals: number): string {
  const s = n.toString().padStart(decimals + 1, "0");
  const frac = s.slice(-decimals).replace(/0+$/, "");
  return s.slice(0, -decimals) + (frac ? "." + frac : "");
}

export function parseLimits(b: Record<string, unknown>): { ok: true; limits: Limits } | { ok: false; detail: string } {
  const limits: Limits = {};
  for (const k of Object.keys(b)) if (!(k in LIMIT_UNITS)) return { ok: false, detail: `unknown field ${k}; use sol, eth, btc` };
  for (const u of UNITS) {
    if (b[u] === undefined) continue;
    const n = toBase(b[u], LIMIT_UNITS[u].decimals);
    if (n === null) return { ok: false, detail: `${u} must be a plain decimal amount, like "1.5"` };
    limits[LIMIT_UNITS[u].key] = n;
  }
  return Object.keys(limits).length ? { ok: true, limits } : { ok: false, detail: "name at least one of sol, eth, btc" };
}

/** What the controller reports for a chain; null when its firmware predates that chain's limit. */
export function limitOf(p: Policy, chain: PolicyChain): { limit: bigint; spent: bigint } | null {
  const [l, s] = chain === "solana" ? [p.daily_limit_lamports, p.spent_today_lamports] : chain === "evm" ? [p.daily_limit_wei, p.spent_today_wei] : [p.daily_limit_sats, p.spent_today_sats];
  return l == null ? null : { limit: BigInt(l), spent: BigInt(s ?? "0") };
}

export function describeLimits(p: Policy): Record<string, { limit: string; spent_today: string }> {
  const out: Record<string, { limit: string; spent_today: string }> = {};
  for (const u of UNITS) {
    const l = limitOf(p, LIMIT_UNITS[u].chain);
    if (l) out[u] = { limit: fromBase(l.limit, LIMIT_UNITS[u].decimals), spent_today: fromBase(l.spent, LIMIT_UNITS[u].decimals) };
  }
  return out;
}

/** The limits a fresh controller still has at zero, taken from `want`; empty when there is nothing to set up. */
export function missingLimits(p: Policy, want: Required<Limits>): Limits {
  const out: Limits = {};
  for (const u of UNITS) {
    const { chain, key } = LIMIT_UNITS[u];
    const cur = limitOf(p, chain);
    if (cur && cur.limit === 0n && want[key] > 0n) out[key] = want[key];
  }
  return out;
}

/** The PIN screen of firmware up to 0.5.0 has room for two limits, so one request never carries three. */
export function limitRequests(l: Limits): Limits[] {
  if (l.lamports === undefined || l.wei === undefined || l.sats === undefined) return [l];
  return [{ lamports: l.lamports, sats: l.sats }, { wei: l.wei }];
}
