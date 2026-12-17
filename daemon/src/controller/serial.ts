/**
 * Serial (USB CDC) client for the real consent controller. Newline-delimited JSON, request ids,
 * unsolicited events. See docs/PROTOCOL.md §1.
 */
import { SerialPort } from "serialport";
import type { Addresses, Allowance, AnyClaims, Claims, ControllerClient, ControllerEvent, DenyReason, Hello, IdentityConfig, IdentityStatus, InheritanceStatus, Limits, PolicyChain, PolicyResult, SignKind, PendingHook, UpdateBegin, UpdateReason, UpdateResult } from "./types.js";
import { limitRequests } from "./limits.js";

type Waiter = { resolve: (m: any) => void; reject: (e: Error) => void; onPending?: PendingHook };

export class SerialController implements ControllerClient {
  private port: SerialPort;
  private buf = "";
  private waiters = new Map<string, Waiter>();
  private inflight = new Map<string, Promise<unknown>>();
  private listeners: ((e: ControllerEvent) => void)[] = [];
  private seq = 0;
  private pend: { id: string; need: "touch" | "long_touch" | "pin" } | null = null;
  private lastHello: Hello | null = null;

  constructor(path: string, baud = 115200) {
    this.port = new SerialPort({ path, baudRate: baud, autoOpen: false });
    this.port.on("data", (d: Buffer) => this.onData(d));
    this.port.on("error", (e) => { for (const w of this.waiters.values()) w.reject(e); this.waiters.clear(); });
  }

  async open() {
    await new Promise<void>((res, rej) => this.port.open((e) => (e ? rej(e) : res())));
    await this.time(Math.floor(Date.now() / 1000));
  }

  private onData(d: Buffer) {
    this.buf += d.toString("utf8");
    let i;
    while ((i = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, i).trim();
      this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      let m: any;
      try { m = JSON.parse(line); } catch { continue; }
      if (m.t === "event") { for (const l of this.listeners) l(m); continue; }
      if (m.t === "pending" && m.id) { this.pend = { id: m.id, need: m.need }; this.waiters.get(m.id)?.onPending?.({ need: m.need, parsed: m.parsed }); continue; }
      if (m.id && this.waiters.has(m.id)) {
        if (this.pend?.id === m.id) this.pend = null;
        const w = this.waiters.get(m.id)!; this.waiters.delete(m.id); w.resolve(m);
      } else if (m.t === "hello") {
        this.waiters.get("hello")?.resolve(m); this.waiters.delete("hello");
      } else if (m.t === "locked") {
        this.waiters.get("lock")?.resolve(m); this.waiters.delete("lock");
      } else if (m.t === "inheritance_status") {
        this.waiters.get("inheritance_status")?.resolve(m); this.waiters.delete("inheritance_status");
      }
    }
  }

  private send(obj: Record<string, unknown>) {
    return new Promise<void>((res, rej) => this.port.write(JSON.stringify(obj) + "\n", (e) => (e ? rej(e) : res())));
  }

