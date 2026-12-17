/**
 * XML sitemaps (robots.txt "Sitemap:" lines). Job boards whose search pages are JS-only or disallowed for bots
 * (Welcome to the Jungle, Hiredly) still publish every posting URL in their sitemaps for search engines.
 */

export type SitemapEntry = { loc: string; lastmod: string | null };
export type Sitemap = { kind: "index" | "urlset"; entries: SitemapEntry[] };

function decode(x: string): string {
  return x
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .trim();
}

export function looksLikeSitemap(body: string): boolean {
  const head = body.slice(0, 2000);
  return /<(?:\w+:)?(urlset|sitemapindex)[\s>]/i.test(head);
}

export function parseSitemap(xml: string): Sitemap {
  const kind = /<(?:\w+:)?sitemapindex[\s>]/i.test(xml.slice(0, 4000)) ? "index" : "urlset";
  const tagName = kind === "index" ? "sitemap" : "url";
  const re = new RegExp(`<(?:\\w+:)?${tagName}[\\s>]([\\s\\S]*?)</(?:\\w+:)?${tagName}>`, "gi");
  const entries: SitemapEntry[] = [];
  for (const m of xml.matchAll(re)) {
    const block = m[1] ?? "";
    const loc = block.match(/<(?:\w+:)?loc>([\s\S]*?)<\/(?:\w+:)?loc>/i)?.[1];
    if (!loc) continue;
    const lastmod = block.match(/<(?:\w+:)?lastmod>([\s\S]*?)<\/(?:\w+:)?lastmod>/i)?.[1];
    entries.push({ loc: decode(loc), lastmod: lastmod ? decode(lastmod) : null });
  }
  return { kind, entries };
}

/** Markdown for scrape: one line per URL, newest first when lastmod is present. */
export function sitemapMarkdown(map: Sitemap, url: string): string {
  const sorted = [...map.entries].sort((a, b) => (b.lastmod ?? "").localeCompare(a.lastmod ?? ""));
  const lines = sorted.map((e) => `- ${e.loc}${e.lastmod ? ` (${e.lastmod})` : ""}`);
  return `---\ntitle: ${map.kind === "index" ? "Sitemap index" : "Sitemap"} (${map.entries.length} URLs)\nurl: ${url}\n---\n\n${lines.join("\n")}`;
}

function words(slug: string): string {
  return slug
    .replace(/[-_]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

export type SlugJob = { title: string; company: string; location: string };

/**
 * Title / company / location from a posting URL, for known boards; otherwise the last path segment as the title.
 * - Welcome to the Jungle: /<lang>/companies/<company>/jobs/<title>_<city>[_<CODE>_<id>]
 * - Hiredly: /jobs/jobs-<country>-<company>-job-<title>
 */
export function jobFromUrl(raw: string): SlugJob | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  const path = u.pathname.replace(/\/+$/, "");
  const host = u.hostname.replace(/^www\./, "");
  if (host === "welcometothejungle.com") {
    const m = path.match(/^\/[a-z]{2}\/companies\/([^/]+)\/jobs\/([^/]+)$/);
    if (!m) return null;
    const parts = decodeURIComponent(m[2]!).split("_");
    const title = words(parts[0] ?? "");
    const city = parts.length > 1 ? words(parts[1] ?? "") : "";
    return title ? { title, company: words(decodeURIComponent(m[1]!)), location: city } : null;
  }
  if (/(^|\.)hiredly\.com$/.test(host)) {
    const m = path.match(/^\/jobs\/jobs-([a-z]+)-(.+?)-job-(.+)$/);
    if (!m) return null;
    return { title: words(m[3]!), company: words(m[2]!), location: words(m[1]!) };
  }
  const last = decodeURIComponent(path.split("/").pop() ?? "").replace(/\.\w+$/, "");
  const title = words(last.replace(/[-_]?[0-9a-f]{8,}$/i, "").replace(/[-_]\d+$/, ""));
  return title ? { title, company: "", location: "" } : null;
}

/** Default posting-URL pattern for boards we know. */
export function defaultJobPattern(sitemapUrl: string): RegExp | null {
  let host = "";
  try {
    host = new URL(sitemapUrl).hostname.replace(/^www\./, "");
  } catch {
    return null;
  }
  if (host === "welcometothejungle.com") return /\/en\/companies\/[^/]+\/jobs\/[^/?#]+$/i;
  if (/(^|\.)hiredly\.com$/.test(host)) return /\/jobs\/jobs-[a-z]+-.+-job-.+/i;
  return null;
}
