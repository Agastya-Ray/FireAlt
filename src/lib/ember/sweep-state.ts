/**
 * Shared sweep state for Claude's sweeps and ChatGPT's one-link sweeps (Supabase project "ember-sweep").
 *
 * One store, so neither side repeats the other:
 * - seen:    every job either side has looked at (keys: url / company+title / slug), with who saw it and its status.
 * - claims:  sources (a slice "slice:<id>" or a search "q:<text>") a run is working on or finished recently.
 *            A run claims before it searches; a claim held by someone else means skip that source.
 * - runs:    the numbered candidates handed to ChatGPT, so it can report a keeper by number.
 * - keepers: ChatGPT's keepers, waiting for Claude's review (Claude's sweeps read them automatically).
 * - log:     who did what, for the status page.
 *
 * All access goes through secret-gated SECURITY DEFINER functions; tables are closed to the public key.
 * Env: SWEEP_DB_URL, SWEEP_DB_ANON (publishable key), SWEEP_DB_SECRET.
 */
import { dedupKey } from "./sweep.ts";

const TIMEOUT_MS = 10_000;

export function sweepDbReady(env: Record<string, string | undefined> = process.env): boolean {
  return Boolean(env.SWEEP_DB_URL && env.SWEEP_DB_ANON && env.SWEEP_DB_SECRET);
}

