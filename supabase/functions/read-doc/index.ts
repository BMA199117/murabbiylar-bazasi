// Reads passport / document images with Claude and returns JSON.
// Needs secret ANTHROPIC_API_KEY. Only signed-in admins of the app may call it.
import Anthropic from "npm:@anthropic-ai/sdk";
import { createClient } from "npm:@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  try {
    const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
      global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } },
    });
    const { data: role } = await sb.rpc("my_role");
    if (role !== "admin") return json({ error: "forbidden" }, 403);

    const key = Deno.env.get("ANTHROPIC_API_KEY");
    const body = await req.json();
    if (body.ping) return json({ ok: !!key });
    if (!key) return json({ error: "no_key" }, 503);

    const images: { media_type: string; data: string }[] = body.images ?? [];
    if (!body.prompt || images.length > 12) return json({ error: "bad_request" }, 400);

    const client = new Anthropic({ apiKey: key });
    const content: Anthropic.Beta.BetaContentBlockParam[] = images.map((im) => ({
      type: "image",
      source: { type: "base64", media_type: im.media_type as "image/jpeg", data: im.data },
    }));
    content.push({ type: "text", text: String(body.prompt) });

    const msg = await client.beta.messages.create({
      model: "claude-opus-5-5",
      max_tokens: 4000,
      output_config: { effort: "low" },
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      messages: [{ role: "user", content }],
    } as any);

    if (msg.stop_reason === "refusal") return json({ error: "refused" }, 422);
    const text = msg.content.filter((b: any) => b.type === "text").map((b: any) => b.text).join("");
    const m = text.match(/\{[\s\S]*\}/);
    if (!m) return json({ error: "no_json", text }, 422);
    return json({ result: JSON.parse(m[0]) });
  } catch (e) {
    return json({ error: String((e as Error)?.message ?? e) }, 500);
  }
});
