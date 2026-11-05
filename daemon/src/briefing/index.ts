/**
 * Morning briefing. The standing newspaper: when the owner first shows up in the morning, the robot reads
 * the night in one breath. What goes in is the owner's choice (settings.briefing): the coins to quote, the
 * topics and feeds to watch, the X accounts worth hearing, how many headlines, what time. The daemon only
 * gathers facts; the robot's chosen brain turns them into speech in its own voice, or reads them plainly
 * when no brain is set.
 *
 * The wallet section is the whole wallet: SOL and every token with a price, in dollars, against yesterday's
 * and last week's total (kept in DATA_DIR/briefing-history.json, one number a day). Prices for tokens come
 * from Jupiter, the market mood from CoinGecko and the fear-and-greed index, headlines from RSS, and the X
 * section from the X API when a bearer token is set.
 *
 * Nothing here touches a key. In offline mode no feed or price API is called: the brief is what the house
 * already knows (agent report, pending offline payments, alerts, inheritance timer, battery).
 */
import { Connection, PublicKey } from "@solana/web3.js";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RobotLink } from "../presence/client.js";
import type { Settings } from "../settings.js";
import { log } from "../config.js";

export interface BriefingSettings {
  enabled: boolean;
  /** Local time, "HH:MM". The brief is read at the first sighting of the owner at or after this time. */
  time: string;
  /** CoinGecko ids ("bitcoin", "ethereum", "solana", "jupiter-exchange-solana", …). */
  coins: string[];
  /** Keywords; a headline is kept when it mentions one (case-insensitive). Empty = keep all. */
  topics: string[];
  /** RSS/Atom feed URLs. */
  feeds: string[];
  maxHeadlines: number;
  /** Also quote the owner's wallet: every holding in dollars, against yesterday. */
  portfolio: boolean;
  /** Only read it out when the owner is verified in the room (otherwise it waits). */
  requirePresence: boolean;
  /** X accounts (without @) whose posts from the last day make the X section. Needs X_BEARER_TOKEN. */
  xAccounts: string[];
}

export const DEFAULT_FEEDS = [
  "https://www.coindesk.com/arc/outboundfeeds/rss/",
  "https://cointelegraph.com/rss",
  "https://www.theblock.co/rss.xml",
  "https://decrypt.co/feed",
];
export const DEFAULT_X_ACCOUNTS = ["solana", "aeyakovenko", "jup_ag", "pumpdotfun", "heliuslabs", "phantom", "RaydiumProtocol", "0xMert_", "lookonchain", "whale_alert"];

export interface Quote { id: string; symbol: string; usd: number; change24h: number | null }
export interface Headline { title: string; source: string; link: string; at: number }
export interface Holding { symbol: string; mint: string; amount: number; usd: number | null; change24h: number | null }
export interface Portfolio {
  /** SOL alone, kept for the plain line. */
  sol: number;
  usd: number | null;
  /** Everything with a price, in dollars. */
  totalUsd: number | null;
  holdings: Holding[];
  yesterdayUsd?: number;
  changeDayPct?: number;
  weekUsd?: number;
  changeWeekPct?: number;
}
export interface Market { capChange24h?: number; fearGreed?: { value: number; label: string; yesterday?: number } }
export interface Post { author: string; text: string; likes: number; at: number }
export interface Facts {
  date: string;
  quotes: Quote[];
  headlines: Headline[];
  portfolio?: Portfolio;
  market?: Market;
  social?: Post[];
  agent?: string[];
  offlinePending?: number;
  inheritance?: { armed: boolean; daysLeft?: number };
  battery?: { pct: number; charging: boolean };
  mode: "offline" | "online";
  /** Why some section is missing, for the brain to mention ("no network", "feed unreachable"). */
  notes: string[];
}

