// Job-description reader for pages that sweeps kept failing on (Dec 2026 failures log):
//   - LinkedIn job pages: the public page is mostly sign-in chrome, so the JD was cut off or "walled".
//     Read LinkedIn's guest jobPosting fragment (same data, no chrome), then the public page, then the reader.
//   - Himalayas job pages: Cloudflare challenge. Read the job from Himalayas' public search API instead.
//   - Any other page behind a Cloudflare challenge or login wall (Arbeitnow, etc.): find the same role on the
//     employer's own job system (company lookup chain in jobs.ts) and read that copy.
// Everything returns `tried` so a sweep can log exactly what was attempted.

export type JdResult = {
  url: string;
  title: string;
  company: string;
  location: string;
  /** LinkedIn "Seniority level", "Employment type", Himalayas seniority, etc. */
  criteria: Record<string, string>;
  pay: string | null;
  text: string;
  /** Where the text came from: linkedin-guest, linkedin-page, reader, himalayas-api, employer-copy, page. */
  via: string;
  /** Employer's own posting URL when the text came from there. */
  employerUrl?: string;
  tried: string[];
};

export type JdDeps = {
  fetchText: (url: string) => Promise<string>;
  fetchReader: (url: string) => Promise<string>;
  /** Find a company's open jobs (jobs.ts company chain). Returns title/url/summary per job. */
  companyJobs?: (company: string, keywords: string[]) => Promise<Array<{ title: string; url: string; location: string; summary?: string }>>;
  /** LinkedIn postings of this exact role at this company (tried before the slower company chain). */
  linkedinCopies?: (company: string, title: string) => Promise<Array<{ title: string; url: string; location: string; summary?: string }>>;
};

const MIN_TEXT = 250;

