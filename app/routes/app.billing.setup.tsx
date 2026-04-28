import type { LoaderFunctionArgs } from "react-router";
import { redirect } from "react-router";
import { authenticate } from "../shopify.server";
import { getOrCreateShop } from "../lib/shop.server";
import { ensureSubscription } from "../lib/billing.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session, admin } = await authenticate.admin(request);
  const shop = await getOrCreateShop(session.shop);
  const appUrl =
    // eslint-disable-next-line no-undef
    process.env.SHOPIFY_APP_URL ?? "https://affiliates.auraux.dev";

  const { confirmationUrl, alreadyActive } = await ensureSubscription(
    admin,
    shop.id,
    appUrl,
  );

  if (!alreadyActive && confirmationUrl) {
    return redirect(confirmationUrl);
  }

  return redirect("/app");
};