const SYMBOLS: Record<string, string> = { bitcoin: "BTC", ethereum: "ETH", solana: "SOL", "usd-coin": "USDC", tether: "USDT", "jupiter-exchange-solana": "JUP", binancecoin: "BNB", ripple: "XRP", dogecoin: "DOGE", cardano: "ADA", avalanche: "AVAX", chainlink: "LINK", polkadot: "DOT", "matic-network": "POL", "render-token": "RENDER", pyth: "PYTH", bonk: "BONK", dogwifcoin: "WIF", "pudgy-penguins": "PENGU", hyperliquid: "HYPE" };
export const SOL_MINT = "So11111111111111111111111111111111111111112";
/** Mints the brief can name without asking anyone. Unknown ones are looked up on Jupiter, the rest read as a short mint. */
const MINT_SYMBOLS: Record<string, string> = {
  [SOL_MINT]: "SOL",
  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: "USDC",
  Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCdbSbg9n6: "USDT",
  D4CzGsZgusVj2K8R1its5H8WWdo9mazbDwBc6qvsmfun: "LAMPORT",
  JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN: "JUP",
  DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263: "BONK",
  EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm: "WIF",
  HZ1JovNiVvGrGNiiYvEozEVjZ72atpbTNStHd1x5UoAz: "PYTH",
  "2zMMhcVQEXDtdE6vsFS7S7D5oUodfJHE8vd1gnBouauv": "PENGU",
  jtojtomepa8beP8AuQc6eXt5FriJwfFMwQx2v2f9mCL: "JTO",
  mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So: "mSOL",
  J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn: "JitoSOL",
};
const TOKEN_PROGRAM = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const TOKEN_2022_PROGRAM = new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");

export interface BriefingDeps {
  robot: RobotLink;
  settings: () => Settings;
  conn?: Connection;
  getOwner?: () => string;
  agentReport?: () => string[] | null;
  offlinePending?: () => number;
  inheritance?: () => Promise<{ armed: boolean; inactivity_days?: number; days_since_touch?: number } | null>;
  /** Where the daily wallet total is remembered; without it there is no "since yesterday". */
  dataDir?: string;
  /** X API v2 bearer; without it the X section is skipped. */
  xBearer?: string;
  fetchImpl?: typeof fetch;
  now?: () => Date;
}

export class Briefing {
  private deliveredDay: string | null = null;
  private timer: NodeJS.Timeout | null = null;
  private fetchImpl: typeof fetch;
  private now: () => Date;
  constructor(private d: BriefingDeps) { this.fetchImpl = d.fetchImpl ?? fetch; this.now = d.now ?? (() => new Date()); }