export function decodeEntities(x: string): string {
  return x
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&nbsp;|&#160;/g, " ")
    .replace(/&#(\d{2,6});/g, (_, n: string) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]{2,6});/gi, (_, n: string) => String.fromCodePoint(parseInt(n, 16)));
}

/** HTML fragment to readable text, keeping line breaks and list bullets. */
export function fragmentText(html: string): string {
  return decodeEntities(
    html
      .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, " ")
      .replace(/<li\b[^>]*>/gi, "\n- ")
      .replace(/<(br|\/p|\/li|\/h\d|\/div|\/ul|\/ol)\s*\/?>/gi, "\n")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function classInner(html: string, cls: string): string {
  const m = html.match(new RegExp(`<(\\w+)\\b[^>]*class=["'][^"']*\\b${cls}\\b[^"']*["'][^>]*>([\\s\\S]*?)</\\1>`, "i"));
  return m ? fragmentText(m[2] ?? "").replace(/\s+/g, " ").trim() : "";
}

// ---------------------------------------------------------------------------
// Wall detection
// ---------------------------------------------------------------------------
const CHALLENGE_RE = /just a moment\.\.\.|attention required!? \| cloudflare|performing security verification|cf-chl-|challenge-platform|verify you are (a )?human|enable javascript and cookies to continue/i;
const LOGIN_WALL_RE = /authwall|sign in to (view|see|continue)|join (now )?to see|login to view (the )?(full )?job/i;

/** True when the text is a bot challenge or a login wall rather than the page itself. */
export function isWalled(text: string): boolean {
  if (!text) return true;
  if (CHALLENGE_RE.test(text.slice(0, 4000))) return true;
  // A login wall is only a wall when there is little else on the page.
  return LOGIN_WALL_RE.test(text) && text.replace(/\s+/g, " ").length < 1500;
}

// ---------------------------------------------------------------------------
// LinkedIn
// ---------------------------------------------------------------------------
export function linkedInJobId(url: string): string | null {
  if (!/(^|\.)linkedin\.com$/i.test(hostOf(url))) return null;
  const m = url.match(/\/jobs\/view\/(?:[^/?#]*?-)?(\d{8,})/i) ?? url.match(/[?&](?:currentJobId|jobId)=(\d{8,})/i);
  return m ? m[1]! : null;
}

/** Company and title from a LinkedIn job slug: /jobs/view/<title>-at-<company>-<id>. */
export function linkedInSlugParts(url: string): { title: string; company: string } {
  const m = url.match(/\/jobs\/view\/([^/?#]+?)-at-([^/?#]+?)-\d{8,}/i);
  if (!m) return { title: "", company: "" };
  const words = (s: string) => decodeURIComponent(s).replace(/-/g, " ").replace(/\s+/g, " ").trim();
  return { title: words(m[1]!), company: words(m[2]!) };
}

/** Parse LinkedIn's guest jobPosting fragment or the public job page (same class names). */
export function parseLinkedInJob(html: string): Omit<JdResult, "url" | "via" | "tried"> | null {
  const start = html.search(/class=["'][^"']*show-more-less-html__markup/i);
  if (start < 0) return null;
  const open = html.indexOf(">", start);
  const rest = html.slice(open + 1);
  const end = rest.search(/<button\b[^>]*show-more-less-html__button|<\/section>/i);
  const text = fragmentText(end >= 0 ? rest.slice(0, end) : rest.slice(0, 60_000));
  if (!text) return null;
  const criteria: Record<string, string> = {};
  for (const li of html.split(/<li\b[^>]*description__job-criteria-item/i).slice(1)) {
    const k = classInner(li, "description__job-criteria-subheader");
    const v = classInner(li, "description__job-criteria-text");
    if (k && v) criteria[k] = v;
  }
  const pay = classInner(html, "compensation__salary") || classInner(html, "salary") || null;
  return {
    title: classInner(html, "top-card-layout__title") || classInner(html, "topcard__title"),
    company: classInner(html, "topcard__org-name-link") || classInner(html, "topcard__flavor"),
    location: classInner(html, "topcard__flavor--bullet"),
    criteria,
    pay,
    text,
  };
}

/** Reader (Jina) markdown of a LinkedIn job page: drop sign-in chrome, keep from the description on. */
export function cleanLinkedInReader(md: string): string {
  const body = md.includes("Markdown Content:") ? md.slice(md.indexOf("Markdown Content:") + 17) : md;
  const lines = body
    .split("\n")
    .filter((l) => !/sign in|join now|linkedin\.com\/(login|signup|uas)|report this job|use ai to assess|see who .* has hired|get ai-powered advice/i.test(l))
    .map((l) => l.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/!\[[^\]]*\]/g, "").trimEnd());
  let text = lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  const cut = text.search(/\n#+\s*(Similar jobs|People also viewed|Similar Searches|Explore collaborative articles)/i);
  if (cut > 0) text = text.slice(0, cut).trim();
  return text;
}

async function readLinkedIn(url: string, id: string, deps: JdDeps, tried: string[]): Promise<JdResult | null> {
  const attempts: Array<[string, string]> = [
    ["linkedin-guest", `https://www.linkedin.com/jobs-guest/jobs/api/jobPosting/${id}`],
    ["linkedin-page", `https://www.linkedin.com/jobs/view/${id}`],
  ];
  for (const [via, u] of attempts) {
    try {
      const parsed = parseLinkedInJob(await deps.fetchText(u));
      tried.push(`${via}${parsed ? "" : " (no description)"}`);
      if (parsed && parsed.text.length >= 40) return { url, via, tried, ...parsed };
    } catch (e) {
      tried.push(`${via} (${errMsg(e)})`);
    }
  }
  try {
    const md = await deps.fetchReader(`https://www.linkedin.com/jobs/view/${id}`);
    const text = cleanLinkedInReader(md);
    tried.push(`reader${isWalled(text) ? " (walled)" : ""}`);
    if (text.length >= MIN_TEXT && !isWalled(text)) {
      const parts = linkedInSlugParts(url);
      const title = md.match(/^Title:\s*(.+)$/m)?.[1]?.replace(/\s*\|\s*LinkedIn.*$/i, "").trim() ?? parts.title;
      return { url, via: "reader", tried, title, company: parts.company, location: "", criteria: {}, pay: null, text };
    }
  } catch (e) {
    tried.push(`reader (${errMsg(e)})`);
  }
  return null;
}

// ---------------------------------------------------------------------------
// Himalayas (job pages are behind Cloudflare; the search API is not)
// ---------------------------------------------------------------------------
export function himalayasParts(url: string): { company: string; slug: string } | null {
  if (!/(^|\.)himalayas\.app$/i.test(hostOf(url))) return null;
  const m = url.match(/\/companies\/([^/?#]+)\/jobs\/([^/?#]+)/i);
  return m ? { company: m[1]!.toLowerCase(), slug: m[2]!.toLowerCase() } : null;
}

function slugify(s: string): string {
  return s
    .normalize("NFKD")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

type Rec = Record<string, unknown>;
const rec = (v: unknown): Rec => (v && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : {});
const str = (v: unknown): string => (typeof v === "string" ? v.trim() : typeof v === "number" ? String(v) : "");

export function pickHimalayasJob(body: string, company: string, slug: string): Rec | null {
  let data: Rec;
  try {
    data = rec(JSON.parse(body));
  } catch {
    return null;
  }
  const jobs = (Array.isArray(data.jobs) ? data.jobs : []).map(rec);
  const base = slug.replace(/-\d{6,}$/, "");
  const sameCo = jobs.filter((j) => str(j.companySlug).toLowerCase() === company);
  return (
    sameCo.find((j) => slugify(str(j.title)) === base) ??
    sameCo.find((j) => base.startsWith(slugify(str(j.title))) || slugify(str(j.title)).startsWith(base)) ??
    (sameCo.length === 1 ? sameCo[0]! : null)
  );
}

async function readHimalayas(url: string, parts: { company: string; slug: string }, deps: JdDeps, tried: string[]): Promise<JdResult | null> {
  const words = parts.slug.replace(/-\d{6,}$/, "").split("-").filter((w) => w.length > 1).slice(0, 7);
  const q = encodeURIComponent(words.join(" "));
  try {
    const job = pickHimalayasJob(await deps.fetchText(`https://himalayas.app/jobs/api/search?q=${q}`), parts.company, parts.slug);
    tried.push(`himalayas-api${job ? "" : " (not found)"}`);
    if (!job) return null;
    const min = str(job.minSalary);
    const max = str(job.maxSalary);
    const pay = min || max ? `${[min, max].filter(Boolean).join("-")} ${str(job.currency)} ${str(job.salaryPeriod) || "annual"}`.trim() : null;
    const locs = (Array.isArray(job.locationRestrictions) ? job.locationRestrictions : []).map((l) => (typeof l === "string" ? l : str(rec(l).name))).filter(Boolean);
    const criteria: Record<string, string> = {};
    if (Array.isArray(job.seniority) && job.seniority.length) criteria.Seniority = job.seniority.map(String).join("/");
    if (str(job.employmentType)) criteria["Employment type"] = str(job.employmentType);
    if (str(job.expiryDate)) criteria.Expires = new Date(Number(job.expiryDate) * 1000).toISOString().slice(0, 10);
    const apply = str(job.applicationLink);
    return {
      url,
      via: "himalayas-api",
      tried,
      title: str(job.title),
      company: str(job.companyName),
      location: locs.length ? `Remote (${locs.join(", ")})` : "Remote (worldwide)",
      criteria,
      pay,
      text: fragmentText(str(job.description)),
      ...(apply && !/himalayas\.app/i.test(apply) ? { employerUrl: apply } : {}),
    };
  } catch (e) {
    tried.push(`himalayas-api (${errMsg(e)})`);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Employer copy: same role on the company's own job system
// ---------------------------------------------------------------------------
const STOP = new Set(["the", "and", "for", "with", "of", "in", "at", "to", "a", "an", "remote", "hybrid", "london", "dubai", "singapore", "uk", "graduate", "junior", "senior", "sr", "jr", "i", "ii", "iii", "-", "–"]);

export function titleWords(title: string): string[] {
  return title
    .toLowerCase()
    .replace(/[^a-z0-9& ]+/g, " ")
    .split(/\s+/)
    .filter((w) => w.length > 1 && !STOP.has(w));
}

/** Share of the wanted title's words that the candidate title has (0..1). */
export function titleScore(want: string, got: string): number {
  const a = titleWords(want);
  if (!a.length) return 0;
  const b = new Set(titleWords(got));
  return a.filter((w) => b.has(w)).length / a.length;
}

/** Company + title from known aggregator URLs (Arbeitnow, generic "/companies/<co>/<title>-<id>"). */
export function aggregatorParts(url: string): { company: string; title: string } | null {
  const m = url.match(/\/companies\/([^/?#]+)\/(?:jobs\/)?([^/?#]+?)(?:-\d{4,})?\/?(?:[?#]|$)/i);
  if (!m) return null;
  const words = (s: string) => decodeURIComponent(s).replace(/-/g, " ").trim();
  // Arbeitnow slugs end in "-<city>-<id>"; the city word is harmless for matching.
  return { company: words(m[1]!), title: words(m[2]!) };
}

async function readEmployerCopy(url: string, company: string, title: string, deps: JdDeps, tried: string[]): Promise<JdResult | null> {
  if ((!deps.companyJobs && !deps.linkedinCopies) || !company || !title) {
    tried.push("employer-copy (no company/title)");
    return null;
  }
  const kws = titleWords(title).slice(0, 3);
  // 1. LinkedIn copy of the same role: one targeted search, so a walled employer site still gets read.
  if (deps.linkedinCopies && !linkedInJobId(url)) {
    try {
      const li = await deps.linkedinCopies(company, title);
      const best = li
        .map((j) => ({ j, score: titleScore(title, j.title) }))
        .filter((x) => x.score >= 0.6)
        .sort((x, y) => y.score - x.score)[0];
      tried.push(`linkedin-copy ${company} (${li.length} jobs${best ? `, matched "${best.j.title}"` : ", no title match"})`);
      const id = best ? linkedInJobId(best.j.url) : null;
      const r = best && id ? await readLinkedIn(best.j.url, id, deps, tried) : null;
      if (r && best) return { ...r, url, via: "employer-copy (linkedin)", title: r.title || best.j.title, company: r.company || company, employerUrl: best.j.url, tried };
    } catch (e) {
      tried.push(`linkedin-copy (${errMsg(e)})`);
    }
  }
  // 2. The employer's own job system (company chain in jobs.ts).
  try {
    if (!deps.companyJobs) return null;
    const jobs = await deps.companyJobs(company, kws);
    const best = jobs
      .map((j) => ({ j, score: titleScore(title, j.title) }))
      .filter((x) => x.score >= 0.6)
      .sort((x, y) => y.score - x.score)[0];
    tried.push(`employer-copy ${company} (${jobs.length} jobs${best ? `, matched "${best.j.title}"` : ", no title match"})`);
    if (!best) return null;
    let text = best.j.summary ?? "";
    let via = "employer-copy";
    if (!/linkedin\.com/i.test(best.j.url)) {
      try {
        const page = await deps.fetchText(best.j.url);
        const t = fragmentText(page.replace(/<(nav|header|footer)\b[\s\S]*?<\/\1>/gi, " "));
        if (t.length > text.length && !isWalled(t)) text = t.slice(0, 40_000);
      } catch (e) {
        tried.push(`employer page (${errMsg(e)})`);
      }
    } else {
      const id = linkedInJobId(best.j.url);
      const li = id ? await readLinkedIn(best.j.url, id, deps, tried) : null;
      if (li) {
        text = li.text;
        via = "employer-copy (linkedin)";
      }
    }
    if (!text) return null;
    return { url, via, tried, title: best.j.title, company, location: best.j.location, criteria: {}, pay: null, text, employerUrl: best.j.url };
  } catch (e) {
    tried.push(`employer-copy (${errMsg(e)})`);
    return null;
  }
}

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------

/** URLs this module reads better than a plain page fetch. */
export function isSpecialJobUrl(url: string): boolean {
  return !!linkedInJobId(url) || !!himalayasParts(url);
}

/**
 * Read a job description, going around walls. `hint` gives company/title when the URL does not carry them
 * (used for the employer-copy fallback). Returns null when every route failed; `tried` is filled either way.
 */
export async function readJob(url: string, deps: JdDeps, hint: { company?: string; title?: string } = {}, tried: string[] = []): Promise<JdResult | null> {
  const li = linkedInJobId(url);
  if (li) {
    const r = await readLinkedIn(url, li, deps, tried);
    if (r) return r;
    const p = linkedInSlugParts(url);
    return readEmployerCopy(url, hint.company || p.company, hint.title || p.title, deps, tried);
  }
  const hp = himalayasParts(url);
  if (hp) {
    const r = await readHimalayas(url, hp, deps, tried);
    if (r) return r;
  }
  const ag = aggregatorParts(url);
  const company = hint.company || ag?.company || hp?.company || "";
  const title = hint.title || ag?.title || "";
  return readEmployerCopy(url, company, title, deps, tried);
}

/** Markdown for a JdResult (what scrape returns). */
export function jdMarkdown(r: JdResult, maxChars: number): string {
  const head = [
    `title: ${r.title || "(untitled)"}`,
    r.company ? `company: ${r.company}` : "",
    r.location ? `location: ${r.location}` : "",
    r.pay ? `pay: ${r.pay}` : "",
    ...Object.entries(r.criteria).map(([k, v]) => `${k.toLowerCase()}: ${v}`),
    `url: ${r.url}`,
    r.employerUrl ? `employer_url: ${r.employerUrl}` : "",
    `read_via: ${r.via}`,
    r.text.length > maxChars ? `truncated: yes, JD is longer than this read; call again with maxTokens ${Math.min(8000, Math.ceil(r.text.length / 4) + 500)}` : "",
  ].filter(Boolean);
  const body = r.text.length > maxChars ? `${r.text.slice(0, maxChars)}…` : r.text;
  return `---\n${head.join("\n")}\n---\n\n${body}`;
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

function errMsg(e: unknown): string {
  return (e instanceof Error ? e.message : String(e)).slice(0, 60);
}
