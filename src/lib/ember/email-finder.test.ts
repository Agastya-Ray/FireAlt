import { test } from "node:test";
import assert from "node:assert/strict";
import { bareDomain, findEmail, linkedinHandle, parseKeys, type Fetcher } from "./email-finder.ts";

test("linkedinHandle parses profile links and bare handles", () => {
  assert.equal(linkedinHandle("https://in.linkedin.com/in/Jane-Doe-12ab/?trk=x"), "jane-doe-12ab");
  assert.equal(linkedinHandle("linkedin.com/in/r%C3%A9mi-l"), "rémi-l");
  assert.equal(linkedinHandle("jane-doe"), "jane-doe");
  assert.equal(linkedinHandle("https://www.linkedin.com/company/acme"), null);
  assert.equal(linkedinHandle("acme.com"), null);
});

test("bareDomain", () => {
  assert.equal(bareDomain("https://www.Acme.io/careers"), "acme.io");
  assert.equal(bareDomain("acme"), null);
});

test("parseKeys: multi-key lists and tomba pairs", () => {
  const k = parseKeys({ HUNTER_API_KEY: "a, b", TOMBA_KEY: "tk", TOMBA_SECRET: "ts", PROSPEO_API_KEY: "" });
  assert.deepEqual(k.hunter, ["a", "b"]);
  assert.deepEqual(k.tomba, ["tk:ts"]);
  assert.deepEqual(k.prospeo, []);
});

type Call = { url: string; init?: Parameters<Fetcher>[1] };
function mock(routes: Array<(c: Call) => { status: number; data: unknown } | undefined>) {
  const calls: Call[] = [];
  const fetchJson: Fetcher = async (url, init) => {
    const c = { url, init };
    calls.push(c);
    for (const r of routes) {
      const out = r(c);
      if (out) return out;
    }
    return { status: 500, data: { message: "unmocked" } };
  };
  return { calls, fetchJson };
}

test("prospeo verified hit stops the waterfall", async () => {
  const m = mock([
    (c) =>
      c.url.includes("prospeo")
        ? { status: 200, data: { error: false, person: { full_name: "Jane Doe", email: { status: "VERIFIED", revealed: true, email: "Jane@Acme.io" } }, company: { name: "Acme" } } }
        : undefined,
  ]);
  const r = await findEmail({ linkedin: "https://linkedin.com/in/jane-doe" }, { fetchJson: m.fetchJson, keys: { prospeo: ["p"], hunter: ["h"] } });
  assert.equal(r.email, "jane@acme.io");
  assert.equal(r.confirmed, true);
  assert.match(r.confirmed_by!, /prospeo/);
  assert.equal(m.calls.length, 1);
  const body = JSON.parse(m.calls[0]!.init!.body!);
  assert.equal(body.only_verified_email, true);
  assert.equal(body.data.linkedin_url, "https://www.linkedin.com/in/jane-doe");
  assert.equal(JSON.stringify(body).includes("mobile"), false);
});

test("out of credits on first key rotates to the second key, then to next provider", async () => {
  const m = mock([
    (c) => (c.url.includes("prospeo") ? { status: 400, data: { error: true, error_code: "INSUFFICIENT_CREDITS" } } : undefined),
    (c) =>
      c.url.includes("email-finder") && c.url.includes("api_key=h1")
        ? { status: 429, data: { errors: [{ id: "too_many_requests" }] } }
        : undefined,
    (c) =>
      c.url.includes("email-finder") && c.url.includes("api_key=h2")
        ? { status: 200, data: { data: { email: "jd@acme.io", score: 97, verification: { status: "valid" }, first_name: "Jane", last_name: "Doe" } } }
        : undefined,
  ]);
  const r = await findEmail({ linkedin: "jane-doe" }, { fetchJson: m.fetchJson, keys: { prospeo: ["p"], hunter: ["h1", "h2"] } });
  assert.equal(r.email, "jd@acme.io");
  assert.deepEqual(
    r.attempts.map((a) => `${a.provider}:${a.outcome}`),
    ["prospeo:out_of_credits", "hunter:out_of_credits", "hunter:found"],
  );
  assert.ok(m.calls[1]!.url.includes("linkedin_handle=jane-doe"));
});

