/**
 * Free, quota-less first stage of the email finder arm: addresses the person or company has
 * PUBLISHED. No API keys, no credits. An address counts only if it was seen as-is on a public page
 * (company site, public GitHub commits, a search result) and its local part matches the person's
 * name, or the page names the person next to it. Pattern-built addresses are never returned here.
 */
import type { SearchHit } from "./types";

export type PublicHit = { email: string; source: string; how: string };
export type PublicResult = {
  name?: string;
  title?: string;
  company?: string;
  domain?: string | null;
  hits: PublicHit[];
  /** Pattern-built addresses from the contacts tool: never confirmed, shown only as unconfirmed. */
  patternOnly: PublicHit[];
  notes: string[];
};

export type PublicDeps = {
  /** Proof that an exact address is a real mailbox (Gravatar account, public commits, printed on a page), or null. */
  evidence?: (email: string) => Promise<{ source: string; how: string } | null>;
  /** Turns a pattern + name into a local part (contacts.applyPattern). */
  applyPattern?: (pattern: string, name: string) => string | null;
  search: (query: string, limit: number) => Promise<SearchHit[]>;
  contacts: (company: string, domain?: string) => Promise<{
    domain: string | null;
    /** Address format learned from real published addresses, e.g. "{first}.{last}". */
    pattern?: string | null;
    mx?: boolean;
    contacts: Array<{ email: string; kind: string; confidence: string; name?: string; evidence: string }>;
  }>;
};

function deaccent(s: string): string {
  return s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

/** "Jane Doe - Product Manager - Acme | LinkedIn" -> parts. */
export function parseLinkedinTitle(title: string): { name?: string; headline?: string; company?: string } {
  const t = title.replace(/\s*[|·–-]\s*LinkedIn.*$/i, "").trim();
  const parts = t.split(/\s+[-–|]\s+/).map((x) => x.trim()).filter(Boolean);
  if (parts.length === 0) return {};
  const name = parts[0]!.replace(/\(.*?\)/g, "").replace(/,.*$/, "").trim();
  if (!/^[\p{L}.'-]+(\s+[\p{L}.'-]+){1,4}$/u.test(name)) return {};
  const headline = parts[1];
  let company = parts[2];
  if (!company && headline) {
    const at = headline.match(/\bat\s+(.+)$/i);
    if (at) company = at[1]!.trim();
  }
  return { name, headline, company };
}

/** True when the local part is clearly built from this person's name (jane.doe, jdoe, janed, jane, doe.jane ...). */
export function localMatchesName(local: string, fullName: string): boolean {
  const parts = deaccent(fullName).split(/\s+/).map((p) => p.replace(/[^a-z]/g, "")).filter((p) => p.length > 0);
  if (parts.length < 2) return false;
  const first = parts[0]!;
  const last = parts[parts.length - 1]!;
  const l = deaccent(local).replace(/[^a-z]/g, "");
  if (!l) return false;
  // First-name-only locals (jane@) are left out: another Jane could own them.
  const forms = new Set([first + last, last + first, first[0] + last, first + last[0], last + first[0]]);
  return forms.has(l);
}

/** "santhana-amuthan-84ab2323" -> "Santhana Amuthan"; null when the slug is not clearly two+ name words. */
export function nameFromSlug(slug: string): string | null {
  const words = slug
    .split(/[-_]/)
    .filter((w) => /^[\p{L}]{2,}$/u.test(w) && !/\d/.test(w));
  if (words.length < 2 || words.length > 4) return null;
  return words.map((w) => w[0]!.toUpperCase() + w.slice(1).toLowerCase()).join(" ");
}

const EMAIL_IN_TEXT_RE = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi;

