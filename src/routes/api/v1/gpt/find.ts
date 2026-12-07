import { createFileRoute } from "@tanstack/react-router";
import { findPage } from "@/lib/ember/sweep-links";
import { corsHeaders, guardV1, preflight } from "@/lib/ember/http";

/** Plain-text link for ChatGPT's one-link sweep (shared Claude/ChatGPT state). See sweep-links.ts. */
export const Route = createFileRoute("/api/v1/gpt/find")({
  server: {
    handlers: {
      OPTIONS: async () => preflight(),
      GET: async ({ request }) => {
        const denied = guardV1(request);
        if (denied) return denied;
        let text: string;
        try {
          const u = new URL(request.url);
          text = await findPage(u.searchParams, `https://${u.host}/api/v1/gpt?key=${encodeURIComponent(u.searchParams.get("key") ?? "KEY")}`);
        } catch (err) {
          text = `ERROR: ${String((err as Error)?.message ?? err).slice(0, 200)}. Skip this search and go on with the next FIND link.`;
        }
        return new Response(text, {
          status: 200,
          headers: corsHeaders({ "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store, max-age=0", "X-Robots-Tag": "noindex" }),
        });
      },
    },
  },
});
