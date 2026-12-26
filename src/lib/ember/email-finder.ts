/**
 * Email finder arm: LinkedIn profile (or name + company) -> a CONFIRMED work email.
 *
 * Runs only when called (MCP tool `find_email`, POST /api/v1/email). Sweeps never call it, so the
 * small free monthly credits of each provider are spent only on people we actually want to email.
 *
 * Order: a FREE public stage first (addresses the person/company published: company site, public
 * GitHub commits, web pages), then API providers with free monthly credits.
 *
 * No guessing. An address is returned in `email` only when a provider says the mailbox itself was
 * verified (Prospeo VERIFIED, Hunter/Tomba "valid", Apollo "verified"). Catch-all / unknown
 * addresses go to `unconfirmed` with the reason, and are never put in `email`.
 * Phone numbers are never requested.
 *
 * Providers (each optional; the arm uses whichever keys are set, in this order, and stops at the
 * first confirmed hit). A key variable may hold several keys separated by commas: when one runs
 * out of credits the next is used.
 *   PROSPEO_API_KEY          prospeo.io   (75 free credits/month, LinkedIn URL in, verified only)
 *   HUNTER_API_KEY           hunter.io    (free plan credits, LinkedIn handle or name + domain)
 *   TOMBA_KEY + TOMBA_SECRET tomba.io     (free plan, LinkedIn URL in)  pairs as "key:secret"
 *   APOLLO_API_KEY           apollo.io    (free plan credits, LinkedIn URL or name + domain)
 */

import type { PublicResult } from "./email-public";

export type EmailStatus = "verified" | "published" | "catch_all" | "unknown" | "invalid";

export type ProviderId = "prospeo" | "hunter" | "tomba" | "apollo";
/** "public" = free stage: addresses published on the company site, GitHub commits or the web. */
export type StageId = ProviderId | "public";

export type FindEmailRequest = {
  /** LinkedIn profile URL or bare handle (e.g. "jane-doe-123"). */
  linkedin?: string;
  /** Full name, used with company/domain when there is no LinkedIn link (or as extra hint). */
  name?: string;
  company?: string;
  /** Company website or bare domain. */
  domain?: string;
  /** Limit to these providers (default: all with keys). */
  providers?: ProviderId[];
  /** Skip the free public stage (company site, GitHub commits, web search). Default false. */
  skipPublic?: boolean;
};

export type Hit = {
  provider: StageId;
  email: string;
  status: EmailStatus;
  /** Provider's own wording, kept for honesty. */
  raw_status: string;
  score?: number;
  name?: string;
  title?: string;
  company?: string;
  /** Public pages where the provider saw the address, if it says. */
  sources?: string[];
};

export type ProviderAttempt = {
  provider: StageId;
  outcome: "found" | "no_match" | "no_key" | "out_of_credits" | "bad_key" | "error" | "skipped";
  detail?: string;
};

export type FindEmailResult = {
  /** Confirmed address, or null. Safe to send to. */
  email: string | null;
  confirmed: boolean;
  /** Which provider confirmed it and how. */
  confirmed_by: string | null;
  person: { name?: string; title?: string; company?: string; linkedin?: string };
  /** Addresses a provider found but could NOT confirm (catch-all / unknown). Not safe: do not send. */
  unconfirmed: Hit[];
  attempts: ProviderAttempt[];
  notes: string[];
};

export type Fetcher = (
  url: string,
  init?: { method?: string; headers?: Record<string, string>; body?: string },
) => Promise<{ status: number; data: unknown }>;

export type EmailFinderDeps = {
  fetchJson: Fetcher;
  keys: Partial<Record<ProviderId, string[]>>;
  /** Free stage (no keys). Optional so the API waterfall can be tested alone. */
  publicLookup?: (q: { handle: string | null; name?: string; company?: string; domain: string | null }) => Promise<PublicResult>;
};

// ---------- helpers ----------

