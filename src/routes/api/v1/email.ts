import { createFileRoute } from "@tanstack/react-router";
import { defaultEmailFinderDeps, emailFinderStatus, findEmail, type ProviderId } from "@/lib/ember/email-finder";
import { asRecord, errorToResponse, fail, json, guardV1, preflight, readJson, strField } from "@/lib/ember/http";

const IDS: ProviderId[] = ["prospeo", "hunter", "tomba", "apollo"];

/** Email finder arm: LinkedIn profile (or name + company) -> confirmed work email, never a guess. */
export const Route = createFileRoute("/api/v1/email")({
  server: {
    handlers: {
      OPTIONS: async () => preflight(),
      /** Which providers have keys (counts only, no secrets). */
      GET: async ({ request }) => {
        const denied = guardV1(request);
        if (denied) return denied;
        return json({ success: true, data: { providers: emailFinderStatus(process.env) } });
      },
      POST: async ({ request }) => {
        const denied = guardV1(request);
        if (denied) return denied;
        try {
          const body = asRecord(await readJson(request));
          const linkedin = strField(body.linkedin);
          const name = strField(body.name);
          if (!linkedin && !name) return fail("linkedin (profile URL) or name + company is required", 400, "bad_request");
          const providers = Array.isArray(body.providers)
            ? body.providers.filter((p): p is ProviderId => IDS.includes(p as ProviderId))
            : undefined;
          const data = await findEmail(
            { linkedin, name, company: strField(body.company), domain: strField(body.domain), providers },
            defaultEmailFinderDeps(process.env),
          );
          return json({ success: true, data });
        } catch (err) {
          return errorToResponse(err);
        }
      },
    },
  },
});