export function urlKey(u: string | undefined | null): string {
  const s = String(u ?? "").trim();
  if (!/^https?:\/\//i.test(s)) return "";
  return s
    .replace(/^https?:\/\/(www\.)?/i, "")
    .replace(/[?#].*$/, "")
    .replace(/\/+$/, "")
    .toLowerCase();
}

export function slugId(company: string, role: string): string {
  return `${company}-${role}`
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
}

/** Every key a job is known by. Any one match = same job. */
export function jobKeys(company: string, role: string, url: string): string[] {
  const out: string[] = [];
  const u = urlKey(url);
  if (u) out.push(`u:${u}`);
  const c = String(company ?? "").trim();
  const r = String(role ?? "").trim();
  if (c && r) {
    out.push(`d:${dedupKey(c, r)}`);
    out.push(`s:${slugId(c, r)}`);
  }
  return out;
}

/** Normalised source id for a free-text web search, so the same search by either side is one claim. */
export function queryKey(q: string): string {
  return `q:${String(q).toLowerCase().replace(/[^a-z0-9:./" -]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 200)}`;
}

export class SweepDbError extends Error {}

export async function rpc<T>(fn: string, args: Record<string, unknown>, fetchImpl: typeof fetch = fetch): Promise<T> {
  if (!sweepDbReady()) throw new SweepDbError("sweep store not configured");
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), TIMEOUT_MS);
  try {
    const r = await fetchImpl(`${process.env.SWEEP_DB_URL}/rest/v1/rpc/${fn}`, {
      method: "POST",
      headers: {
        apikey: process.env.SWEEP_DB_ANON ?? "",
        "content-type": "application/json",
      },
      body: JSON.stringify({ p_secret: process.env.SWEEP_DB_SECRET, ...args }),
      signal: ctl.signal,
    });
    const text = await r.text();
    if (!r.ok) throw new SweepDbError(`sweep store ${fn} ${r.status}: ${text.slice(0, 200)}`);
    return (text ? JSON.parse(text) : null) as T;
  } catch (e) {
    if (e instanceof SweepDbError) throw e;
    throw new SweepDbError(`sweep store ${fn}: ${String((e as Error)?.message ?? e).slice(0, 160)}`);
  } finally {
    clearTimeout(timer);
  }
}

export type JobRef = { company?: string; role?: string; url?: string; status?: string };
export type CheckResult = { i: number; company: string; role: string; url: string; seen: boolean; by: string | null; status: string | null; at: string | null };

/** Which of these jobs were seen before. With mark=true the unseen ones are recorded (reserved) for `agent`. */
export async function checkJobs(agent: string, run: string, items: JobRef[], mark = true, status = "checked"): Promise<CheckResult[]> {
  const payload = items.map((it, i) => ({
    i,
    keys: jobKeys(it.company ?? "", it.role ?? "", it.url ?? ""),
    company: it.company ?? "",
    role: it.role ?? "",
    url: it.url ?? "",
  }));
  if (!payload.length) return [];
  const rows = await rpc<{ o_i: number; o_seen: boolean; o_origin: string | null; o_status: string | null; o_at: string | null }[]>(
    "sweep_check",
    { p_agent: agent, p_run: run, p_items: payload, p_mark: mark, p_status: status },
  );
  const byI = new Map(rows.map((r) => [r.o_i, r]));
  return payload.map((p) => {
    const r = byI.get(p.i);
    // A job with no usable key can't be matched; treat it as seen so it is never served blind.
    const noKey = p.keys.length === 0;
    return {
      i: p.i,
      company: p.company,
      role: p.role,
      url: p.url,
      seen: noKey ? true : Boolean(r?.o_seen),
      by: noKey ? "no-key" : (r?.o_origin ?? null),
      status: r?.o_status ?? null,
      at: r?.o_at ?? null,
    };
  });
}

/** Upsert jobs with a status (lead, dead, applied, served, keeper, rejected). Used for imports and outcomes. */
export async function markJobs(agent: string, run: string, items: JobRef[], status: string): Promise<number> {
  let n = 0;
  for (let i = 0; i < items.length; i += 500) {
    const chunk = items.slice(i, i + 500).map((it) => ({
      keys: jobKeys(it.company ?? "", it.role ?? "", it.url ?? ""),
      company: it.company ?? "",
      role: it.role ?? "",
      url: it.url ?? "",
      ...(it.status ? { status: it.status } : {}),
    }));
    n += await rpc<number>("sweep_mark", { p_agent: agent, p_run: run, p_items: chunk, p_status: status });
  }
  return n;
}

/** Raw keys (for seeding from the old snapshot, which kept only keys). */
export async function markKeys(agent: string, run: string, keys: string[], status: string): Promise<number> {
  let n = 0;
  for (let i = 0; i < keys.length; i += 1000) {
    const chunk = keys.slice(i, i + 1000).map((k) => ({ keys: [k] }));
    n += await rpc<number>("sweep_mark", { p_agent: agent, p_run: run, p_items: chunk, p_status: status });
  }
  return n;
}

export type Claim = { src: string; granted: boolean; holder: string; holder_run: string; claimed: string; done: string | null };

/**
 * Claim sources before searching them. Granted = free, its claim expired, finished more than windowHours ago,
 * or already ours. A source held or recently finished by anyone else comes back granted:false: skip it.
 */
export function claimSources(agent: string, run: string, sources: string[], ttlMin = 45, windowHours = 20): Promise<Claim[]> {
  if (!sources.length) return Promise.resolve([]);
  return rpc<Claim[]>("sweep_claim", { p_agent: agent, p_run: run, p_sources: sources, p_ttl_min: ttlMin, p_window_h: windowHours });
}

export function doneSource(agent: string, run: string, source: string, found: number, kept: number | null, note?: string): Promise<boolean> {
  return rpc<boolean>("sweep_done", { p_agent: agent, p_run: run, p_source: source, p_found: found, p_kept: kept, p_note: note ?? null, p_release: false });
}

export function releaseSource(agent: string, run: string, source: string, note?: string): Promise<boolean> {
  return rpc<boolean>("sweep_done", { p_agent: agent, p_run: run, p_source: source, p_found: 0, p_kept: 0, p_note: note ?? null, p_release: true });
}

export type ServedCandidate = { n: number; company: string; role: string; url: string; slice?: string };

export function putRun(agent: string, run: string, candidates: ServedCandidate[]): Promise<void> {
  return rpc<void>("sweep_run_put", { p_agent: agent, p_run: run, p_candidates: candidates });
}

export async function getRun(run: string): Promise<ServedCandidate[]> {
  return (await rpc<ServedCandidate[] | null>("sweep_run_get", { p_run: run })) ?? [];
}

export type Keeper = {
  verdict: string;
  company: string;
  role: string;
  url: string;
  pay?: string;
  reason?: string;
};

/** Record a keeper for Claude's review. Returns "saved" or "duplicate" (already a lead / dead / keeper). */
export function saveKeeper(agent: string, run: string, k: Keeper): Promise<"saved" | "duplicate"> {
  return rpc<"saved" | "duplicate">("sweep_keep", {
    p_agent: agent,
    p_run: run,
    p_url_key: urlKey(k.url) || `s:${slugId(k.company, k.role)}`,
    p_keys: jobKeys(k.company, k.role, k.url),
    p_verdict: k.verdict,
    p_company: k.company,
    p_role: k.role,
    p_url: k.url,
    p_pay: k.pay ?? "",
    p_reason: k.reason ?? "",
  });
}

export type KeeperRow = Keeper & { id: number; run_id: string; agent: string; at: string; review: string; review_note: string | null };

export function listKeepers(review: string | null = "new", limit = 100): Promise<KeeperRow[]> {
  return rpc<KeeperRow[]>("sweep_keepers_list", { p_review: review, p_limit: limit });
}

export function reviewKeepers(agent: string, ids: number[], review: "added" | "rejected" | "new", note?: string): Promise<number> {
  return rpc<number>("sweep_review", { p_agent: agent, p_ids: ids, p_review: review, p_note: note ?? null });
}

export type SweepStatus = {
  claims: { source: string; agent: string; run: string; claimed: string; expires: string; done: string | null; found: number | null; kept: number | null; note: string | null }[];
  slices_last_done: Record<string, { agent: string; done: string }>;
  seen_total: number;
  seen_by_origin: Record<string, number>;
  keepers_by_review: Record<string, number>;
};

export function sweepStatus(hours = 48): Promise<SweepStatus> {
  return rpc<SweepStatus>("sweep_status", { p_hours: hours });
}

/** Plain-text status both sides can read: what is claimed / done, by whom. */
export function renderStatus(s: SweepStatus): string {
  const lines = [`Shared sweep state. Seen jobs: ${s.seen_total} (${Object.entries(s.seen_by_origin).map(([k, v]) => `${k} ${v}`).join(", ")}). ChatGPT keepers: ${Object.entries(s.keepers_by_review).map(([k, v]) => `${k} ${v}`).join(", ") || "none"}.`, "", "Last 48h (newest first):"];
  for (const c of s.claims.slice(0, 80)) {
    const state = c.done ? `done ${c.done.slice(0, 16)} found ${c.found ?? "?"}${c.kept != null ? ` kept ${c.kept}` : ""}` : new Date(c.expires) > new Date() ? `IN PROGRESS until ${c.expires.slice(11, 16)} UTC` : "abandoned";
    lines.push(`- ${c.source} | ${c.agent} | ${state}${c.note ? ` | ${c.note}` : ""}`);
  }
  return lines.join("\n");
}