export async function publicLookup(
  q: { handle: string | null; name?: string; company?: string; domain: string | null },
  deps: PublicDeps,
): Promise<PublicResult> {
  const notes: string[] = [];
  let { name, company } = q;
  let title: string | undefined;
  let domain = q.domain;

  // 1. Name + company from the LinkedIn profile's public search listing (profile pages are walled).
  if (q.handle && (!name || !company)) {
    try {
      const res = await deps.search(`"linkedin.com/in/${q.handle}"`, 5);
      const own = res.find((r) => r.url.toLowerCase().includes(`/in/${q.handle}`)) ?? null;
      if (own) {
        const p = parseLinkedinTitle(own.title);
        name = name ?? p.name;
        title = p.headline;
        company = company ?? p.company;
        if (!company) {
          const m = own.snippet.match(/(?:Experience|Works? at|at)\s*:?\s*([A-Z][\w&.,' -]{1,40}?)(?:[·|.]|\s{2}|$)/);
          if (m) company = m[1]!.trim();
        }
      } else notes.push("LinkedIn profile not found in search results; name/company unknown.");
    } catch {
      notes.push("search for the LinkedIn profile failed");
    }
  }
  // Fallback: a hyphenated profile slug usually is the name ("jane-doe-1a2b3c" -> "Jane Doe").
  if (!name && q.handle) {
    const n = nameFromSlug(q.handle);
    if (n) {
      name = n;
      notes.push(`Name taken from the LinkedIn link: ${n} (pass name for accuracy).`);
    }
  }
  if (!name) return { name, title, company, domain, hits: [], patternOnly: [], notes: [...notes, "Name unknown: pass name + company."] };
  if (!company && !domain) notes.push("Company unknown: pass company (or domain) so the company's email format can be used.");

  let learned: string | null = null;
  let mx: boolean | undefined;
  const hits: PublicHit[] = [];
  const patternOnly: PublicHit[] = [];
  const seen = new Set<string>();
  const add = (list: PublicHit[], h: PublicHit) => {
    if (seen.has(h.email)) return;
    seen.add(h.email);
    list.push(h);
  };

  // 2. Company site + public GitHub commits (existing contacts tool, no keys).
  if (company || domain) {
    try {
      const c = await deps.contacts(company ?? domain!, domain ?? undefined);
      domain = domain ?? c.domain;
      learned = c.pattern ?? null;
      mx = c.mx;
      for (const ct of c.contacts) {
        const local = ct.email.split("@")[0]!;
        const sameName = ct.name ? deaccent(ct.name) === deaccent(name) : false;
        if (!(sameName || localMatchesName(local, name))) continue;
        if (ct.confidence === "published" || ct.confidence === "verified") {
          add(hits, { email: ct.email, source: ct.evidence, how: ct.confidence === "verified" ? "verified (Gravatar/Hunter) by contacts tool" : "published" });
        } else add(patternOnly, { email: ct.email, source: ct.evidence, how: "built from company email pattern (not proof)" });
      }
    } catch {
      notes.push("company site / GitHub read failed");
    }
  }

  // 3. Web search for the person's own address printed anywhere (talks, papers, READMEs, press).
  if (domain && hits.length === 0) {
    try {
      const res = await deps.search(`"${name}" "@${domain}"`, 8);
      for (const r of res) {
        const text = `${r.title} ${r.snippet} ${r.markdown ?? ""}`;
        for (const raw of text.match(EMAIL_IN_TEXT_RE) ?? []) {
          const email = raw.toLowerCase().replace(/\.$/, "");
          const [local, host] = email.split("@") as [string, string];
          if (host !== domain && !host.endsWith(`.${domain}`)) continue;
          if (localMatchesName(local, name)) add(hits, { email, source: r.url, how: "published (web page)" });
        }
      }
    } catch {
      notes.push("web search for published address failed");
    }
  }

  // 4. Own finder (how the paid sites do it): build the address from the company's learned format,
  //    plus the most common formats, then look for proof that the exact mailbox exists.
  if (hits.length === 0 && domain && mx !== false && deps.evidence && deps.applyPattern) {
    const formats = [...new Set([learned, "{first}.{last}", "{f}{last}", "{first}", "{first}{last}"].filter((x): x is string => !!x))].slice(0, 4);
    const candidates = [...new Set(formats.map((f) => deps.applyPattern!(f, name!)).filter((x): x is string => !!x))].map((l) => `${l}@${domain}`);
    for (const cand of candidates) {
      try {
        const ev = await deps.evidence(cand);
        if (ev) {
          const i = patternOnly.findIndex((p) => p.email === cand);
          if (i >= 0) patternOnly.splice(i, 1);
          seen.delete(cand);
          add(hits, { email: cand, source: ev.source, how: ev.how });
          break;
        }
      } catch {
        /* next */
      }
    }
    if (hits.length === 0 && learned) {
      const l = deps.applyPattern(learned, name);
      if (l) add(patternOnly, { email: `${l}@${domain}`, source: `format ${learned} learned from ${domain}'s published addresses`, how: "built from company email format; mailbox not proven" });
    }
    if (hits.length === 0 && !learned) notes.push(`No published address on ${domain} to learn its email format from.`);
  }

  return { name, title, company, domain, hits, patternOnly, notes };
}
