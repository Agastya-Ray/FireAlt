/**
 * Plain-text GET handlers for ChatGPT (it can only open links): seen-check, keep, status, and a one-time seed.
 * Kept separate from the routes so they can be tested without the router.
 */
import seenClaude from "../../../data/gpt/seen-claude.json";
import * as db from "./sweep-state.ts";

const VERDICTS = new Set(["PASS", "PARK", "HIGHPAY", "CHECK"]);
const LEADS_JSON_URL =
  process.env.EMBER_LEADS_JSON_URL ?? "https://raw.githubusercontent.com/Agastya-Ray/FireAlt/leads-data/leads.json";

const clip = (v: string | null, max = 300) => (v ?? "").replace(/\s+/g, " ").trim().slice(0, max);
const runId = (p: URLSearchParams) => clip(p.get("run"), 40) || `adhoc-${new Date().toISOString().slice(0, 10)}`;

/** /api/v1/gpt/seen?u=<url>[&c=&r=] (u may repeat, max 30). Unseen jobs are reserved for this run. */
export async function seenPage(p: URLSearchParams): Promise<string> {
  if (!db.sweepDbReady()) return "ERROR: shared store not configured. Put this job in the Unsaved keepers canvas.";
  const urls = p.getAll("u").map((u) => clip(u, 600)).filter(Boolean).slice(0, 30);
  if (!urls.length) return "ERROR: add u=<posting url>.";
  const c = clip(p.get("c"), 120);
  const r = clip(p.get("r"), 160);
  const res = await db.checkJobs("chatgpt", runId(p), urls.map((url) => ({ url, company: urls.length === 1 ? c : "", role: urls.length === 1 ? r : "" })), true, "checked");
  return res
    .map((x) =>
      x.seen
        ? `SEEN: ${x.url} (already ${x.status ?? "seen"} by ${x.by ?? "?"}${x.at ? ` on ${x.at.slice(0, 10)}` : ""}). Skip it: do not list or judge it.`
        : `NEW: ${x.url} (now reserved for you). Judge it; if it is a keeper, open the keep link.`,
    )
    .join("\n");
}

/** /api/v1/gpt/keep?run=&n=<candidate number>|u=&c=&r=, v=, p=, w= */
export async function keepPage(p: URLSearchParams): Promise<string> {
  if (!db.sweepDbReady()) return "ERROR: shared store not configured. Put this job in the Unsaved keepers canvas.";
  const run = runId(p);
  const v = clip(p.get("v"), 12).toUpperCase();
  if (!VERDICTS.has(v)) return `ERROR: v must be one of ${[...VERDICTS].join(", ")}. Rejects need no link.`;
  let company = clip(p.get("c"), 120);
  let role = clip(p.get("r"), 160);
  let url = clip(p.get("u"), 600);
  const n = Number.parseInt(p.get("n") ?? "", 10);
  if (Number.isFinite(n)) {
    const cand = (await db.getRun(run)).find((x) => x.n === n);
    if (!cand) return `ERROR: run ${run} has no candidate ${n}. Use u=<posting url>&c=<company>&r=<role> instead.`;
    company = company || cand.company;
    role = role || cand.role;
    url = url || cand.url;
  }
  if (!/^https?:\/\//i.test(url)) return "ERROR: need n=<candidate number> or u=<full posting url>.";
  if (!company || !role) return "ERROR: own-search keepers need c=<company> and r=<role>.";
  const out = await db.saveKeeper("chatgpt", run, { verdict: v, company, role, url, pay: clip(p.get("p"), 80) || "UNKNOWN", reason: clip(p.get("w"), 400) });
  return out === "saved"
    ? `SAVED: ${v} | ${company} | ${role}. Claude will review it. Continue.`
    : `DUPLICATE: ${company} | ${role} is already on Claude's list. Nothing to do. Continue.`;
}

export async function statusPage(p: URLSearchParams): Promise<string> {
  if (!db.sweepDbReady()) return "Shared store not configured.";
  const hours = Math.min(24 * 14, Math.max(1, Number.parseInt(p.get("hours") ?? "48", 10) || 48));
  return db.renderStatus(await db.sweepStatus(hours));
}

/** One-time import of what Ember already knew (22 Nov snapshot + daily-sweep leads.json). Idempotent. */
export async function seedPage(): Promise<string> {
  if (!db.sweepDbReady()) return "Shared store not configured.";
  const snap = seenClaude as { urls: string[]; keys: string[]; ids: string[] };
  const keys = [...snap.urls.map((u) => `u:${u}`), ...snap.keys.map((k) => `d:${k}`), ...snap.ids.map((i) => `s:${i}`)];
  const a = await db.markKeys("claude-board", "seed-2026-11-22", keys, "lead");
  let b = 0;
  try {
    const r = await fetch(LEADS_JSON_URL, { headers: { "user-agent": "EmberSweep" } });
    if (r.ok) {
      const rows = (await r.json()) as { company?: string; role?: string; url?: string }[];
      if (Array.isArray(rows)) b = await db.markJobs("ember-daily", "seed-leads-json", rows, "lead");
    }
  } catch {
    /* leads.json optional */
  }
  return `Seeded: snapshot keys ${a}, leads.json rows ${b}.`;
}
