import { test } from "node:test";
import assert from "node:assert/strict";
import {
  aggregatorParts,
  cleanLinkedInReader,
  himalayasParts,
  isWalled,
  linkedInJobId,
  linkedInSlugParts,
  parseLinkedInJob,
  pickHimalayasJob,
  readJob,
  jdMarkdown,
  titleScore,
} from "./jd.ts";

const LI_HTML = `<section class="top-card-layout"><h2 class="top-card-layout__title font-sans">KYC Operations Analyst - Platform</h2>
<a class="topcard__org-name-link topcard__flavor--black-link" href="x">Wise</a>
<span class="topcard__flavor topcard__flavor--bullet">Singapore</span></section>
<div class="description__text"><section class="show-more-less-html"><div class="show-more-less-html__markup relative overflow-hidden">
<strong>Role</strong><br>You will do KYC reviews.<ul><li>1+ years in KYC or onboarding</li><li>SQL is a plus</li></ul>
</div><button class="show-more-less-html__button">Show more</button></section></div>
<ul class="description__job-criteria-list"><li class="description__job-criteria-item"><h3 class="description__job-criteria-subheader">Seniority level</h3>
<span class="description__job-criteria-text description__job-criteria-text--criteria">Entry level</span></li>
<li class="description__job-criteria-item"><h3 class="description__job-criteria-subheader">Employment type</h3>
<span class="description__job-criteria-text description__job-criteria-text--criteria">Full-time</span></li></ul>`;

test("linkedInJobId reads view slugs, bare ids and currentJobId", () => {
  assert.equal(linkedInJobId("https://sg.linkedin.com/jobs/view/kyc-operations-analyst-platform-at-wise-4491818955"), "4491818955");
  assert.equal(linkedInJobId("https://www.linkedin.com/jobs/view/4491818955/"), "4491818955");
  assert.equal(linkedInJobId("https://www.linkedin.com/jobs/search/?currentJobId=4491818955&geoId=1"), "4491818955");
  assert.equal(linkedInJobId("https://example.com/jobs/view/4491818955"), null);
});

test("linkedInSlugParts splits title and company", () => {
  assert.deepEqual(linkedInSlugParts("https://uk.linkedin.com/jobs/view/junior-business-analyst-at-experis-uk-4500652488"), {
    title: "junior business analyst",
    company: "experis uk",
  });
});

test("parseLinkedInJob reads title, company, criteria and the full description", () => {
  const r = parseLinkedInJob(LI_HTML)!;
  assert.equal(r.title, "KYC Operations Analyst - Platform");
  assert.equal(r.company, "Wise");
  assert.equal(r.location, "Singapore");
  assert.equal(r.criteria["Seniority level"], "Entry level");
  assert.equal(r.criteria["Employment type"], "Full-time");
  assert.match(r.text, /- 1\+ years in KYC/);
  assert.doesNotMatch(r.text, /Show more/);
  assert.equal(parseLinkedInJob("<html>authwall</html>"), null);
});

test("isWalled spots Cloudflare challenges and short login walls, not real pages", () => {
  assert.ok(isWalled("Just a moment...\nPerforming security verification"));
  assert.ok(isWalled("Sign in to view this job"));
  assert.ok(!isWalled(`Business Analyst. ${"Real job text. ".repeat(200)} Sign in to view more jobs`));
});

test("cleanLinkedInReader drops sign-in chrome", () => {
  const t = cleanLinkedInReader("Title: X\nMarkdown Content:\n[Sign in](https://www.linkedin.com/login)\n## About\nDo analysis.\n## Similar jobs\nOther");
  assert.equal(t, "## About\nDo analysis.");
});

test("himalayas parts + API pick by company slug and title", () => {
  const p = himalayasParts("https://himalayas.app/companies/inv/jobs/ai-qa-trainer-llm-evaluation")!;
  assert.deepEqual(p, { company: "inv", slug: "ai-qa-trainer-llm-evaluation" });
  const body = JSON.stringify({ jobs: [
    { title: "AI QA Trainer – LLM Evaluation", companySlug: "inv", description: "<p>Hi</p>" },
    { title: "AI QA Trainer – LLM Evaluation", companySlug: "other" },
  ] });
  assert.equal(pickHimalayasJob(body, p.company, p.slug)?.description, "<p>Hi</p>");
  assert.equal(pickHimalayasJob(body, "nobody", p.slug), null);
});

test("aggregatorParts reads Arbeitnow company/title", () => {
  assert.deepEqual(aggregatorParts("https://www.arbeitnow.co.uk/jobs/companies/trading212/graduate-transfer-operations-analyst-london-394157"), {
    company: "trading212",
    title: "graduate transfer operations analyst london",
  });
});

