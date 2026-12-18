import { createClient } from "npm:@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  try {
    const auth = req.headers.get("Authorization") ?? "";
    const token = auth.replace(/^Bearer\s+/i, "");
    if (!token) return json({ error: "Authentication required" }, 401);

    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    );
    const { data: userData, error: userError } = await supabase.auth.getUser(token);
    if (userError || !userData.user) return json({ error: "Authentication required" }, 401);

    const body = await req.json();
    const items = Array.isArray(body.items) ? body.items.slice(0, 50) : [];
    const idempotencyKey = typeof body.idempotency_key === "string" ? body.idempotency_key.slice(0, 100) : "";
    if (!items.length || items.length > 50 || !idempotencyKey) {
      return json({ error: "Invalid checkout request" }, 400);
    }

    const { data: existing } = await supabase
      .from("orders")
      .select("id,paystack_reference,paystack_authorization_url,total_kobo,status")
      .eq("idempotency_key", idempotencyKey)
      .eq("user_id", userData.user.id)
      .maybeSingle();

    if (existing?.paystack_authorization_url && existing.status !== "paid") {
      return json({ authorization_url: existing.paystack_authorization_url });
    }
    if (existing?.status === "paid") {
      return json({ error: "This checkout has already been fulfilled" }, 409);
    }

    const productIds = [...new Set(items.map((item: any) => item.product_id).filter(Boolean))];
    const licenseIds = [...new Set(items.map((item: any) => item.license_id).filter(Boolean))];
    if (!productIds.length || licenseIds.length > items.length) {
      return json({ error: "Invalid cart items" }, 400);
    }

    const { data: products, error: productError } = await supabase
      .from("products")
      .select("id,title,price_kobo,status")
      .in("id", productIds)
      .eq("status", "approved");
    if (productError) throw productError;
    const productMap = new Map((products ?? []).map((p: any) => [p.id, p]));

    const { data: licenses, error: licenseError } = await supabase
      .from("product_licenses")
      .select("id,product_id,price_kobo,is_active,max_sales,sold_count")
      .in("id", licenseIds);
    if (licenseError) throw licenseError;
    const licenseMap = new Map((licenses ?? []).map((l: any) => [l.id, l]));

    let totalKobo = 0;
    const orderItems: any[] = [];
    for (const item of items) {
      const product = productMap.get(item.product_id);
      if (!product) return json({ error: "A product is unavailable" }, 409);

      let priceKobo = Number(product.price_kobo ?? 0);
      let licenseId = null;
      if (item.license_id) {
        const license = licenseMap.get(item.license_id);
        if (!license || license.product_id !== product.id || !license.is_active) {
          return json({ error: "A selected license is unavailable" }, 409);
        }
        if (license.max_sales !== null && license.sold_count >= license.max_sales) {
          return json({ error: "A selected license is sold out" }, 409);
        }
        priceKobo = Number(license.price_kobo);
        licenseId = license.id;
      }
      if (!Number.isSafeInteger(priceKobo) || priceKobo <= 0) {
        return json({ error: "Invalid product price" }, 409);
      }
      totalKobo += priceKobo;
      orderItems.push({
        product_id: product.id,
        license_id: licenseId,
        product_title: product.title,
        unit_price_kobo: priceKobo,
      });
    }

    const reference = `LM485_${crypto.randomUUID().replace(/-/g, "")}`;
    const { data: order, error: orderError } = await supabase
      .from("orders")
      .insert({
        user_id: userData.user.id,
        status: "pending",
        currency: "NGN",
        total_kobo: totalKobo,
        paystack_reference: reference,
        idempotency_key: idempotencyKey,
      })
      .select("id")
      .single();
    if (orderError) throw orderError;

    const { error: itemsError } = await supabase
      .from("order_items")
      .insert(orderItems.map((item) => ({ ...item, order_id: order.id })));
    if (itemsError) throw itemsError;

    const secret = Deno.env.get("PAYSTACK_SECRET_KEY");
    if (!secret) throw new Error("PAYSTACK_SECRET_KEY is not configured");
    const paystack = await fetch("https://api.paystack.co/transaction/initialize", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${secret}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        email: userData.user.email,
        amount: totalKobo,
        currency: "NGN",
        reference,
        callback_url: Deno.env.get("PAYSTACK_CALLBACK_URL"),
        metadata: {
          order_id: order.id,
          user_id: userData.user.id,
        },
      }),
    });
    const paystackBody = await paystack.json();
    if (!paystack.ok || !paystackBody.status || !paystackBody.data?.authorization_url) {
      throw new Error(paystackBody.message || "Paystack initialization failed");
    }

    await supabase
      .from("orders")
      .update({ paystack_authorization_url: paystackBody.data.authorization_url })
      .eq("id", order.id);

    return json({ authorization_url: paystackBody.data.authorization_url });
  } catch (error) {
    console.error(error);
    return json({ error: "Could not start checkout" }, 500);
  }
});

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...cors, "Content-Type": "application/json" },
  });
}
