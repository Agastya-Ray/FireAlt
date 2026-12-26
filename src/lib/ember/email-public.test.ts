import { test } from "node:test";
import assert from "node:assert/strict";
import { localMatchesName, parseLinkedinTitle, publicLookup } from "./email-public.ts";

test("parseLinkedinTitle", () => {
  assert.deepEqual(parseLinkedinTitle("Jane Doe - Talent Partner - Acme | LinkedIn"), { name: "Jane Doe", headline: "Talent Partner", company: "Acme" });
  assert.equal(parseLinkedinTitle("Rahul Verma – Recruiter at Kpler | LinkedIn").company, "Kpler");
  assert.deepEqual(parseLinkedinTitle("Jobs | LinkedIn"), {});
});

test("localMatchesName", () => {
  for (const l of ["jane.doe", "janedoe", "jdoe", "janed", "doe.jane", "doej", "jane_doe"]) assert.equal(localMatchesName(l, "Jane Doe"), true, l);
  for (const l of ["jane", "careers", "jsmith", "john.doe"]) assert.equal(localMatchesName(l, "Jane Doe"), false, l);
  assert.equal(localMatchesName("jose.nunez", "José Núñez"), true);
});

test("publicLookup: name from LinkedIn listing, address from GitHub commits, pattern kept apart", async () => {
  const r = await publicLookup(
    { handle: "jane-doe-1", domain: null },
    {
      search: async (q) =>
        q.includes("linkedin.com/in/")
          ? [{ title: "Jane Doe - Engineer - Acme | LinkedIn", url: "https://in.linkedin.com/in/jane-doe-1", snippet: "" }]
          : [],
      contacts: async (company) => {
        assert.equal(company, "Acme");
        return {
          domain: "acme.io",
          contacts: [
            { email: "jane.doe@acme.io", kind: "person", confidence: "published", name: "Jane Doe", evidence: "https://github.com/acme/app (commits)" },
            { email: "j.doe@acme.io", kind: "person", confidence: "likely", evidence: "pattern" },
            { email: "careers@acme.io", kind: "hiring", confidence: "published", evidence: "https://acme.io/careers" },
          ],
        };
      },
    },
  );
  assert.equal(r.name, "Jane Doe");
  assert.deepEqual(r.hits.map((h) => h.email), ["jane.doe@acme.io"]);
  assert.deepEqual(r.patternOnly.map((h) => h.email), ["j.doe@acme.io"]); // built from pattern: never a hit
});

test("publicLookup: web search finds the person's own printed address", async () => {
  const r = await publicLookup(
    { handle: null, name: "Jane Doe", company: "Acme", domain: "acme.io" },
    {
      search: async () => [{ title: "Talk", url: "https://conf.org/speakers", snippet: "Jane Doe (jdoe@acme.io) and bob@acme.io" }],
      contacts: async () => ({ domain: "acme.io", contacts: [] }),
    },
  );
  assert.deepEqual(r.hits, [{ email: "jdoe@acme.io", source: "https://conf.org/speakers", how: "published (web page)" }]);
});

test("own finder: builds from learned format, confirms only with proof", async () => {
  const tried: string[] = [];
  const base = {
    search: async () => [],
    applyPattern: (p: string, n: string) => {
      const [f, l] = n.toLowerCase().split(" ") as [string, string];
      return p === "{first}.{last}" ? `${f}.${l}` : p === "{f}{last}" ? `${f[0]}${l}` : p === "{first}" ? f : `${f}${l}`;
    },
    contacts: async () => ({ domain: "acme.io", pattern: "{f}{last}", mx: true, contacts: [] }),
  };
  const proved = await publicLookup(
    { handle: null, name: "Jane Doe", company: "Acme", domain: null },
    { ...base, evidence: async (e) => (tried.push(e), e === "jane.doe@acme.io" ? { source: "gravatar.com", how: "verified: gravatar" } : null) },
  );
  assert.equal(tried[0], "jdoe@acme.io"); // learned format first
  assert.deepEqual(proved.hits.map((h) => h.email), ["jane.doe@acme.io"]);
  assert.equal(proved.patternOnly.length, 0);

  const none = await publicLookup({ handle: null, name: "Jane Doe", company: "Acme", domain: null }, { ...base, evidence: async () => null });
  assert.equal(none.hits.length, 0);
  assert.deepEqual(none.patternOnly.map((h) => h.email), ["jdoe@acme.io"]);
});

test("nameFromSlug", async () => {
  const { nameFromSlug } = await import("./email-public.ts");
  assert.equal(nameFromSlug("santhana-amuthan-84ab2323"), "Santhana Amuthan");
  assert.equal(nameFromSlug("jacobfoster1"), null);
  assert.equal(nameFromSlug("shiv-singh0607"), null);
});