  private request<T = any>(obj: Record<string, unknown>, key?: string, timeoutMs = 90_000, onPending?: Waiter["onPending"]): Promise<T> {
    // a keyed request (hello, lock, inheritance_status) is answered without an id: a second caller while one is in
    // flight shares that answer, rather than replacing the first caller's waiter and leaving it to time out
    const shared = key ? this.inflight.get(key) : undefined;
    if (shared) return shared as Promise<T>;
    const id = key ?? `r${++this.seq}`;
    const msg = key ? obj : { ...obj, id };
    const p = new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => { this.waiters.delete(id); reject(new Error("controller timeout")); }, timeoutMs);
      this.waiters.set(id, { resolve: (m) => { clearTimeout(timer); resolve(m); }, reject: (e) => { clearTimeout(timer); reject(e); }, onPending });
      this.send(msg).catch((e) => { clearTimeout(timer); this.waiters.delete(id); reject(e); });
    });
    if (key) {
      this.inflight.set(key, p);
      const done = () => { if (this.inflight.get(key) === p) this.inflight.delete(key); };
      p.then(done, done);
    }
    return p;
  }

  onEvent(cb: (e: ControllerEvent) => void) { this.listeners.push(cb); }
  pending() { return this.pend; }

  async time(unix: number) { await this.send({ t: "time", unix }); }

  async hello(): Promise<Hello> {
    const h = await this.request<Hello>({ t: "hello" }, "hello", 5000);
    // firmware without the multi-chain extension: expose Solana only
    if (!h.addresses && h.pubkey) h.addresses = { solana: h.pubkey };
    this.lastHello = h;
    return h;
  }

  async init() {
    // The words are shown on the controller's own display and never cross this link.
    const m = await this.request<{ pubkey: string; addresses?: Addresses; decoy_addresses?: Addresses; t: string }>({ t: "init" }, undefined, 15 * 60_000);
    if (m.t !== "init") throw new Error("init failed: " + JSON.stringify(m));
    return { pubkey: m.pubkey, addresses: m.addresses, decoy_addresses: m.decoy_addresses };
  }

  async setPin() { const m = await this.request<any>({ t: "set_pin" }, undefined, 180_000); return !!m.ok || m.t === "pin_set"; }

  /** For `btc_psbt` the controller answers with `psbt` (the PSBT carrying its partial signatures); it is returned in `sig`. */
  async sign(kind: SignKind, bytes: Uint8Array, claims: AnyClaims, ttlMs = 60_000, onPending?: Waiter["onPending"]) {
    const m = await this.request<any>({ t: "sign", kind, bytes: Buffer.from(bytes).toString("base64"), claims, ttl_ms: ttlMs }, undefined, ttlMs + 10_000, onPending);
    if (m.t === "signed" && (m.sig || m.psbt)) return { ok: true as const, sig: new Uint8Array(Buffer.from(m.sig ?? m.psbt, "base64")) };
    return { ok: false as const, reason: (m.reason ?? "policy") as DenyReason };
  }

  async inheritanceSet(bytes: Uint8Array, claims: Claims, cfg: { inactivityDays: number; warnDays: number[]; heir: string }) {
    const m = await this.request<any>({ t: "inheritance_set", bytes: Buffer.from(bytes).toString("base64"), claims, inactivity_days: cfg.inactivityDays, warn_days: cfg.warnDays, heir: cfg.heir }, undefined, 120_000);
    if (m.ok && m.sig) return { ok: true as const, sig: new Uint8Array(Buffer.from(m.sig, "base64")) };
    return { ok: false as const, reason: (m.reason ?? "policy") as DenyReason };
  }
  async inheritanceStatus(): Promise<InheritanceStatus> {
    const m = await this.request<any>({ t: "inheritance_status" }, "inheritance_status", 5000);
    return { armed: !!m.armed, inactivity_days: m.inactivity_days ?? 0, days_since_touch: m.days_since_touch ?? 0, powered_days: m.powered_days, heir: m.heir ?? null, warned: m.warned ?? [] };
  }
  async inheritanceRelease() {
    const m = await this.request<any>({ t: "inheritance_release" });
    if (m.tx) return { ok: true as const, tx: new Uint8Array(Buffer.from(m.tx, "base64")) };
    return { ok: false as const, reason: (m.reason === "not_armed" ? "not_armed" : "not_expired") as "not_expired" | "not_armed" };
  }
  async inheritanceClear() { const m = await this.request<any>({ t: "inheritance_clear" }, undefined, 120_000); return !!m.ok; }

  async elevate(limit: bigint, chain: PolicyChain = "solana") {
    const field = chain === "solana" ? "limit_lamports" : chain === "evm" ? "limit_wei" : "limit_sats";
    const m = await this.request<any>({ t: "elevate", [field]: limit.toString() });
    return m.t === "elevated";
  }
  async allowance(a: Omit<Allowance, "spent"> | { revoke: true }) {
    const m = await this.request<any>("revoke" in a ? { t: "allowance", revoke: true } : { t: "allowance", ...a });
    return !!m.ok;
  }
  async lock() { await this.request({ t: "lock" }, "lock", 5000); }
  async unlock() { const m = await this.request<any>({ t: "unlock" }); return m.t === "unlocked"; }
  async duress() { await this.request({ t: "duress" }); }
  async setDuressPin() { const m = await this.request<any>({ t: "set_duress_pin" }, undefined, 180_000); return m.ok ? { ok: true as const } : { ok: false as const, reason: (m.reason ?? "policy") as DenyReason }; }
  async decoyAddresses() { const m = await this.request<any>({ t: "decoy_addresses" }, undefined, 120_000); return m.t === "decoy_addresses" && m.addresses ? { ok: true as const, addresses: m.addresses as Addresses } : { ok: false as const, reason: (m.reason ?? "policy") as DenyReason }; }
  private async policy(fields: Record<string, unknown>): Promise<PolicyResult> {
    const m = await this.request<any>({ t: "policy", ...fields });
    return m.ok ? { ok: true } : { ok: false, reason: (m.reason ?? "policy") as DenyReason };
  }
  async setLimits(l: Limits): Promise<PolicyResult> {
    for (const part of limitRequests(l)) {
      const r = await this.policy({
        ...(part.lamports !== undefined && { daily_limit_lamports: part.lamports.toString() }),
        ...(part.wei !== undefined && { daily_limit_wei: part.wei.toString() }),
        ...(part.sats !== undefined && { daily_limit_sats: part.sats.toString() }),
      });
      if (!r.ok) return r;
    }
    return { ok: true };
  }
  async setRouter(op: "add" | "remove", chain: "solana" | "evm", address: string) { return this.policy({ [`${op}_router`]: { chain, address } }); }
  // ── firmware update (PROTOCOL §1 "update") ──
  private static upd(m: any): UpdateResult { return m.ok ? { ok: true } : { ok: false, reason: (m.reason ?? "state") as UpdateReason }; }
  async updateBegin(size: number, sha256Hex: string, version: string): Promise<UpdateBegin> {
    const m = await this.request<any>({ t: "update_begin", size, sha256: sha256Hex, version }, undefined, 30_000); // erases the partition first
    return m.ok ? { ok: true, chunk: Number(m.chunk), partition_size: Number(m.partition_size) } : { ok: false, reason: (m.reason ?? "state") as UpdateReason };
  }
  async updateChunk(off: number, data: Uint8Array) { return SerialController.upd(await this.request<any>({ t: "update_chunk", off, data: Buffer.from(data).toString("base64") }, undefined, 10_000)); }
  async updateEnd() { return SerialController.upd(await this.request<any>({ t: "update_end" }, undefined, 10_000)); }
  async updateApply(onPending?: PendingHook, ttlMs = 120_000) { return SerialController.upd(await this.request<any>({ t: "update_apply", ttl_ms: ttlMs }, undefined, ttlMs + 10_000, onPending)); }
  async updateCommit() {
    const m = await this.request<any>({ t: "update_commit" }, undefined, 10_000);
    return m.ok ? { ok: true as const, was_trial: !!m.was_trial, bought: !!m.bought } : { ok: false as const, reason: (m.reason ?? "state") as UpdateReason };
  }
  async updateAbort() { await this.request({ t: "update_abort" }, undefined, 10_000); }
  // ── machine identity (PROTOCOL §1 "identity") ──
  async identityEnable(cfg: IdentityConfig, onPending?: PendingHook, ttlMs = 120_000) {
    const m = await this.request<any>({ t: "identity_enable", chain_id: cfg.chain_id, allow: cfg.allow, ttl_ms: ttlMs }, undefined, ttlMs + 10_000, onPending);
    if (m.t === "identity" && m.identity) return { ok: true as const, identity: m.identity as IdentityStatus };
    return { ok: false as const, reason: (m.t === "error" ? "not_supported" : m.reason ?? "policy") as DenyReason | "not_supported" };
  }
  async identityDisable(onPending?: PendingHook, ttlMs = 120_000) { const m = await this.request<any>({ t: "identity_disable", ttl_ms: ttlMs }, undefined, ttlMs + 10_000, onPending); return !!m.ok; }

  async close() { await new Promise<void>((r) => this.port.close(() => r())); }
  get info() { return this.lastHello; }
}
