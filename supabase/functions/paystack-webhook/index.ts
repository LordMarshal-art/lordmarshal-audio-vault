import { createClient } from "npm:@supabase/supabase-js@2";

Deno.serve(async (req) => {
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  try {
    const rawBody = await req.text();
    const secret = Deno.env.get("PAYSTACK_SECRET_KEY");
    if (!secret) throw new Error("PAYSTACK_SECRET_KEY is not configured");

    const signature = req.headers.get("x-paystack-signature") ?? "";
    const expected = await hmacSha512(secret, rawBody);
    if (!safeHexEqual(signature, expected)) return json({ error: "Invalid signature" }, 401);

    let event: any;
    try {
      event = JSON.parse(rawBody);
    } catch {
      return json({ error: "Malformed JSON" }, 400);
    }

    const eventId = deriveEventId(event);
    if (!eventId) return json({ error: "Missing event identifier" }, 400);

    const supabase = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    );

    const { error: insertError } = await supabase.from("webhook_events").insert({
      provider: "paystack",
      event_id: eventId,
      event_type: typeof event?.event === "string" ? event.event : null,
      payload: event,
    });
    if (insertError) {
      if (insertError.code === "23505") return json({ ok: true, duplicate: true });
      throw insertError;
    }

    if (event.event === "charge.success") {
      const reference = typeof event?.data?.reference === "string" ? event.data.reference : "";
      if (reference) {
        const { data: order, error: orderError } = await supabase
          .from("orders")
          .select("id,status,total_kobo,currency")
          .eq("paystack_reference", reference)
          .maybeSingle();
        if (orderError) throw orderError;
        if (order) {
          if (
            event?.data?.currency !== order.currency ||
            Number(event?.data?.amount) !== Number(order.total_kobo)
          ) {
            throw new Error("Webhook amount or currency mismatch");
          }
          const { error: fulfillError } = await supabase.rpc("fulfill_paystack_order", {
            p_order_id: order.id,
            p_reference: reference,
          });
          if (fulfillError) throw fulfillError;
        }
      }
    } else if (
      typeof event?.event === "string"
      && (event.event.startsWith("subscription.") || event.event === "invoice.payment_failed" || event.event === "invoice.success")
    ) {
      const subscriptionCode =
        typeof event?.data?.subscription?.subscription_code === "string"
          ? event.data.subscription.subscription_code
          : typeof event?.data?.subscription_code === "string"
            ? event.data.subscription_code
            : "";
      const vendorId =
        typeof event?.data?.metadata?.vendor_id === "string"
          ? event.data.metadata.vendor_id
          : typeof event?.data?.subscription?.metadata?.vendor_id === "string"
            ? event.data.subscription.metadata.vendor_id
            : "";

      let status: "active" | "past_due" | "cancelled" | null = null;
      if (["subscription.create", "subscription.enable", "invoice.success"].includes(event.event)) status = "active";
      if (event.event === "invoice.payment_failed") status = "past_due";
      if (["subscription.disable", "subscription.not_renew", "subscription.expired"].includes(event.event)) {
        status = event.event === "subscription.expired" ? "past_due" : "cancelled";
      }

      if (status && subscriptionCode) {
        const current = await supabase
          .from("vendor_subscriptions")
          .select("id,vendor_id")
          .eq("paystack_subscription_code", subscriptionCode)
          .maybeSingle();
        if (current.error) throw current.error;

        const targetVendorId = current.data?.vendor_id || vendorId;
        if (targetVendorId) {
          const { error: subscriptionError } = await supabase
            .from("vendor_subscriptions")
            .upsert({
              id: current.data?.id,
              vendor_id: targetVendorId,
              paystack_subscription_code: subscriptionCode,
              paystack_customer_code:
                typeof event?.data?.customer?.customer_code === "string"
                  ? event.data.customer.customer_code
                  : typeof event?.data?.subscription?.customer?.customer_code === "string"
                    ? event.data.subscription.customer.customer_code
                  : undefined,
              status,
              cancelled_at: status === "cancelled" ? new Date().toISOString() : null,
              updated_at: new Date().toISOString(),
            }, { onConflict: "paystack_subscription_code" });
          if (subscriptionError) throw subscriptionError;
        }
      }
    } else if (typeof event?.event === "string" && event.event.startsWith("charge.")) {
      // Failed/pending charge lifecycle events are retained in webhook_events.
    }

    await supabase
      .from("webhook_events")
      .update({ processed_at: new Date().toISOString() })
      .eq("provider", "paystack")
      .eq("event_id", eventId);

    return json({ ok: true });
  } catch (error) {
    console.error(error);
    return json({ error: "Webhook processing failed" }, 500);
  }
});

async function hmacSha512(secret: string, payload: string) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-512" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload));
  return [...new Uint8Array(signature)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

function deriveEventId(event: any): string {
  const eventType = typeof event?.event === "string" ? event.event : "unknown";
  const explicitId = event?.id ?? event?.data?.id;
  if (explicitId !== undefined && explicitId !== null && String(explicitId)) {
    return String(explicitId);
  }

  const subscriptionCode =
    event?.data?.subscription?.subscription_code ??
    event?.data?.subscription_code;
  if (typeof subscriptionCode === "string" && subscriptionCode) {
    return `${eventType}:subscription:${subscriptionCode}`;
  }

  const reference = event?.data?.reference;
  if (typeof reference === "string" && reference) {
    return `${eventType}:reference:${reference}`;
  }

  return "";
}

function safeHexEqual(left: string, right: string) {
  if (left.length !== right.length) return false;
  let mismatch = 0;
  for (let i = 0; i < left.length; i++) mismatch |= left.charCodeAt(i) ^ right.charCodeAt(i);
  return mismatch === 0;
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}
