import { fetchPage } from "./fetch-page";
import {
  collectLinks,
  extractMain,
  extractMetadata,
  keepOnlyTags,
  parseDocument,
  stripNoise,
} from "./html";
import { htmlToMarkdown, toOutline, toPlainText } from "./markdown";
import { estimateTokens, tokenStats, trimToTokens } from "./tokens";
import { stripLinkBoilerplate } from "./reader-clean";
import type { EmberFormat, PageMetadata, ScrapeRequest, ScrapeResult } from "./types";
import { assertPublicHost, assertPublicHttpUrl, stripTracking } from "./url-guard";
import { looksLikeSitemap, parseSitemap, sitemapMarkdown } from "./sitemap";
import { isSpecialJobUrl, isWalled, jdMarkdown, readJob, type JdDeps, type JdResult } from "./jd";

const DEFAULT_MAX_TOKENS = 2000;
const HARD_CAP = 8000;
const THIN_CHARS = 300;
const JINA_TIMEOUT_MS = 25_000;
const JINA_MAX_CHARS = 2_000_000;

function renderEnabled(): boolean {
  return (process.env.EMBER_RENDER ?? "jina").trim().toLowerCase() === "jina";
}

/** JS-rendering / PDF fallback via Jina Reader. Returns null on any failure. */
async function renderViaJina(
  target: string,
  format: EmberFormat,
  maxTokens: number,
): Promise<ScrapeResult | null> {
  try {
    const u = assertPublicHttpUrl(target);
    await assertPublicHost(u);
    const headers: Record<string, string> = {
      Accept: "text/markdown",
      "X-Return-Format": "markdown",
    };
    if (process.env.JINA_API_KEY) headers.Authorization = `Bearer ${process.env.JINA_API_KEY}`;
    const res = await fetch(`https://r.jina.ai/${u.toString()}`, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(JINA_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const raw = (await res.text()).slice(0, JINA_MAX_CHARS);
    const title = raw.match(/^Title:\s*(.+)$/m)?.[1]?.trim() ?? "";
    const marker = raw.indexOf("Markdown Content:");
    let body = stripLinkBoilerplate((marker >= 0 ? raw.slice(marker + "Markdown Content:".length) : raw).trim());
    if (!body) return null;
    const meta = { ...emptyMeta(), title, canonical: u.toString() };
    const fm = frontMatter(meta, u.toString());
    body = trimToTokens(body, Math.max(32, maxTokens - estimateTokens(fm)));
    const titled = `${fm}\n${body}`.trim();
    return {
      url: u.toString(),
      title: title || u.toString(),
      markdown: titled,
      text: toPlainText(body),
      links: [],
      metadata: meta,
      tokens: tokenStats(raw, titled),
      format,
    };
  } catch {
    return null;
  }
}

/** Deps for the job-description reader (LinkedIn guest, Himalayas API, employer copy). */
function jdDeps(): JdDeps {
  return {
    fetchText: async (u) => (await fetchPage(u, { timeoutMs: 12_000 })).body,
    fetchReader: async (u) => {
      if (!renderEnabled()) throw new Error("reader disabled");
      const headers: Record<string, string> = { Accept: "text/plain", "X-Return-Format": "markdown" };
      if (process.env.JINA_API_KEY) headers.Authorization = `Bearer ${process.env.JINA_API_KEY}`;
      return (await fetchPage(`https://r.jina.ai/${assertPublicHttpUrl(u).toString()}`, { timeoutMs: JINA_TIMEOUT_MS, maxBytes: 4_000_000, headers })).body;
    },
    companyJobs: async (company, keywords) => {
      const { findJobs } = await import("./jobs");
      const r = await findJobs({ sources: [{ type: "company", board: company }], include: keywords.length ? keywords : undefined, details: true, limit: 60 }, { budgetMs: 25_000 });
      return r.jobs.map((j) => ({ title: j.title, url: j.url, location: j.location, summary: j.summary }));
    },
  };
}

function jdResult(r: JdResult, format: EmberFormat, maxTokens: number): ScrapeResult {
  const markdown = jdMarkdown(r, maxTokens * 4);
  return {
    url: r.url,
    title: r.title || r.url,
    markdown,
    text: r.text,
    links: r.employerUrl ? [r.employerUrl] : [],
    metadata: { ...emptyMeta(), title: r.title, canonical: r.url },
    tokens: tokenStats(r.text, markdown),
    format,
  };
}

/** Last resort for a walled page: employer copy etc. Throws a clear "walled" error listing what was tried. */
async function aroundWall(url: string, req: ScrapeRequest, format: EmberFormat, maxTokens: number, tried: string[]): Promise<ScrapeResult> {
  const r = await readJob(url, jdDeps(), { company: req.company, title: req.title }, tried);
  if (r) return jdResult(r, format, maxTokens);
  throw Object.assign(
    new Error(`Page is behind a bot check or login wall. Tried: ${tried.join("; ")}. Pass company + title to look for the employer's own posting.`),
    { code: "walled" },
  );
}

function emptyMeta(): PageMetadata {
  return {
    title: "",
    description: "",
    language: "",
    canonical: "",
    ogTitle: "",
    ogImage: "",
    siteName: "",
    author: "",
    published: "",
    jsonLd: [],
  };
}

function pickFormat(req: ScrapeRequest): EmberFormat {
  if (req.format) return req.format;
  const formats = req.formats ?? [];
  if (formats.includes("outline")) return "outline";
  if (formats.includes("text")) return "text";
  if (formats.includes("compact")) return "compact";
  return "compact";
}

function frontMatter(meta: PageMetadata, url: string): string {
  const lines = [
    `title: ${meta.title || "(untitled)"}`,
    `url: ${url}`,
    meta.description ? `description: ${meta.description}` : "",
    meta.published ? `published: ${meta.published}` : "",
    meta.author ? `author: ${meta.author}` : "",
  ].filter(Boolean);
  return `---\n${lines.join("\n")}\n---\n`;
}

export async function scrapeUrl(req: ScrapeRequest): Promise<ScrapeResult> {
  const format = pickFormat(req);
  const maxTokens = Math.min(HARD_CAP, Math.max(64, req.maxTokens ?? DEFAULT_MAX_TOKENS));
  const renderOn = renderEnabled();
  // Job pages that a plain fetch reads badly (LinkedIn chrome, Himalayas Cloudflare): dedicated reader first.
  if (isSpecialJobUrl(req.url)) {
    const tried: string[] = [];
    const r = await readJob(req.url, jdDeps(), { company: req.company, title: req.title }, tried);
    if (r) return jdResult(r, format, maxTokens);
    throw Object.assign(new Error(`Could not read this job page. Tried: ${tried.join("; ")}`), { code: "walled" });
  }
  if (req.render && renderOn) {
    // Forced render: go straight to the reader (works on sites that block direct fetches).
    const rendered = await renderViaJina(req.url, format, maxTokens);
    if (rendered && !isWalled(rendered.markdown)) return rendered;
  }
  let fetched: Awaited<ReturnType<typeof fetchPage>>;
  try {
    fetched = await fetchPage(req.url, { allowPdf: renderOn });
  } catch (err) {
    // Blocked or flaky site (403/429/5xx): try the reader before giving up.
    const status = (err as { status?: number } | null)?.status;
    const code = (err as { code?: string } | null)?.code;
    // Blocked, flaky or slow site (403/429/5xx/timeout, e.g. AmbitionBox): try the reader before giving up.
    if (renderOn && !req.render && ((status && (status === 403 || status === 429 || status >= 500)) || code === "timeout")) {
      const rendered = await renderViaJina(req.url, format, maxTokens);
      if (rendered && !isWalled(rendered.markdown)) return rendered;
    }
    if (status === 403 || status === 429) return aroundWall(req.url, req, format, maxTokens, [`direct (${status})`, "reader"]);
    throw err;
  }
  const url = stripTracking(fetched.url);
  const html = fetched.body;
  const ct = fetched.contentType.toLowerCase();

  if (ct.includes("application/pdf") || (req.render && renderOn)) {
    const rendered = await renderViaJina(url, format, maxTokens);
    if (rendered) return rendered;
    if (ct.includes("application/pdf")) {
      throw Object.assign(new Error("Could not read PDF (render fallback failed)"), {
        code: "fetch_failed",
      });
    }
  }

  if (looksLikeSitemap(html)) {
    const markdown = trimToTokens(sitemapMarkdown(parseSitemap(html), url), maxTokens);
    return {
      url,
      title: "Sitemap",
      markdown,
      text: markdown,
      links: [],
      metadata: { ...emptyMeta(), canonical: url, title: "Sitemap" },
      tokens: tokenStats(html, markdown),
      format,
    };
  }

  if (
    ct.includes("application/json") ||
    ct.includes("text/plain") ||
    ct.includes("text/markdown") ||
    ct.includes("text/csv")
  ) {
    const body = html.trim();
    const markdown = trimToTokens(body, maxTokens);
    return {
      url,
      title: url,
      markdown,
      text: markdown,
      links: [],
      metadata: { ...emptyMeta(), canonical: url, title: url },
      tokens: tokenStats(html, markdown),
      format,
    };
  }

  const parsed = parseDocument(html, url);
  const meta = extractMetadata(parsed.document, url);
  const onlyMain = req.onlyMainContent !== false;
  const main = extractMain(parsed.document, onlyMain);
  stripNoise(main, req.excludeTags);
  if (req.includeTags?.length) keepOnlyTags(main, req.includeTags);

  const compact = format === "compact" || format === "outline" || format === "text";
  let markdown = htmlToMarkdown(main, compact);
  // Job boards that render the description with JS still ship it as schema.org JobPosting for Google Jobs.
  const posting = jobPostingMarkdown(meta.jsonLd);
  if (posting && !toPlainText(markdown).includes(posting.probe)) markdown = `${posting.markdown}\n\n${markdown}`;
  if (format === "outline") markdown = toOutline(markdown, meta.title, meta.description);
  if (format === "text") markdown = toPlainText(markdown);

  const walled = isWalled(`${meta.title}\n${toPlainText(markdown)}`);
  if (renderOn && !req.render && (walled || toPlainText(markdown).trim().length < THIN_CHARS)) {
    const rendered = await renderViaJina(url, format, maxTokens);
    if (rendered && !isWalled(rendered.markdown) && (walled || rendered.text.length > toPlainText(markdown).trim().length)) return rendered;
  }
  if (walled) return aroundWall(url, req, format, maxTokens, ["direct (walled)", "reader (walled)"]);

  const budget = Math.max(32, maxTokens - estimateTokens(frontMatter(meta, url)));
  markdown = trimToTokens(markdown, budget);
  const titled = `${frontMatter(meta, url)}\n${markdown}`.trim();
  const links = collectLinks(parsed.document.body ?? parsed.document.documentElement, url, 120);

  return {
    url,
    title: meta.title || url,
    markdown: titled,
    text: toPlainText(markdown),
    links,
    metadata: meta,
    tokens: tokenStats(html, titled),
    format,
  };
}

type Rec = Record<string, unknown>;

function findJobPosting(v: unknown, depth = 0): Rec | null {
  if (!v || typeof v !== "object" || depth > 4) return null;
  if (Array.isArray(v)) {
    for (const x of v) {
      const f = findJobPosting(x, depth + 1);
      if (f) return f;
    }
    return null;
  }
  const r = v as Rec;
  const t = r["@type"];
  if (t === "JobPosting" || (Array.isArray(t) && t.includes("JobPosting"))) return r;
  return findJobPosting(r["@graph"], depth + 1);
}

function str(v: unknown): string {
  if (typeof v === "string") return v.trim();
  if (typeof v === "number") return String(v);
  if (v && typeof v === "object" && !Array.isArray(v)) {
    const r = v as Rec;
    return str(r.name ?? r.value ?? "");
  }
  if (Array.isArray(v)) return v.map(str).filter(Boolean).join(", ");
  return "";
}

function placeText(v: unknown): string {
  const list = Array.isArray(v) ? v : v ? [v] : [];
  return list
    .map((p) => {
      const a = ((p as Rec)?.address ?? {}) as Rec;
      return [str(a.addressLocality), str(a.addressRegion), str(a.addressCountry)].filter(Boolean).join(", ");
    })
    .filter(Boolean)
    .join(" | ");
}

function salaryText(v: unknown): string {
  if (!v || typeof v !== "object") return str(v);
  const r = v as Rec;
  const val = (r.value ?? {}) as Rec;
  const min = str(val.minValue);
  const max = str(val.maxValue);
  const one = str(val.value);
  const range = min || max ? [min, max].filter(Boolean).join("-") : one;
  return range ? `${str(r.currency)} ${range}${val.unitText ? ` per ${str(val.unitText).toLowerCase()}` : ""}`.trim() : "";
}

/** schema.org JobPosting (JSON-LD) as markdown, plus a probe string to tell if the page text already has it. */
export function jobPostingMarkdown(jsonLd: unknown[]): { markdown: string; probe: string } | null {
  const jp = findJobPosting(jsonLd);
  if (!jp) return null;
  const desc = str(jp.description)
    .replace(/<\s*(br|\/p|\/li|\/h\d|\/div)\s*\/?>/gi, "\n")
    .replace(/<li[^>]*>/gi, "- ")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n+/g, "\n")
    .trim();
  if (!desc && !str(jp.title)) return null;
  const lines = [
    `## ${str(jp.title) || "Job posting"}`,
    str(jp.hiringOrganization) ? `Company: ${str(jp.hiringOrganization)}` : "",
    placeText(jp.jobLocation) ? `Location: ${placeText(jp.jobLocation)}` : "",
    str(jp.jobLocationType) ? `Location type: ${str(jp.jobLocationType)}` : "",
    str(jp.applicantLocationRequirements) ? `Applicants from: ${str(jp.applicantLocationRequirements)}` : "",
    str(jp.employmentType) ? `Employment: ${str(jp.employmentType)}` : "",
    salaryText(jp.baseSalary) ? `Pay: ${salaryText(jp.baseSalary)}` : "",
    str(jp.datePosted) ? `Posted: ${str(jp.datePosted)}` : "",
    str(jp.validThrough) ? `Closes: ${str(jp.validThrough)}` : "",
  ].filter(Boolean);
  return { markdown: `${lines.join("\n")}\n\n${desc}`.trim(), probe: desc.slice(0, 60) };
}