  private cfg(): BriefingSettings { return this.d.settings().briefing; }
  private dayKey(d: Date) { return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`; }
  private minutes(d: Date) { return d.getHours() * 60 + d.getMinutes(); }

  start(intervalMs = 60_000) { this.stop(); this.timer = setInterval(() => this.tick().catch((e) => log.warn("briefing tick failed", String(e))), intervalMs); }
  stop() { if (this.timer) clearInterval(this.timer); this.timer = null; }

  /** Once a day, at or after the set time, when the owner is in the room (if required). */
  async tick(now = this.now()): Promise<boolean> {
    const c = this.cfg();
    if (!c.enabled) return false;
    const key = this.dayKey(now);
    if (this.deliveredDay === key) return false;
    const [h, m] = c.time.split(":").map(Number);
    if (this.minutes(now) < (h || 0) * 60 + (m || 0)) return false;
    // not later than noon-ish: a brief read at 17:00 is not a morning brief; it waits for tomorrow
    if (this.minutes(now) >= (h || 0) * 60 + (m || 0) + 5 * 60) { this.deliveredDay = key; return false; }
    if (c.requirePresence && !this.d.robot.ownerPresent()) return false;
    await this.deliver();
    this.deliveredDay = key;
    return true;
  }

  /** Gather everything the brief may mention. Network sections are skipped in offline mode. */
  async collect(): Promise<Facts> {
    const c = this.cfg();
    const st = this.d.settings();
    const now = this.now();
    const facts: Facts = { date: now.toDateString(), quotes: [], headlines: [], mode: st.mode, notes: [] };
    if (st.mode === "online") {
      const [quotes, headlines, market, social] = await Promise.all([
        this.quotes(c.coins),
        this.headlines(c.feeds, c.topics, c.maxHeadlines),
        this.market(),
        this.social(c.xAccounts ?? [], 6),
      ]);
      facts.quotes = quotes.quotes; facts.headlines = headlines.headlines;
      if (market.market) facts.market = market.market;
      if (social.posts.length) facts.social = social.posts;
      facts.notes.push(...quotes.notes, ...headlines.notes, ...market.notes, ...social.notes);
    } else {
      facts.notes.push("offline mode: no prices or news were fetched");
    }
    if (c.portfolio && this.d.conn && this.d.getOwner) {
      try {
        facts.portfolio = await this.portfolio(this.d.getOwner(), facts.quotes, st.mode === "online");
      } catch (e) { facts.notes.push("balance unavailable"); log.warn("briefing: portfolio failed", String(e)); }
    }
    const agent = this.d.agentReport?.() ?? null;
    if (agent && agent.length) facts.agent = agent;
    const pend = this.d.offlinePending?.() ?? 0;
    if (pend > 0) facts.offlinePending = pend;
    const inh = await this.d.inheritance?.().catch(() => null);
    if (inh?.armed) facts.inheritance = { armed: true, daysLeft: inh.inactivity_days != null && inh.days_since_touch != null ? Math.max(0, Math.ceil(inh.inactivity_days - inh.days_since_touch)) : undefined };
    const b = this.d.robot.state().battery;
    if (b) facts.battery = { pct: b.pct, charging: b.charging };
    return facts;
  }

  async quotes(ids: string[]): Promise<{ quotes: Quote[]; notes: string[] }> {
    if (!ids.length) return { quotes: [], notes: [] };
    try {
      const r = await this.fetchImpl(`https://api.coingecko.com/api/v3/simple/price?ids=${encodeURIComponent(ids.join(","))}&vs_currencies=usd&include_24hr_change=true`, { signal: AbortSignal.timeout(8000) });
      if (!r.ok) return { quotes: [], notes: [`price service answered ${r.status}`] };
      const j = (await r.json()) as Record<string, { usd?: number; usd_24h_change?: number }>;
      const quotes: Quote[] = [];
      for (const id of ids) {
        const e = j[id]; if (!e || typeof e.usd !== "number") continue;
        quotes.push({ id, symbol: SYMBOLS[id] ?? id.toUpperCase(), usd: e.usd, change24h: typeof e.usd_24h_change === "number" ? e.usd_24h_change : null });
      }
      return { quotes, notes: quotes.length < ids.length ? ["some coins had no price"] : [] };
    } catch { return { quotes: [], notes: ["price service unreachable"] }; }
  }

  /** The market's mood: total cap over 24 h (CoinGecko) and the fear-and-greed index, today and yesterday. */
  async market(): Promise<{ market: Market | null; notes: string[] }> {
    const m: Market = {}; const notes: string[] = [];
    await Promise.all([
      (async () => {
        try {
          const r = await this.fetchImpl("https://api.coingecko.com/api/v3/global", { signal: AbortSignal.timeout(8000) });
          if (!r.ok) { notes.push(`market overview answered ${r.status}`); return; }
          const j = (await r.json()) as { data?: { market_cap_change_percentage_24h_usd?: number } };
          const v = j.data?.market_cap_change_percentage_24h_usd;
          if (typeof v === "number") m.capChange24h = v;
        } catch { notes.push("market overview unreachable"); }
      })(),
      (async () => {
        try {
          const r = await this.fetchImpl("https://api.alternative.me/fng/?limit=2", { signal: AbortSignal.timeout(8000) });
          if (!r.ok) return;
          const j = (await r.json()) as { data?: { value: string; value_classification: string }[] };
          const [t, y] = j.data ?? [];
          if (t) m.fearGreed = { value: Number(t.value), label: t.value_classification.toLowerCase(), yesterday: y ? Number(y.value) : undefined };
        } catch { /* the index is a garnish */ }
      })(),
    ]);
    return { market: Object.keys(m).length ? m : null, notes };
  }

  /**
   * Every holding in dollars. SOL from the RPC, tokens from both token programs, prices from Jupiter (with
   * their 24 h change), symbols from a short table or a Jupiter lookup. The total is written to the history
   * file so tomorrow can say "since yesterday".
   */
  async portfolio(owner: string, quotes: Quote[], online: boolean): Promise<Portfolio> {
    const conn = this.d.conn!;
    const pk = new PublicKey(owner);
    const lamports = await conn.getBalance(pk, "confirmed");
    const sol = lamports / 1e9;
    const solQuote = quotes.find((q) => q.id === "solana");
    const out: Portfolio = { sol, usd: solQuote ? sol * solQuote.usd : null, totalUsd: null, holdings: [] };
    if (!online) return out;
    const amounts = new Map<string, number>([[SOL_MINT, sol]]);
    for (const program of [TOKEN_PROGRAM, TOKEN_2022_PROGRAM]) {
      try {
        const r = await conn.getParsedTokenAccountsByOwner(pk, { programId: program }, "confirmed");
        for (const a of r.value) {
          const info = (a.account.data as any)?.parsed?.info;
          const amt = Number(info?.tokenAmount?.uiAmount ?? 0);
          if (info?.mint && amt > 0) amounts.set(info.mint, (amounts.get(info.mint) ?? 0) + amt);
        }
      } catch { /* a token program that answers nothing just contributes nothing */ }
    }
    const mints = Array.from(amounts.keys());
    const prices = await this.jupiterPrices(mints);
    const holdings: Holding[] = mints.map((mint) => {
      const p = prices.get(mint);
      return { symbol: MINT_SYMBOLS[mint] ?? mint.slice(0, 4) + "…" + mint.slice(-4), mint, amount: amounts.get(mint)!, usd: p ? amounts.get(mint)! * p.usd : null, change24h: p?.change24h ?? null };
    });
    // names for the unknown ones that matter (a few dollars and up), from Jupiter's token list
    for (const h of holdings.filter((h) => !MINT_SYMBOLS[h.mint] && (h.usd ?? 0) >= 1).slice(0, 6)) {
      const s = await this.jupiterSymbol(h.mint); if (s) h.symbol = s;
    }
    holdings.sort((a, b) => (b.usd ?? 0) - (a.usd ?? 0));
    const priced = holdings.filter((h) => h.usd != null);
    out.holdings = holdings.slice(0, 8);
    out.totalUsd = priced.length ? priced.reduce((s, h) => s + (h.usd ?? 0), 0) : null;
    if (out.totalUsd == null && out.usd != null) out.totalUsd = out.usd;
    if (out.totalUsd != null) Object.assign(out, this.remember(out.totalUsd));
    return out;
  }

  private async jupiterPrices(mints: string[]): Promise<Map<string, { usd: number; change24h: number | null }>> {
    const out = new Map<string, { usd: number; change24h: number | null }>();
    for (let i = 0; i < mints.length; i += 50) {
      const chunk = mints.slice(i, i + 50);
      try {
        const r = await this.fetchImpl(`https://lite-api.jup.ag/price/v3?ids=${chunk.join(",")}`, { signal: AbortSignal.timeout(8000) });
        if (!r.ok) continue;
        const j = (await r.json()) as Record<string, { usdPrice?: number; priceChange24h?: number }>;
        for (const [mint, v] of Object.entries(j)) if (typeof v?.usdPrice === "number" && v.usdPrice > 0) out.set(mint, { usd: v.usdPrice, change24h: typeof v.priceChange24h === "number" ? v.priceChange24h : null });
      } catch { /* unpriced holdings are listed without a dollar figure */ }
    }
    return out;
  }

  private async jupiterSymbol(mint: string): Promise<string | null> {
    try {
      const r = await this.fetchImpl(`https://lite-api.jup.ag/tokens/v2/search?query=${mint}`, { signal: AbortSignal.timeout(6000) });
      if (!r.ok) return null;
      const j = (await r.json()) as { id?: string; symbol?: string }[];
      const hit = j.find((t) => t.id === mint) ?? j[0];
      const s = hit?.symbol?.replace(/[^A-Za-z0-9$._-]/g, "").slice(0, 12);
      return s || null;
    } catch { return null; }
  }

  /** The history file: one total per day. Returns yesterday's and last week's totals and the changes. */
  remember(totalUsd: number): Pick<Portfolio, "yesterdayUsd" | "changeDayPct" | "weekUsd" | "changeWeekPct"> {
    if (!this.d.dataDir) return {};
    const file = join(this.d.dataDir, "briefing-history.json");
    let hist: Record<string, number> = {};
    try { if (existsSync(file)) hist = JSON.parse(readFileSync(file, "utf8")); } catch { hist = {}; }
    const now = this.now();
    const today = this.dayKey(now);
    const at = (daysAgo: number) => hist[this.dayKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo))];
    const out: Pick<Portfolio, "yesterdayUsd" | "changeDayPct" | "weekUsd" | "changeWeekPct"> = {};
    // "yesterday" is the most recent earlier day on record, up to a week back
    const change = (v: number) => Math.round((totalUsd / v - 1) * 10000) / 100;
    for (let d = 1; d <= 7; d++) { const v = at(d); if (typeof v === "number") { out.yesterdayUsd = v; if (v > 0) out.changeDayPct = change(v); break; } }
    for (const d of [7, 6, 8]) { const v = at(d); if (typeof v === "number") { out.weekUsd = v; if (v > 0) out.changeWeekPct = change(v); break; } }
    hist[today] = totalUsd;
    // keep a month
    const keep = Object.entries(hist).sort((a, b) => Date.parse(a[0].replace(/-(\d)-/, "-0$1-")) - Date.parse(b[0].replace(/-(\d)-/, "-0$1-"))).slice(-35);
    try { mkdirSync(this.d.dataDir, { recursive: true }); writeFileSync(file, JSON.stringify(Object.fromEntries(keep))); } catch (e) { log.warn("briefing: history not written", String(e)); }
    return out;
  }

  async headlines(feeds: string[], topics: string[], max: number): Promise<{ headlines: Headline[]; notes: string[] }> {
    const since = this.now().getTime() - 24 * 3600_000;
    const all: Headline[] = []; const notes: string[] = [];
    await Promise.all(feeds.map(async (url) => {
      try {
        const r = await this.fetchImpl(url, { signal: AbortSignal.timeout(8000), headers: { "user-agent": "Pincer1 briefing" } });
        if (!r.ok) { notes.push(`${hostOf(url)} answered ${r.status}`); return; }
        all.push(...parseFeed(await r.text(), hostOf(url)));
      } catch { notes.push(`${hostOf(url)} unreachable`); }
    }));
    const keys = topics.map((t) => t.toLowerCase()).filter(Boolean);
    const seen = new Set<string>();
    const picked = all
      .filter((h) => h.at === 0 || h.at >= since)
      .filter((h) => !keys.length || keys.some((k) => h.title.toLowerCase().includes(k)))
      .filter((h) => { const k = h.title.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim(); if (seen.has(k)) return false; seen.add(k); return true; })
      .sort((a, b) => b.at - a.at)
      .slice(0, max);
    return { headlines: picked, notes };
  }

  /** What the chosen X accounts said in the last day, most liked first. Nothing without a bearer token. */
  async social(accounts: string[], max: number): Promise<{ posts: Post[]; notes: string[] }> {
    if (!this.d.xBearer || !accounts.length) return { posts: [], notes: [] };
    const since = this.now().getTime() - 24 * 3600_000;
    try {
      const q = `(${accounts.slice(0, 20).map((a) => "from:" + a.replace(/^@/, "")).join(" OR ")}) -is:retweet -is:reply`;
      const url = `https://api.x.com/2/tweets/search/recent?query=${encodeURIComponent(q)}&max_results=50&tweet.fields=public_metrics,created_at,author_id&expansions=author_id&user.fields=username`;
      const r = await this.fetchImpl(url, { headers: { authorization: `Bearer ${this.d.xBearer}` }, signal: AbortSignal.timeout(10000) });
      if (!r.ok) {
        const body = await r.text().catch(() => "");
        return { posts: [], notes: [r.status === 402 || /credits/i.test(body) ? "X: no credits left" : `X answered ${r.status}`] };
      }
      const j = (await r.json()) as { data?: { id: string; text: string; author_id: string; created_at: string; public_metrics?: { like_count?: number } }[]; includes?: { users?: { id: string; username: string }[] } };
      const users = new Map((j.includes?.users ?? []).map((u) => [u.id, u.username]));
      const posts: Post[] = (j.data ?? [])
        .map((t) => ({ author: users.get(t.author_id) ?? "someone", text: t.text.replace(/https?:\/\/\S+/g, "").replace(/\s+/g, " ").trim().slice(0, 220), likes: t.public_metrics?.like_count ?? 0, at: Date.parse(t.created_at) || 0 }))
        .filter((p) => p.text && (p.at === 0 || p.at >= since))
        .sort((a, b) => b.likes - a.likes)
        .slice(0, max);
      return { posts, notes: [] };
    } catch { return { posts: [], notes: ["X unreachable"] }; }
  }

  /** Plain sentences, used when the robot has no brain and as the reference the brain must not contradict. */
  compose(f: Facts): string[] {
    const out: string[] = [];
    const hour = this.now().getHours();
    out.push(hour < 12 ? "Good morning." : "Here's your brief.");
    const p = f.portfolio;
    if (p) {
      if (p.totalUsd != null) {
        let s = `Your wallet is worth ${fmtUsd(p.totalUsd)}`;
        if (p.changeDayPct != null) s += `, ${pct(p.changeDayPct)} since yesterday`;
        if (p.changeWeekPct != null) s += `, ${pct(p.changeWeekPct)} on the week`;
        out.push(s + ".");
        const byValue = [...p.holdings].sort((a, b) => (b.usd ?? 0) - (a.usd ?? 0));
        const named = byValue.filter((h) => h.usd != null && h.usd >= 1).slice(0, 4);
        if (named.length) out.push("Holdings: " + named.map((h) => `${h.symbol} ${fmtUsd(h.usd!)}${h.change24h != null ? ` (${pct(h.change24h)})` : ""}`).join(", ") + ".");
        const movers = p.holdings.filter((h) => h.change24h != null && (h.usd ?? 0) >= 5);
        if (movers.length > 1) {
          const top = movers.reduce((a, b) => Math.abs(b.change24h!) > Math.abs(a.change24h!) ? b : a);
          if (Math.abs(top.change24h!) >= 3) out.push(`Biggest mover in your wallet: ${top.symbol}, ${pct(top.change24h!)}.`);
        }
      } else out.push(`You hold ${p.sol.toFixed(2)} SOL${p.usd != null ? `, about ${fmtUsd(p.usd)}` : ""}.`);
    }
    for (const q of f.quotes) {
      const ch = q.change24h == null ? "" : ` ${q.change24h >= 0 ? "up" : "down"} ${Math.abs(q.change24h).toFixed(1)} percent on the day`;
      out.push(`${q.symbol} is at ${fmtUsd(q.usd)}${ch}.`);
    }
    if (f.market) {
      if (f.market.capChange24h != null) out.push(`The whole market is ${pct(f.market.capChange24h)} over 24 hours.`);
      const fg = f.market.fearGreed;
      if (fg) out.push(`Fear and greed is at ${fg.value}, ${fg.label}${fg.yesterday != null && fg.yesterday !== fg.value ? `, ${fg.value > fg.yesterday ? "up" : "down"} from ${fg.yesterday} yesterday` : ""}.`);
    }
    if (f.headlines.length) {
      out.push(`${f.headlines.length} ${f.headlines.length === 1 ? "headline" : "headlines"}.`);
      for (const h of f.headlines) out.push(`${h.source}: ${h.title}.`);
    } else if (f.mode === "online") out.push("No headlines matched your topics overnight.");
    if (f.social?.length) {
      out.push("On X:");
      for (const s of f.social) out.push(`${s.author}: ${s.text}`);
    }
    if (f.agent?.length) { out.push("From the night agent:"); out.push(...f.agent); }
    if (f.offlinePending) out.push(`${f.offlinePending} signed ${f.offlinePending === 1 ? "payment is" : "payments are"} waiting to be sent.`);
    if (f.inheritance?.armed && f.inheritance.daysLeft != null && f.inheritance.daysLeft <= 14) out.push(`Inheritance timer: ${f.inheritance.daysLeft} days left. Touch me to reset it.`);
    if (f.battery && f.battery.pct < 25 && !f.battery.charging) out.push(`My battery is at ${f.battery.pct} percent.`);
    if (f.mode === "offline") out.push("I'm in offline mode, so no prices or news this morning.");
    return out;
  }

  /** Read it. The robot's brain phrases it when one is set; otherwise the plain sentences are read. */
  async deliver(): Promise<{ facts: Facts; lines: string[] }> {
    const facts = await this.collect();
    const lines = this.compose(facts);
    await this.d.robot.attention();
    await this.d.robot.brief(facts, lines);
    log.info("briefing delivered", { quotes: facts.quotes.length, headlines: facts.headlines.length, posts: facts.social?.length ?? 0, mode: facts.mode });
    return { facts, lines };
  }
}

