import type { LoaderFunctionArgs } from "react-router";
import { redirect } from "react-router";
import { authenticate } from "../shopify.server";
import { getOrCreateShop } from "../lib/shop.server";
import { getActiveSubscriptionLineItemId } from "../lib/billing.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session, admin } = await authenticate.admin(request);
  const shop = await getOrCreateShop(session.shop);

  // Refresh cached subscription info
  const lineItemId = await getActiveSubscriptionLineItemId(admin, shop.id);

  if (!lineItemId) {
    // Merchant declined or charge approval failed
    console.warn(`[billing/return] No active subscription for ${session.shop}`);
    // Redirect back to /app so they re-attempt or see a banner
    return redirect("/app");
  }

  console.log(
    `[billing/return] Subscription active: ${lineItemId} for ${session.shop}`,
  );
  return redirect("/app");
};
