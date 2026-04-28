import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import { Decimal } from "decimal.js";
import { getOrCreateShop } from "../lib/shop.server";
import { fetchOrderTotal } from "../lib/shopify-admin-client.server";
import { processConversion } from "../lib/conversions.server";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

export const loader = async ({ request }: LoaderFunctionArgs) => {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders });
  }
  return new Response("Method Not Allowed", { status: 405, headers: corsHeaders });
};

export const action = async ({ request }: ActionFunctionArgs) => {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders });
  }
  if (request.method !== "POST") {
    return new Response("Method Not Allowed", { status: 405, headers: corsHeaders });
  }

  // 1. Parse payload — ONLY accept shop, orderId, affiliateCode.
  // totalAmount/currency/occurredAt come from Shopify Admin API, NEVER from the client.
  let payload: any;
  try {
    payload = await request.json();
  } catch {
    return jsonResponse({ error: "Invalid JSON" }, 400);
  }

  const { shop, orderId, affiliateCode } = payload as {
    shop?: string;
    orderId?: string;
    affiliateCode?: string;
  };

  if (!shop || !orderId || !affiliateCode) {
    return jsonResponse(
      { error: "Missing required fields: shop, orderId, affiliateCode" },
      400
    );
  }

  // Defensive sanitization
  if (typeof shop !== "string" || !shop.endsWith(".myshopify.com")) {
    return jsonResponse({ error: "Invalid shop" }, 400);
  }
  if (typeof orderId !== "string" || orderId.length > 200) {
    return jsonResponse({ error: "Invalid orderId" }, 400);
  }
  if (typeof affiliateCode !== "string" || !/^[A-Z0-9_-]{1,50}$/.test(affiliateCode)) {
    return jsonResponse({ error: "Invalid affiliateCode" }, 400);
  }

  // 2. Resolve internal Shop record
  const shopRecord = await getOrCreateShop(shop);

  // 3. Validate order against Shopify Admin API — source of truth for orderTotal
  let order: Awaited<ReturnType<typeof fetchOrderTotal>> = null;
  try {
    order = await fetchOrderTotal(shop, orderId);
  } catch (e) {
    console.error("[pixel/conversion] fetchOrderTotal threw:", e);
    return jsonResponse({ error: "Could not verify order with Shopify" }, 502);
  }

  if (!order) {
    console.warn(`[pixel/conversion] Order ${orderId} not found or not accessible in shop ${shop}`);
    return jsonResponse({ error: "Order not found" }, 404);
  }

  // 4. Process conversion using verified data only
  const result = await processConversion({
    shopId: shopRecord.id,
    shopDomain: shop,
    shopifyOrderId: orderId,
    affiliateCode,
    orderTotal: new Decimal(order.totalAmount),
    currency: order.currencyCode,
    occurredAt: new Date(order.createdAt),
  });

  console.log(`[pixel/conversion] result:`, result);

  return jsonResponse({ status: result.status }, 200);
};

function jsonResponse(body: unknown, status: number) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}