const fmtUsd = (n: number) => n >= 1000 ? `$${Math.round(n).toLocaleString("en-US")}` : n >= 1 ? `$${n.toFixed(2)}` : `$${n.toPrecision(3)}`;
const pct = (v: number) => `${v >= 0 ? "up" : "down"} ${Math.abs(v).toFixed(1)} percent`;
const hostOf = (url: string) => { try { return new URL(url).hostname.replace(/^www\./, ""); } catch { return url; } };

/** Minimal RSS 2.0 / Atom reader: titles, links, dates. No external parser, no HTML kept. */
export function parseFeed(xml: string, source: string): Headline[] {
  const out: Headline[] = [];
  const items = xml.match(/<item\b[\s\S]*?<\/item>|<entry\b[\s\S]*?<\/entry>/gi) ?? [];
  for (const it of items) {
    const title = clean(tag(it, "title"));
    if (!title) continue;
    const link = tag(it, "link") || (it.match(/<link\b[^>]*href="([^"]+)"/i)?.[1] ?? "");
    const when = tag(it, "pubDate") || tag(it, "published") || tag(it, "updated") || tag(it, "dc:date");
    const at = when ? Date.parse(when.trim()) || 0 : 0;
    out.push({ title, source, link: clean(link), at });
  }
  return out;
}
function tag(s: string, name: string): string {
  const m = s.match(new RegExp(`<${name}\\b[^>]*>([\\s\\S]*?)<\\/${name}>`, "i"));
  return m ? m[1] : "";
}
function clean(s: string): string {
  return s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/<[^>]+>/g, "").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, "\"").replace(/&#39;|&apos;/g, "'").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
}