test("catch-all address is never returned as email", async () => {
  const m = mock([
    (c) =>
      c.url.includes("email-finder")
        ? { status: 200, data: { data: { email: "jane@bigco.com", score: 80, accept_all: true, verification: { status: "accept_all" } } } }
        : undefined,
    (c) => (c.url.includes("tomba") ? { status: 200, data: { data: { email: null } } } : undefined),
  ]);
  const r = await findEmail({ linkedin: "jane" }, { fetchJson: m.fetchJson, keys: { hunter: ["h"], tomba: ["k:s"] } });
  assert.equal(r.email, null);
  assert.equal(r.confirmed, false);
  assert.equal(r.unconfirmed[0]!.email, "jane@bigco.com");
  assert.equal(r.unconfirmed[0]!.status, "catch_all");
  assert.match(r.notes.join(" "), /Not guessing/);
});

test("unknown status from apollo gets a Hunter verifier second opinion", async () => {
  const m = mock([
    (c) => (c.url.includes("email-finder") ? { status: 404, data: { errors: [{ id: "not_found" }] } } : undefined),
    (c) => (c.url.includes("apollo") ? { status: 200, data: { person: { email: "jane@acme.io", email_status: "guessed", name: "Jane" } } } : undefined),
    (c) => (c.url.includes("email-verifier") ? { status: 200, data: { data: { status: "valid" } } } : undefined),
  ]);
  const r = await findEmail({ linkedin: "jane" }, { fetchJson: m.fetchJson, keys: { hunter: ["h"], apollo: ["a"] } });
  assert.equal(r.email, "jane@acme.io");
  assert.match(r.confirmed_by!, /hunter-verifier valid/);
});

test("name + company without LinkedIn: tomba skipped, hunter used with domain", async () => {
  const m = mock([
    (c) =>
      c.url.includes("email-finder") && c.url.includes("domain=acme.io") && c.url.includes("first_name=Jane")
        ? { status: 200, data: { data: { email: "jane.doe@acme.io", verification: { status: "valid" } } } }
        : undefined,
  ]);
  const r = await findEmail({ name: "Jane Doe", domain: "https://acme.io" }, { fetchJson: m.fetchJson, keys: { tomba: ["k:s"], hunter: ["h"] } });
  assert.equal(r.email, "jane.doe@acme.io");
  assert.equal(m.calls.length, 1);
});

test("no input and no keys give clear notes", async () => {
  const none = await findEmail({}, { fetchJson: async () => ({ status: 500, data: null }), keys: {} });
  assert.match(none.notes.join(" "), /LinkedIn profile link/);
  const nokeys = await findEmail({ linkedin: "jane" }, { fetchJson: async () => ({ status: 500, data: null }), keys: {} });
  assert.match(nokeys.notes.join(" "), /last route .* not set up/);
});

test("tomba needs a LinkedIn link and is skipped without one", async () => {
  const m = mock([]);
  const r = await findEmail({ name: "Jane Doe", company: "Acme" }, { fetchJson: m.fetchJson, keys: { tomba: ["k:s"] } });
  assert.equal(r.attempts.find((a) => a.provider === "tomba")!.outcome, "skipped");
  assert.equal(m.calls.length, 0);
  assert.equal(r.email, null);
});

test("free public stage: published address confirms and no API credit is spent", async () => {
  const m = mock([]);
  const r = await findEmail(
    { linkedin: "jane-doe" },
    {
      fetchJson: m.fetchJson,
      keys: { prospeo: ["p"] },
      publicLookup: async () => ({
        name: "Jane Doe",
        company: "Acme",
        domain: "acme.io",
        hits: [{ email: "jane.doe@acme.io", source: "https://github.com/acme/x (commits)", how: "published" }],
        patternOnly: [],
        notes: [],
      }),
    },
  );
  assert.equal(r.email, "jane.doe@acme.io");
  assert.match(r.confirmed_by!, /public \(published: https:\/\/github.com/);
  assert.equal(m.calls.length, 0);
});

test("pattern-only public address stays unconfirmed; API providers get the found name + domain", async () => {
  const m = mock([
    (c) => (c.url.includes("email-finder") ? { status: 404, data: {} } : undefined),
    (c) => (c.url.includes("email-verifier") ? { status: 200, data: { data: { status: "accept_all", accept_all: true } } } : undefined),
  ]);
  const r = await findEmail(
    { name: "Jane Doe", company: "Acme" },
    {
      fetchJson: m.fetchJson,
      keys: { hunter: ["h"] },
      publicLookup: async () => ({ domain: "acme.io", hits: [], patternOnly: [{ email: "jdoe@acme.io", source: "pattern", how: "built from company email pattern (not proof)" }], notes: [] }),
    },
  );
  assert.equal(r.email, null);
  assert.ok(m.calls[0]!.url.includes("domain=acme.io"));
  assert.equal(r.unconfirmed[0]!.email, "jdoe@acme.io");
  assert.equal(r.unconfirmed[0]!.status, "catch_all");
});