test("titleScore ignores location and level words", () => {
  assert.equal(titleScore("graduate transfer operations analyst london", "Transfer Operations Analyst"), 1);
  assert.ok(titleScore("Business Analyst", "Software Engineer") < 0.6);
});

test("readJob: LinkedIn guest fragment first", async () => {
  const seen: string[] = [];
  const r = await readJob("https://sg.linkedin.com/jobs/view/kyc-operations-analyst-platform-at-wise-4491818955", {
    fetchText: async (u) => { seen.push(u); return LI_HTML; },
    fetchReader: async () => { throw new Error("no"); },
  });
  assert.equal(r?.via, "linkedin-guest");
  assert.equal(seen[0], "https://www.linkedin.com/jobs-guest/jobs/api/jobPosting/4491818955");
});

test("readJob: walled aggregator -> employer copy", async () => {
  const tried: string[] = [];
  const r = await readJob(
    "https://www.arbeitnow.co.uk/jobs/companies/trading212/graduate-transfer-operations-analyst-london-394157",
    {
      fetchText: async (u) => {
        if (u.includes("greenhouse")) return `<html><nav>menu</nav><h1>Transfer Operations Analyst</h1><p>${"Graduates welcome. ".repeat(20)}</p></html>`;
        throw new Error("403");
      },
      fetchReader: async () => "Just a moment...",
      companyJobs: async () => [
        { title: "Software Engineer", url: "https://job-boards.greenhouse.io/t212/jobs/1", location: "London" },
        { title: "Transfer Operations Analyst", url: "https://job-boards.greenhouse.io/t212/jobs/2", location: "London" },
      ],
    },
    {},
    tried,
  );
  assert.equal(r?.via, "employer-copy");
  assert.equal(r?.employerUrl, "https://job-boards.greenhouse.io/t212/jobs/2");
  assert.match(r!.text, /Graduates welcome/);
  assert.doesNotMatch(r!.text, /menu/);
  assert.ok(tried.some((t) => t.includes('matched "Transfer Operations Analyst"')));
});

test("readJob: LinkedIn all routes walled -> employer copy from slug", async () => {
  const r = await readJob("https://uk.linkedin.com/jobs/view/junior-business-analyst-at-experis-uk-4500652488", {
    fetchText: async (u) => {
      if (u.includes("lever")) return `<p>${"Junior BA work. ".repeat(30)}</p>`;
      throw new Error("429");
    },
    fetchReader: async () => "Sign in to view",
    companyJobs: async (company) => (company === "experis uk" ? [{ title: "Junior Business Analyst", url: "https://jobs.lever.co/experis/1", location: "London" }] : []),
  });
  assert.equal(r?.via, "employer-copy");
});

test("readJob: walled employer page -> LinkedIn copy of the same role, before the company chain", async () => {
  const tried: string[] = [];
  let chainCalled = false;
  const r = await readJob(
    "https://careers.norstella.com/jobs/18446026-clinical-data-assurance-scientist-rwd-and-ai",
    {
      fetchText: async (u) => {
        if (u.includes("jobs-guest/jobs/api/jobPosting/4487233737"))
          return `<h2 class="top-card-layout__title">Clinical Data Assurance Scientist (RWD &amp; AI)</h2><a class="topcard__org-name-link">Norstella</a><div class="show-more-less-html__markup">${"Requires 4-8 years in RWD evidence generation. ".repeat(12)}</div>`;
        throw new Error("403");
      },
      fetchReader: async () => "Just a moment...",
      linkedinCopies: async () => [
        { title: "Clinical Data Assurance Scientist (RWD & AI)", url: "https://in.linkedin.com/jobs/view/clinical-data-assurance-scientist-rwd-ai-at-norstella-4487233737", location: "India" },
      ],
      companyJobs: async () => {
        chainCalled = true;
        return [];
      },
    },
    { company: "Norstella", title: "Clinical Data Assurance Scientist (RWD & AI)" },
    tried,
  );
  assert.equal(r?.via, "employer-copy (linkedin)");
  assert.match(r!.text, /4-8 years/);
  assert.equal(r?.url, "https://careers.norstella.com/jobs/18446026-clinical-data-assurance-scientist-rwd-and-ai");
  assert.equal(chainCalled, false);
  assert.ok(tried.some((t) => t.includes('linkedin-copy Norstella (1 jobs, matched')));
});

test("jdMarkdown flags a cut-off JD", () => {
  const md = jdMarkdown({ url: "u", title: "t", company: "c", location: "", criteria: {}, pay: null, text: "x".repeat(5000), via: "page", tried: [] }, 1000);
  assert.match(md, /truncated: yes/);
});
