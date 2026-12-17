/** Daily limits: a new controller starts at zero, the owner sets them with the PIN, and one request can be let through by hand. */
import { describe, it, expect, afterAll, beforeAll } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Connection } from "@solana/web3.js";
import { ApiServer } from "../src/api/server.js";
import { describeLimits, fromBase, limitRequests, missingLimits, parseLimits, toBase } from "../src/controller/limits.js";
import { SimController } from "../src/controller/sim.js";
import { MockRobot } from "../src/presence/client.js";
import { Signer } from "../src/sign.js";
import { Intel } from "../src/risk/intel.js";
import type { Config } from "../src/config.js";
import * as F from "./fixtures.js";

const seed = new Uint8Array(32).fill(7);
const want = { lamports: 2_000_000_000n, wei: 10n ** 18n, sats: 5_000_000n };
const cfg = { PINCER_MODE: "dev", addressBook: {}, originAllowlist: [], dailyLimitLamports: 2_000_000_000n } as unknown as Config;

async function fresh(o: { autoTouch?: boolean } = {}) {
  const sim = new SimController({ seed, autoTouch: true, initialized: false });
  await sim.init();
  await sim.setPin();
  (sim.opts as any).autoTouch = o.autoTouch ?? true;
  const robot = new MockRobot();
  const conn = new Connection("http://127.0.0.1:1");
  const intel = new Intel(conn, 50);
  intel.seed([{ address: F.stranger.toBase58(), ageDays: 300, txCount: 200 }]);
  return { sim, robot, conn, signer: new Signer(cfg, sim, robot, conn, () => sim.publicKey, intel) };
}

describe("amounts", () => {
  it("converts exactly and refuses what is not a plain amount", () => {
    expect(toBase("0.05", 8)).toBe(5_000_000n);
    expect(toBase(2, 9)).toBe(2_000_000_000n);
    expect(toBase("1.000000000000000001", 18)).toBe(10n ** 18n + 1n);
    for (const bad of ["-1", "1e9", "", "1,5", "0.123456789", null, NaN, {}]) expect(toBase(bad, 8)).toBeNull();
    expect(fromBase(5_000_000n, 8)).toBe("0.05");
    expect(fromBase(2_000_000_000n, 9)).toBe("2");
    expect(parseLimits({ sol: "1.5", btc: 0 })).toEqual({ ok: true, limits: { lamports: 1_500_000_000n, sats: 0n } });
    expect(parseLimits({})).toMatchObject({ ok: false });
    expect(parseLimits({ usd: 5 })).toMatchObject({ ok: false });
  });
  it("never puts three limits on one screen", () => {
    expect(limitRequests(want)).toEqual([{ lamports: want.lamports, sats: want.sats }, { wei: want.wei }]);
    expect(limitRequests({ wei: 1n })).toEqual([{ wei: 1n }]);
  });
});

describe("a new controller", () => {
  it("has no limits, gets them once, and is left alone after that", async () => {
    const { sim } = await fresh();
    const before = (await sim.hello()).policy;
    expect(missingLimits(before, want)).toEqual(want);
    expect(await sim.setLimits(missingLimits(before, want))).toEqual({ ok: true });
    const after = (await sim.hello()).policy;
    expect(describeLimits(after)).toMatchObject({ sol: { limit: "2", spent_today: "0" }, eth: { limit: "1" }, btc: { limit: "0.05" } });
    expect(missingLimits(after, want)).toEqual({});
    // a limit the owner chose to leave at zero in the config is not asked for
    expect(missingLimits(before, { ...want, wei: 0n })).toEqual({ lamports: want.lamports, sats: want.sats });
  });

  it("without a limit, offers to let one transfer through: long touch, then touch", async () => {
    const { robot, signer, sim } = await fresh();
    const r = await signer.sign({ txBytes: F.legacy([F.transfer(F.stranger, 0.01)]), source: "api" });
    expect(r.ok).toBe(true);
    expect(robot.spoken.some((s) => /haven't set a daily limit for Solana yet\. Hold your hand/.test(s))).toBe(true);
    expect((await sim.hello()).policy.daily_limit_lamports).toBe("0"); // the limit itself did not move
    expect((await sim.hello()).policy.spent_today_lamports).toBe("10000000");
  });

  it("without the long touch nothing is signed", async () => {
    const { robot, signer, sim } = await fresh({ autoTouch: false });
    sim.elevate = async () => false;
    const r = await signer.sign({ txBytes: F.legacy([F.transfer(F.stranger, 0.01)]), source: "api" });
    expect(r).toMatchObject({ ok: false, reason: "over_daily_limit" });
    expect(robot.spoken.at(-1)).toBe("That's over your daily limit. Not signed.");
  });

  it("the overnight agent is never offered a way around the limit", async () => {
    const { signer, sim } = await fresh();
    let asked = false;
    sim.elevate = async () => { asked = true; return true; };
    const r = await signer.sign({ txBytes: F.legacy([F.transfer(F.stranger, 0.01)]), source: "agent" });
    expect(r).toMatchObject({ ok: false, reason: "over_daily_limit" });
    expect(asked).toBe(false);
  });
});

describe("http", () => {
  let api: ApiServer; let base: string; let sim: SimController;
  beforeAll(async () => {
    const f = await fresh(); sim = f.sim;
    api = new ApiServer({ signer: f.signer, controller: f.sim, robot: f.robot, agent: null, getOwner: () => f.sim.publicKey, dataDir: mkdtempSync(join(tmpdir(), "pincer-")), bind: "127.0.0.1", port: 0 });
    await api.listen();
    base = `http://127.0.0.1:${(api.address as any).port}`;
  });
  afterAll(() => api.close());
  const post = (path: string, b: unknown) => fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) });

  it("reads and sets limits; bad amounts never reach the controller", async () => {
    expect(await (await fetch(base + "/limits")).json()).toMatchObject({ sol: { limit: "0" } });
    expect((await post("/limits", { sol: "lots" })).status).toBe(400);
    const r = await post("/limits", { sol: "1.5" });
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ ok: true, limits: { sol: { limit: "1.5" }, eth: { limit: "0" } } });
  });
  it("adds a router on the controller", async () => {
    const address = "0x" + "ab".repeat(20);
    expect((await post("/routers", { op: "add", chain: "evm", address: "0x1" })).status).toBe(400);
    expect((await post("/routers", { op: "add", chain: "evm", address })).status).toBe(200);
    expect(sim.routers.has(address)).toBe(true);
  });
});
