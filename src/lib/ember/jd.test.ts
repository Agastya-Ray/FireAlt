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

test("cleanLinkedInReader starts at the job heading and drops sign-in forms", () => {
  const md = "Title: BA at X\nMarkdown Content:\nSkip to main contentLinkedIn\nClear text Clear text\n# Business Analyst\n#### X Dubai\n Email or phone\n Password\nShow\nor\nContinue with Google Continue with Google\nWe need a BA.\n Show more  Show less\nReferrals increase your chances of interviewing at X by 2x";
  assert.equal(cleanLinkedInReader(md), "# Business Analyst\n#### X Dubai\nWe need a BA.");
});

test("readJob: LinkedIn login page from the reader counts as walled", async () => {
  const tried: string[] = [];
  const r = await readJob("https://ae.linkedin.com/jobs/view/business-analyst-at-emirates-islamic-4491581359", {
    fetchText: async () => { throw new Error("429"); },
    noWait: true,
    fetchReader: async () => `Title: Log In or Sign Up\nMarkdown Content:\n# Welcome to your professional community\n${"Explore top LinkedIn content. ".repeat(80)}`,
  }, {}, tried);
  assert.equal(r, null);
  assert.ok(tried.includes("reader (walled)"));
});
