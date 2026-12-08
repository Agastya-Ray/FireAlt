/**
 * Plain-text GET handlers for ChatGPT (it can only open links): seen-check, keep, status, and a one-time seed.
 * Kept separate from the routes so they can be tested without the router.
 */
import seenClaude from "../../../data/gpt/seen-claude.json";
import * as db from "./sweep-state.ts";
import { runFind } from "./gpt-sweep.ts";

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

/**
 * /api/v1/gpt/find?run=&q=li:<role>@<place>: Ember fetches it (LinkedIn), drops anything Claude or ChatGPT already
 * saw, reserves the rest for this run and lists each with a ready-made SAVE link (ChatGPT only opens given links).
 */
export async function findPage(p: URLSearchParams, linkBase: string): Promise<string> {
  if (!db.sweepDbReady()) return "ERROR: shared store not configured.";
  const q = clip(p.get("q"), 200);
  if (!/^lio?:.+@.+$/.test(q)) return "ERROR: q must look like li:<role>@<place> or lio:<role>@<place>.";
  const run = runId(p);
  const sub = `${run}-f${Math.abs([...q].reduce((h, ch) => (h * 31 + ch.charCodeAt(0)) | 0, 7)).toString(36)}`;
  const jobs = (await runFind(q)).slice(0, 40);
  if (!jobs.length) return `No postings right now for ${q}. Nothing to do. Go on with the next FIND link.`;
  const checked = await db.checkJobs("chatgpt", sub, jobs.map((j) => ({ url: j.url, company: j.company ?? "", role: j.title })), true, "served");
  const fresh = jobs.filter((_, i) => !checked[i]?.seen);
  if (!fresh.length) return `All ${jobs.length} postings for ${q} were already seen by Claude or you. Nothing to do. Go on with the next FIND link.`;
  const cands = fresh.map((j, i) => ({ n: i + 1, company: j.company ?? "", role: j.title, url: j.url, slice: "find" }));
  await db.putRun("chatgpt", sub, cands);
  const [origin, keyQs] = linkBase.split("?");
  const lines = [`${fresh.length} new posting(s) for ${q} (${jobs.length - fresh.length} already seen, hidden). Open each, read it, judge it with the rules (India-open, pay floor, not 4+ yrs). For each keeper open its SAVE link:`];
  fresh.forEach((j, i) => {
    lines.push(`${i + 1}. ${j.title} | ${j.company ?? "?"} | ${j.location ?? "?"} | posted ${j.posted ?? "?"}`, `   ${j.url}`, `   SAVE: ${origin}/keep?${keyQs}&run=${sub}&n=${i + 1}&u=${encodeURIComponent(j.url)}&c=${encodeURIComponent(j.company || "see page")}&r=${encodeURIComponent(j.title)}&v=CHECK`);
  });
  lines.push("Then go on with the next FIND link.");
  return lines.join("\n");
}

/** /api/v1/gpt/keep?run=&n=<candidate number>|u=&c=&r=, v=, p=, w= */
export async function keepPage(p: URLSearchParams): Promise<string> {
  if (!db.sweepDbReady()) return "ERROR: shared store not configured. Put this job in the Unsaved keepers canvas.";
  const run = runId(p);
  const v = clip(p.get("v"), 12).toUpperCase() || "CHECK";
  if (!VERDICTS.has(v)) return `ERROR: v must be one of ${[...VERDICTS].join(", ")}. Rejects need no link.`;
  let company = clip(p.get("c"), 120);
  let role = clip(p.get("r"), 160);
  let url = clip(p.get("u"), 600);
  const n = Number.parseInt(p.get("n") ?? "", 10);
  if (Number.isFinite(n)) {
    const cand = url ? undefined : (await db.getRun(run)).find((x) => x.n === n);
    if (!cand && !url) return `ERROR: run ${run} has no candidate ${n}. Use u=<posting url>&c=<company>&r=<role> instead.`;
    if (cand) {
      company = company || cand.company;
      role = role || cand.role;
      url = url || cand.url;
    }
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
