import { unauthenticated } from "../shopify.server";

/**
 * Returns an offline admin GraphQL client for a given shop, using the
 * access token persisted by the session storage adapter.
 */
export async function getOfflineAdminClient(shopDomain: string) {
  const { admin } = await unauthenticated.admin(shopDomain);
  return admin;
}

/**
 * Queries the Shopify Admin API for an order's verified total.
 * Returns null if the order doesn't exist or isn't accessible.
 *
 * IMPORTANT: this is the source of truth for order amounts. The Web Pixel
 * cannot be trusted to send the real total — only the orderId and the
 * affiliate code. Everything else is fetched here.
 */
export async function fetchOrderTotal(shopDomain: string, orderId: string): Promise<{
  totalAmount: string;
  currencyCode: string;
  createdAt: string;
} | null> {
  const admin = await getOfflineAdminClient(shopDomain);

  // Normalize to GID format. Accepts either:
  //  - "5234567890123" (numeric)
  //  - "gid://shopify/Order/5234567890123"
  //  - "gid://shopify/Checkout/..." (incorrect — log and bail)
  let gid: string;
  if (orderId.startsWith("gid://shopify/Order/")) {
    gid = orderId;
  } else if (orderId.startsWith("gid://")) {
    // Wrong type — likely Checkout or something else
    console.warn(`[fetchOrderTotal] Unexpected GID type for orderId: ${orderId}`);
    return null;
  } else if (/^\d+$/.test(orderId)) {
    gid = `gid://shopify/Order/${orderId}`;
  } else {
    console.warn(`[fetchOrderTotal] Unrecognized orderId format: ${orderId}`);
    return null;
  }

  console.log(`[fetchOrderTotal] Querying order with gid=${gid} for shop=${shopDomain}`);

  let response: Response;
  try {
    response = await admin.graphql(
      `#graphql
      query OrderTotal($id: ID!) {
        order(id: $id) {
          id
          createdAt
          totalPriceSet {
            shopMoney {
              amount
              currencyCode
            }
          }
        }
      }`,
      { variables: { id: gid } }
    );
  } catch (e) {
    console.error("[fetchOrderTotal] admin.graphql threw:", e);
    return null;
  }

  let json: any;
  try {
    json = await response.json();
  } catch (e) {
    console.error("[fetchOrderTotal] Could not parse JSON response:", e);
    return null;
  }

  // Print GraphQL errors in a readable form
  if (json.errors) {
    const errs = Array.isArray(json.errors) ? json.errors : [json.errors];
    for (const err of errs) {
      console.error(
        "[fetchOrderTotal] GraphQL error:",
        JSON.stringify({
          message: err.message,
          extensions: err.extensions,
          path: err.path,
          locations: err.locations,
        }, null, 2)
      );
    }
    return null;
  }

  if (!json.data?.order) {
    console.warn(`[fetchOrderTotal] Order not found: gid=${gid}, shop=${shopDomain}`);
    console.warn(`[fetchOrderTotal] Full response data:`, JSON.stringify(json.data));
    return null;
  }

  const order = json.data.order;
  return {
    totalAmount: order.totalPriceSet.shopMoney.amount,
    currencyCode: order.totalPriceSet.shopMoney.currencyCode,
    createdAt: order.createdAt,
  };
}
