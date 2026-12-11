import { createFileRoute } from "@tanstack/react-router";
import { renderServedPage, serveNext } from "@/lib/ember/gpt-sweep";
import { corsHeaders, errorToResponse, guardV1, preflight } from "@/lib/ember/http";

/**
 * One-link mode for ChatGPT (any plan): open /api/v1/gpt/next?key=... and it gets the next batch of new
 * jobs plus profile, rules and instructions as plain text. Each page links to the next round (&round=N),
 * so ChatGPT chains rounds on its own and keeps the keepers in one canvas for the user to paste to Claude.
 * Params: n (jobs per round, 10-80, default 60), rounds (1-12, default 8), round (current), dry=1 (no record).
 */
export const Route = createFileRoute("/api/v1/gpt/next")({
  server: {
    handlers: {
      OPTIONS: async () => preflight(),
      GET: async ({ request }) => {
        const denied = guardV1(request);
        if (denied) return denied;
        try {
          const u = new URL(request.url);
          const p = u.searchParams;
          const clamp = (v: string | null, lo: number, hi: number, d: number) => {
            const x = Number.parseInt(v ?? "", 10);
            return Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : d;
          };
          const n = clamp(p.get("n"), 10, 80, 60);
          const rounds = clamp(p.get("rounds"), 1, 12, 8);
          const round = clamp(p.get("round"), 1, rounds, 1);
          const dry = p.get("dry") === "1";
          // Slices already used in earlier rounds of this chain. Keeps rounds from repeating even when the
          // served-run store is unavailable (shared store down), since the rotation then can't see past rounds.
          const skip = new Set((p.get("skip") ?? "").split(",").map((x) => x.trim()).filter(Boolean).slice(0, 200));
          const t0 = Date.now();
          const served = await serveNext(n, dry, 99, skip);
          const next = new URL(u.toString());
          next.protocol = "https:";
          next.searchParams.set("round", String(round + 1));
          next.searchParams.delete("dry");
          const tried = [...skip, ...(served?.tried ?? [])];
          if (tried.length) next.searchParams.set("skip", [...new Set(tried)].join(","));
          const linkBase = `https://${u.host}/api/v1/gpt?key=${encodeURIComponent(p.get("key") ?? "KEY")}`;
          const page0 = renderServedPage(served, {
            nextUrl: next.toString(),
            round,
            rounds,
            dry,
            linkBase,
          });
          const page = dry ? `${page0}\n\nDEBUG (${Date.now() - t0}ms): ${served?.debug ?? ""}` : page0;
          return new Response(page, {
            status: 200,
            headers: corsHeaders({
              "Content-Type": "text/plain; charset=utf-8",
              "Cache-Control": "no-store, max-age=0",
              "X-Robots-Tag": "noindex",
            }),
          });
        } catch (err) {
          return errorToResponse(err);
        }
      },
    },
  },
});
