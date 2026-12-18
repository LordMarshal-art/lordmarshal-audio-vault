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
    const reference = typeof body.reference === "string" ? body.reference.slice(0, 200) : "";
    if (!reference) return json({ error: "Missing payment reference" }, 400);

    const secret = Deno.env.get("PAYSTACK_SECRET_KEY");
    if (!secret) throw new Error("PAYSTACK_SECRET_KEY is not configured");
    const response = await fetch(
      `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
      { headers: { Authorization: `Bearer ${secret}` } },
    );
    const payment = await response.json();
    if (!response.ok || !payment.status || payment.data?.status !== "success") {
      return json({ verified: false, error: "Payment not successful" }, 402);
    }

    const { data: order, error: orderError } = await supabase
      .from("orders")
      .select("id,user_id,total_kobo,currency,status")
      .eq("paystack_reference", reference)
      .maybeSingle();
    if (orderError) throw orderError;
    if (!order || order.user_id !== userData.user.id) {
      return json({ verified: false, error: "Payment does not belong to this account" }, 403);
    }
    if (payment.data.currency !== "NGN" || Number(payment.data.amount) !== Number(order.total_kobo)) {
      return json({ verified: false, error: "Payment amount or currency mismatch" }, 409);
    }

    const { error: fulfillError } = await supabase.rpc("fulfill_paystack_order", {
      p_order_id: order.id,
      p_reference: reference,
    });
    if (fulfillError) throw fulfillError;
    return json({ verified: true, reference });
  } catch (error) {
    console.error(error);
    return json({ error: "Could not verify payment" }, 500);
  }
});

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "Content-Type": "application/json" },
  });
}
