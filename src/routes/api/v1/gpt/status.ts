import { createFileRoute } from "@tanstack/react-router";
import { statusPage } from "@/lib/ember/sweep-links";
import { corsHeaders, guardV1, preflight } from "@/lib/ember/http";

/** Plain-text link for ChatGPT's one-link sweep (shared Claude/ChatGPT state). See sweep-links.ts. */
export const Route = createFileRoute("/api/v1/gpt/status")({
  server: {
    handlers: {
      OPTIONS: async () => preflight(),
      GET: async ({ request }) => {
        const denied = guardV1(request);
        if (denied) return denied;
        let text: string;
        try {
          text = await statusPage(new URL(request.url).searchParams);
        } catch (err) {
          text = `ERROR: ${String((err as Error)?.message ?? err).slice(0, 200)}. If this was a keeper, put it in the Unsaved keepers canvas.`;
        }
        return new Response(text, {
          status: 200,
          headers: corsHeaders({ "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store, max-age=0", "X-Robots-Tag": "noindex" }),
        });
      },
    },
  },
});