/** "https://in.linkedin.com/in/Jane-Doe-12ab/?x" -> "jane-doe-12ab". Returns null if not a profile. */
export function linkedinHandle(input: string | undefined): string | null {
  if (!input) return null;
  const s = input.trim();
  if (!s) return null;
  const m = s.match(/linkedin\.com\/(?:in|pub)\/([^/?#]+)/i);
  if (m) {
    try {
      return decodeURIComponent(m[1]!).toLowerCase();
    } catch {
      return m[1]!.toLowerCase();
    }
  }
  if (/^[a-z0-9][a-z0-9\-_%.]{1,99}$/i.test(s) && !s.includes(".")) return s.toLowerCase();
  return null;
}

export function linkedinUrl(handle: string): string {
  return `https://www.linkedin.com/in/${encodeURIComponent(handle)}`;
}

export function bareDomain(input: string | undefined): string | null {
  if (!input) return null;
  const s = input.trim().toLowerCase();
  if (!s) return null;
  const host = s.replace(/^https?:\/\//, "").replace(/^www\./, "").split(/[/?#]/)[0]!;
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host) ? host : null;
}

function splitName(name: string | undefined): { first?: string; last?: string } {
  const parts = (name ?? "").trim().split(/\s+/).filter(Boolean);
  if (parts.length < 2) return { first: parts[0] };
  return { first: parts[0], last: parts[parts.length - 1] };
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function obj(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}
function s(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

export function parseKeys(env: Record<string, string | undefined>): Partial<Record<ProviderId, string[]>> {
  const list = (v: string | undefined) =>
    (v ?? "")
      .split(/[,\s]+/)
      .map((x) => x.trim())
      .filter(Boolean);
  const tombaPairs = list(env.TOMBA_KEYS);
  const tk = list(env.TOMBA_KEY);
  const ts = list(env.TOMBA_SECRET);
  tk.forEach((k, i) => {
    if (ts[i]) tombaPairs.push(`${k}:${ts[i]}`);
  });
  return {
    prospeo: list(env.PROSPEO_API_KEY),
    hunter: list(env.HUNTER_API_KEY),
    tomba: tombaPairs.filter((p) => p.includes(":")),
    apollo: list(env.APOLLO_API_KEY),
  };
}

// ---------- providers ----------

type Lookup = { handle: string | null; first?: string; last?: string; name?: string; company?: string; domain: string | null };

type ProviderResult =
  | { kind: "hit"; hit: Hit }
  | { kind: "no_match"; detail?: string }
  | { kind: "out_of_credits"; detail?: string }
  | { kind: "bad_key"; detail?: string }
  | { kind: "skipped"; detail: string }
  | { kind: "error"; detail: string };

type Provider = (q: Lookup, key: string, f: Fetcher) => Promise<ProviderResult>;

const prospeo: Provider = async (q, key, f) => {
  const data: Record<string, string> = {};
  if (q.handle) data.linkedin_url = linkedinUrl(q.handle);
  if (q.name) data.full_name = q.name;
  if (q.domain) data.company_website = q.domain;
  else if (q.company) data.company_name = q.company;
  if (!q.handle && !(q.name && (q.domain || q.company))) return { kind: "skipped", detail: "needs LinkedIn or name + company" };
  const r = await f("https://api.prospeo.io/enrich-person", {
    method: "POST",
    headers: { "X-KEY": key, "content-type": "application/json" },
    body: JSON.stringify({ data, only_verified_email: true }),
  });
  const d = obj(r.data);
  const code = s(d.error_code) ?? "";
  if (r.status === 429) return { kind: "error", detail: "rate limited" };
  if (d.error === true || r.status >= 400) {
    if (code === "NO_MATCH") return { kind: "no_match" };
    if (code === "INSUFFICIENT_CREDITS") return { kind: "out_of_credits" };
    if (code === "INVALID_API_KEY") return { kind: "bad_key" };
    return { kind: "error", detail: code || `HTTP ${r.status}` };
  }
  const person = obj(d.person);
  const em = obj(person.email);
  const email = s(em.email);
  const raw = s(em.status) ?? "";
  if (!email || !EMAIL_RE.test(email) || em.revealed === false) return { kind: "no_match", detail: "no revealed email" };
  const company = obj(d.company);
  return {
    kind: "hit",
    hit: {
      provider: "prospeo",
      email: email.toLowerCase(),
      status: raw.toUpperCase() === "VERIFIED" ? "verified" : "unknown",
      raw_status: raw || "?",
      name: s(person.full_name),
      title: s(person.current_job_title) ?? s(person.job_title),
      company: s(company.name),
    },
  };
};

function hunterStatus(v: string | undefined, acceptAll: unknown): EmailStatus {
  if (v === "valid") return "verified";
  if (v === "invalid") return "invalid";
  if (v === "accept_all" || acceptAll === true) return "catch_all";
  return "unknown";
}

const hunter: Provider = async (q, key, f) => {
  const p = new URLSearchParams({ api_key: key });
  if (q.handle) p.set("linkedin_handle", q.handle);
  else if (q.domain || q.company) {
    if (!q.first || !q.last) return { kind: "skipped", detail: "needs LinkedIn or full name + company" };
    if (q.domain) p.set("domain", q.domain);
    else p.set("company", q.company!);
    p.set("first_name", q.first);
    p.set("last_name", q.last);
  } else return { kind: "skipped", detail: "needs LinkedIn or full name + company" };
  const r = await f(`https://api.hunter.io/v2/email-finder?${p.toString()}`);
  const d = obj(r.data);
  const errs = Array.isArray(d.errors) ? d.errors.map(obj) : [];
  const errId = errs.map((e) => s(e.id) ?? s(e.code) ?? "").join(",");
  if (r.status === 401) return { kind: "bad_key" };
  // Hunter: 429 = monthly usage limit reached, 403 = per-second rate limit.
  if (r.status === 429) return { kind: "out_of_credits", detail: errId || undefined };
  if (r.status === 403) return { kind: "error", detail: "rate limited" };
  if (r.status === 404 || r.status === 451) return { kind: "no_match", detail: errId || undefined };
  if (r.status >= 400) return { kind: "error", detail: errId || `HTTP ${r.status}` };
  const data = obj(d.data);
  const email = s(data.email);
  if (!email || !EMAIL_RE.test(email)) return { kind: "no_match" };
  const ver = obj(data.verification);
  const raw = s(ver.status) ?? "none";
  const sources = Array.isArray(data.sources) ? data.sources.map((x) => s(obj(x).uri)).filter((x): x is string => !!x) : [];
  return {
    kind: "hit",
    hit: {
      provider: "hunter",
      email: email.toLowerCase(),
      status: hunterStatus(raw, data.accept_all),
      raw_status: raw,
      score: typeof data.score === "number" ? data.score : undefined,
      name: [s(data.first_name), s(data.last_name)].filter(Boolean).join(" ") || undefined,
      title: s(data.position),
      company: s(data.company),
      sources: sources.slice(0, 5),
    },
  };
};

const tomba: Provider = async (q, pair, f) => {
  if (!q.handle) return { kind: "skipped", detail: "needs LinkedIn" };
  const [key, secret] = pair.split(":");
  const r = await f(`https://api.tomba.io/v1/linkedin?url=${encodeURIComponent(linkedinUrl(q.handle))}`, {
    headers: { "X-Tomba-Key": key!, "X-Tomba-Secret": secret ?? "" },
  });
  const d = obj(r.data);
  const msg = JSON.stringify(d.errors ?? d.error ?? d.message ?? "");
  if (r.status === 401) return { kind: "bad_key" };
  if (r.status === 402 || /credit|quota|limit exceeded|upgrade/i.test(msg)) return { kind: "out_of_credits", detail: msg.slice(0, 120) };
  if (r.status === 429) return { kind: "error", detail: "rate limited" };
  if (r.status === 404) return { kind: "no_match" };
  if (r.status >= 400) return { kind: "error", detail: `HTTP ${r.status} ${msg.slice(0, 120)}` };
  const raw0 = d.data;
  const data = obj(Array.isArray(raw0) ? raw0[0] : raw0);
  const email = s(data.email);
  if (!email || !EMAIL_RE.test(email)) return { kind: "no_match" };
  const ver = obj(data.verification);
  const raw = s(ver.status) ?? "none";
  const sources = Array.isArray(data.sources) ? data.sources.map((x) => s(obj(x).uri)).filter((x): x is string => !!x) : [];
  return {
    kind: "hit",
    hit: {
      provider: "tomba",
      email: email.toLowerCase(),
      status: hunterStatus(raw, data.accept_all),
      raw_status: raw,
      score: typeof data.score === "number" ? data.score : undefined,
      name: s(data.full_name),
      title: s(data.position),
      company: s(data.company),
      sources: sources.slice(0, 5),
    },
  };
};

const apollo: Provider = async (q, key, f) => {
  const body: Record<string, unknown> = { reveal_personal_emails: false, reveal_phone_number: false };
  if (q.handle) body.linkedin_url = linkedinUrl(q.handle);
  if (q.name) body.name = q.name;
  if (q.domain) body.domain = q.domain;
  else if (q.company) body.organization_name = q.company;
  if (!q.handle && !(q.name && (q.domain || q.company))) return { kind: "skipped", detail: "needs LinkedIn or name + company" };
  const r = await f("https://api.apollo.io/api/v1/people/match", {
    method: "POST",
    headers: { "x-api-key": key, "content-type": "application/json", "cache-control": "no-cache" },
    body: JSON.stringify(body),
  });
  const d = obj(r.data);
  const msg = s(d.error) ?? s(d.message) ?? "";
  if (r.status === 401) return { kind: "bad_key", detail: msg };
  if (r.status === 402 || r.status === 403 || /credit|upgrade|plan/i.test(msg)) return { kind: "out_of_credits", detail: msg.slice(0, 120) };
  if (r.status === 429) return { kind: "error", detail: "rate limited" };
  if (r.status >= 400) return { kind: "error", detail: `HTTP ${r.status} ${msg.slice(0, 120)}` };
  const person = obj(d.person);
  const email = s(person.email);
  if (!email || !EMAIL_RE.test(email) || /email_not_unlocked|domain\.com$/i.test(email)) return { kind: "no_match" };
  const raw = s(person.email_status) ?? "none";
  return {
    kind: "hit",
    hit: {
      provider: "apollo",
      email: email.toLowerCase(),
      status: raw === "verified" ? "verified" : raw === "invalid" || raw === "unavailable" ? "invalid" : "unknown",
      raw_status: raw,
      name: s(person.name),
      title: s(person.title),
      company: s(obj(person.organization).name),
    },
  };
};

const PROVIDERS: Record<ProviderId, Provider> = { prospeo, hunter, tomba, apollo };
export const PROVIDER_ORDER: ProviderId[] = ["prospeo", "hunter", "tomba", "apollo"];

/** Hunter's verifier (separate free allowance) can confirm an address another provider found but did not verify. */
async function hunterVerify(email: string, key: string, f: Fetcher): Promise<{ status: EmailStatus; raw: string } | "out" | null> {
  const r = await f(`https://api.hunter.io/v2/email-verifier?${new URLSearchParams({ email, api_key: key }).toString()}`);
  if (r.status === 202) return null; // still running; treat as no answer
  if (r.status === 403 || r.status === 429) return "out";
  if (r.status >= 400) return null;
  const data = obj(obj(r.data).data);
  const raw = s(data.status) ?? "unknown";
  return { status: hunterStatus(raw, data.accept_all), raw };
}

// ---------- main ----------

export async function findEmail(req: FindEmailRequest, deps: EmailFinderDeps): Promise<FindEmailResult> {
  const handle = linkedinHandle(req.linkedin);
  const { first, last } = splitName(req.name);
  const q: Lookup = {
    handle,
    first,
    last,
    name: req.name?.trim() || undefined,
    company: req.company?.trim() || undefined,
    domain: bareDomain(req.domain),
  };
  const notes: string[] = [];
  if (req.linkedin && !handle) notes.push("That LinkedIn link is not a profile link (needs linkedin.com/in/...).");
  if (!handle && !(q.name && (q.domain || q.company))) {
    return {
      email: null,
      confirmed: false,
      confirmed_by: null,
      person: {},
      unconfirmed: [],
      attempts: [],
      notes: [...notes, "Give a LinkedIn profile link, or a full name plus company/domain."],
    };
  }

  const attempts: ProviderAttempt[] = [];
  const hits: Hit[] = [];
  let publicTitle: string | undefined;

  if (deps.publicLookup && !req.skipPublic) {
    try {
      const pub = await deps.publicLookup({ handle, name: q.name, company: q.company, domain: q.domain });
      q.name = q.name ?? pub.name;
      q.company = q.company ?? pub.company;
      q.domain = q.domain ?? pub.domain ?? null;
      if (q.name && (!q.first || !q.last)) Object.assign(q, splitName(q.name));
      publicTitle = pub.title;
      notes.push(...pub.notes);
      for (const h of pub.hits) hits.push({ provider: "public", email: h.email, status: "published", raw_status: h.how, sources: [h.source], name: q.name, company: q.company });
      for (const h of pub.patternOnly) hits.push({ provider: "public", email: h.email, status: "unknown", raw_status: h.how, sources: [h.source], name: q.name, company: q.company });
      attempts.push({ provider: "public", outcome: pub.hits.length ? "found" : "no_match", detail: pub.hits[0]?.how });
    } catch (err) {
      attempts.push({ provider: "public", outcome: "error", detail: err instanceof Error ? err.message : "failed" });
    }
  }
  let confirmed: Hit | null = hits.find((h) => h.status === "published") ?? null;

  const order = (req.providers?.length ? PROVIDER_ORDER.filter((p) => req.providers!.includes(p)) : PROVIDER_ORDER);

  for (const id of order) {
    if (confirmed) break;
    const keys = deps.keys[id] ?? [];
    if (keys.length === 0) {
      attempts.push({ provider: id, outcome: "no_key" });
      continue;
    }
    let done = false;
    for (let i = 0; i < keys.length && !done; i++) {
      let res: ProviderResult;
      try {
        res = await PROVIDERS[id](q, keys[i]!, deps.fetchJson);
      } catch (err) {
        res = { kind: "error", detail: err instanceof Error ? err.message : "failed" };
      }
      const tag = keys.length > 1 ? ` (key ${i + 1})` : "";
      if (res.kind === "out_of_credits" || res.kind === "bad_key") {
        attempts.push({ provider: id, outcome: res.kind, detail: `${res.detail ?? ""}${tag}`.trim() || undefined });
        continue; // try next key of the same provider
      }
      done = true;
      if (res.kind === "hit") {
        attempts.push({ provider: id, outcome: "found", detail: `${res.hit.raw_status}${tag}` });
        hits.push(res.hit);
        if (res.hit.status === "verified") confirmed = res.hit;
      } else {
        attempts.push({ provider: id, outcome: res.kind, detail: res.detail ? `${res.detail}${tag}` : tag.trim() || undefined });
      }
    }
    if (confirmed) break;
  }

  // Second opinion: one unverified (non-invalid) address may be confirmed by Hunter's verifier.
  if (!confirmed) {
    const candidate = hits.find((h) => h.status === "unknown");
    const hk = deps.keys.hunter ?? [];
    if (candidate && hk.length) {
      for (const k of hk) {
        try {
          const v = await hunterVerify(candidate.email, k, deps.fetchJson);
          if (v === "out") continue;
          if (v) {
            notes.push(`Hunter verifier on ${candidate.email}: ${v.raw}.`);
            if (v.status === "verified") {
              candidate.status = "verified";
              candidate.raw_status = `${candidate.raw_status}; hunter-verifier valid`;
              confirmed = candidate;
            } else if (v.status === "invalid" || v.status === "catch_all") {
              candidate.status = v.status;
            }
          }
        } catch {
          /* ignore */
        }
        break;
      }
    }
  }

  // Two different providers independently returning the SAME address for the same person
  // is not a guess, but a catch-all domain still cannot prove the mailbox exists: keep it unconfirmed.
  const unconfirmed = dedupe(hits.filter((h) => h !== confirmed && h.status !== "invalid"));
  const best = confirmed ?? hits[0];
  if (!confirmed) {
    const anyKey = PROVIDER_ORDER.some((p) => (deps.keys[p] ?? []).length > 0);
    if (!anyKey) notes.push("Free routes found no proof for this person. The last route (Apollo-like providers) is not set up: no keys on the server.");
    else if (attempts.every((a) => a.outcome !== "found" && a.outcome !== "no_match"))
      notes.push("Every provider was out of credits or failed; nothing was checked.");
    else notes.push("No provider could confirm a mailbox for this person. Not guessing.");
  }

  return {
    email: confirmed?.email ?? null,
    confirmed: !!confirmed,
    confirmed_by: confirmed
      ? `${confirmed.provider} (${confirmed.raw_status}${confirmed.sources?.[0] && confirmed.provider === "public" ? `: ${confirmed.sources[0]}` : ""})`
      : null,
    person: {
      name: best?.name ?? q.name,
      title: best?.title ?? publicTitle,
      company: best?.company ?? q.company,
      linkedin: handle ? linkedinUrl(handle) : undefined,
    },
    unconfirmed,
    attempts,
    notes,
  };
}

function dedupe(hits: Hit[]): Hit[] {
  const seen = new Set<string>();
  return hits.filter((h) => (seen.has(h.email) ? false : (seen.add(h.email), true)));
}

export function defaultEmailFinderDeps(env: Record<string, string | undefined> = process.env): EmailFinderDeps {
  return {
    keys: parseKeys(env),
    publicLookup: async (q) => {
      // Lazy imports keep this file loadable by node's test runner.
      const [{ publicLookup }, { searchWeb }, { findContacts, defaultContactsDeps, applyPattern, gravatarExists }] = await Promise.all([
        import("./email-public"),
        import("./search"),
        import("./contacts"),
      ]);
      const cdeps = defaultContactsDeps();
      const search = async (query: string, limit: number) => (await searchWeb({ query, limit })).results;
      return publicLookup(q, {
        search,
        applyPattern,
        contacts: async (company, domain) => {
          const r = await findContacts({ company, domain }, { ...cdeps, budgetMs: 25_000 });
          return { domain: r.domain, contacts: r.contacts, pattern: r.pattern, mx: r.mx };
        },
        evidence: async (email) => {
          if (await gravatarExists(email, cdeps)) return { source: "gravatar.com", how: "verified: a Gravatar account exists for this exact address" };
          const gh: Record<string, string> = { accept: "application/vnd.github+json" };
          if (cdeps.githubToken) gh.authorization = `Bearer ${cdeps.githubToken}`;
          try {
            const r = await cdeps.getJson(`https://api.github.com/search/commits?q=${encodeURIComponent(`author-email:${email}`)}&per_page=1`, gh);
            const item = (r.data as { items?: Array<{ html_url?: string }> } | null)?.items?.[0];
            if (r.status === 200 && item?.html_url) return { source: item.html_url, how: "verified: used as a commit author address on GitHub" };
          } catch {
            /* next proof */
          }
          try {
            for (const h of await search(`"${email}"`, 5)) {
              if (`${h.title} ${h.snippet} ${h.markdown ?? ""}`.toLowerCase().includes(email)) return { source: h.url, how: "published: exact address printed on a public page" };
            }
          } catch {
            /* no proof */
          }
          return null;
        },
      });
    },
    fetchJson: async (url, init) => {
      const res = await fetch(url, {
        method: init?.method ?? "GET",
        headers: { accept: "application/json", "user-agent": "Ember-email", ...(init?.headers ?? {}) },
        body: init?.body,
        signal: AbortSignal.timeout(15_000),
      });
      const text = await res.text();
      let data: unknown = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = { message: text.slice(0, 300) };
      }
      return { status: res.status, data };
    },
  };
}

/** Which providers are configured (no secrets): used by the status endpoint and tool description. */
export function emailFinderStatus(env: Record<string, string | undefined> = process.env): Record<ProviderId, number> {
  const k = parseKeys(env);
  return {
    prospeo: k.prospeo?.length ?? 0,
    hunter: k.hunter?.length ?? 0,
    tomba: k.tomba?.length ?? 0,
    apollo: k.apollo?.length ?? 0,
  };
}
