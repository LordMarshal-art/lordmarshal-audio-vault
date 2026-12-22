import { createClient } from "npm:@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  try {
    const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
    if (!token) return json({ error: "Authentication required" }, 401);
    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    );
    const { data: userData, error: userError } = await supabase.auth.getUser(token);
    if (userError || !userData.user) return json({ error: "Authentication required" }, 401);

    const body = await req.json();
    const entitlementId = typeof body.entitlement_id === "string" ? body.entitlement_id : "";
    if (!entitlementId) return json({ error: "Missing entitlement" }, 400);

    const { data: claimed, error: claimError } = await supabase.rpc(
      "claim_download_entitlement",
      {
        p_entitlement_id: entitlementId,
        p_user_id: userData.user.id,
      },
    );
    if (claimError) throw claimError;
    const file = claimed?.[0];
    if (file?.download_bucket !== "485-downloads" || !file.download_path) {
      return json({ error: "Download unavailable" }, 404);
    }

    const { data, error } = await supabase.storage
      .from(file.download_bucket)
      .createSignedUrl(file.download_path, 900);
    if (error || !data?.signedUrl) throw error ?? new Error("Could not sign download");

    return json({ signed_url: data.signedUrl, expires_in: 900 });
  } catch (error) {
    console.error(error);
    return json({ error: "Download unavailable" }, 403);
  }
});

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "Content-Type": "application/json" },
  });
}
