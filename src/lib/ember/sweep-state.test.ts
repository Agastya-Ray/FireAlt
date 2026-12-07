import { test } from "node:test";
import assert from "node:assert/strict";
import { checkJobs, jobKeys, queryKey, urlKey } from "./sweep-state.ts";

test("jobKeys covers url, company+title and slug", () => {
  const k = jobKeys("Acme Pvt Ltd", "Business Analyst", "https://www.jobs.acme.com/123?utm=x");
  assert.equal(k[0], "u:jobs.acme.com/123");
  assert.ok(k.some((x) => x.startsWith("d:acme|")));
  assert.ok(k.some((x) => x === "s:acme-pvt-ltd-business-analyst"));
  assert.deepEqual(jobKeys("", "", "not a url"), []);
  assert.equal(urlKey("HTTPS://X.com/a/"), "x.com/a");
});

test("queryKey normalises the same search", () => {
  assert.equal(queryKey('  Remote  "Product Analyst" India '), queryKey('remote "product analyst" india'));
});

test("checkJobs maps rows back and never serves key-less jobs", async () => {
  process.env.SWEEP_DB_URL = "https://db.test";
  process.env.SWEEP_DB_ANON = "anon";
  process.env.SWEEP_DB_SECRET = "s3";
  let sent: { p_secret?: string; p_items?: { i: number }[] } = {};
  const fake = (async (_url: string, init: { body: string }) => {
    sent = JSON.parse(init.body);
    return new Response(JSON.stringify([
      { o_i: 0, o_seen: true, o_origin: "claude-A", o_status: "lead", o_at: "2026-12-01T00:00:00Z" },
      { o_i: 1, o_seen: false, o_origin: null, o_status: null, o_at: null },
      { o_i: 2, o_seen: false, o_origin: null, o_status: null, o_at: null },
    ]));
  }) as unknown as typeof fetch;
  const orig = globalThis.fetch;
  globalThis.fetch = fake;
  try {
    const r = await checkJobs("chatgpt", "r1", [
      { company: "A", role: "BA", url: "https://a.com/1" },
      { company: "B", role: "PA", url: "https://b.com/2" },
      { url: "" },
    ]);
    assert.equal(sent.p_secret, "s3");
    assert.equal(r[0].seen, true);
    assert.equal(r[0].by, "claude-A");
    assert.equal(r[1].seen, false);
    assert.equal(r[2].seen, true);
  } finally {
    globalThis.fetch = orig;
  }
});
