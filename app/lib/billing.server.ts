import type { AdminApiContext } from "@shopify/shopify-app-react-router/server";
import db from "../db.server";

export const APP_SUBSCRIPTION_NAME = "Converxity Affiliate Engine — Usage";
export const APP_SUBSCRIPTION_TERMS =
  "5% service fee on each affiliate-attributed sale, capped monthly.";
export const APP_CAPPED_AMOUNT_USD = parseFloat(
  process.env.APP_CAPPED_AMOUNT_USD ?? "100.00"
);
export const APP_BILLING_CURRENCY = process.env.APP_BILLING_CURRENCY ?? "USD";
// Default to test charges. Set APP_BILLING_TEST=false explicitly in production.
export const APP_BILLING_TEST = process.env.APP_BILLING_TEST !== "false";

/**
 * Returns the active subscription line item ID for a shop, if any.
 * Reads from our local DB cache first; if missing, queries Shopify.
 *
 * The subscriptionLineItemId is what `appUsageRecordCreate` requires.
 */
export async function getActiveSubscriptionLineItemId(
  admin: AdminApiContext,
  shopId: string
): Promise<string | null> {
  const shop = await db.shop.findUnique({ where: { id: shopId } });
  if (!shop) return null;

  // Quick path: cached
  if (shop.subscriptionId && shop.subscriptionId.startsWith("gid://shopify/AppSubscriptionLineItem/")) {
    return shop.subscriptionId;
  }

  // Otherwise query Shopify for active subscriptions
  const response = await admin.graphql(
    `#graphql
    query CurrentSubscriptions {
      currentAppInstallation {
        activeSubscriptions {
          id
          status
          lineItems {
            id
            plan {
              pricingDetails {
                __typename
              }
            }
          }
        }
      }
    }`
  );

  const json: any = await response.json();
  const subs = json.data?.currentAppInstallation?.activeSubscriptions ?? [];
  const active = subs.find((s: any) => s.status === "ACTIVE");
  if (!active) return null;

  // Pick the usage line item (we only have one in our plan)
  const usageLine = active.lineItems?.[0];
  if (!usageLine) return null;

  // Cache it
  await db.shop.update({
    where: { id: shopId },
    data: { subscriptionId: usageLine.id, cappedAmount: APP_CAPPED_AMOUNT_USD },
  });

  return usageLine.id;
}

/**
 * Creates the usage-based AppSubscription. Returns the confirmation URL
 * the merchant must visit to approve.
 *
 * If the merchant already has an active subscription, returns null
 * (no need to create a new one).
 */
export async function ensureSubscription(
  admin: AdminApiContext,
  shopId: string,
  appUrl: string
): Promise<{ confirmationUrl: string | null; alreadyActive: boolean }> {
  const existing = await getActiveSubscriptionLineItemId(admin, shopId);
  if (existing) {
    return { confirmationUrl: null, alreadyActive: true };
  }

  const response = await admin.graphql(
    `#graphql
    mutation CreateUsageSubscription(
      $name: String!,
      $returnUrl: URL!,
      $lineItems: [AppSubscriptionLineItemInput!]!,
      $test: Boolean
    ) {
      appSubscriptionCreate(
        name: $name,
        returnUrl: $returnUrl,
        lineItems: $lineItems,
        test: $test
      ) {
        userErrors { field message }
        confirmationUrl
        appSubscription {
          id
          lineItems { id }
        }
      }
    }`,
    {
      variables: {
        name: APP_SUBSCRIPTION_NAME,
        returnUrl: `${appUrl}/app/billing/return`,
        test: APP_BILLING_TEST,
        lineItems: [
          {
            plan: {
              appUsagePricingDetails: {
                terms: APP_SUBSCRIPTION_TERMS,
                cappedAmount: {
                  amount: APP_CAPPED_AMOUNT_USD,
                  currencyCode: APP_BILLING_CURRENCY,
                },
              },
            },
          },
        ],
      },
    }
  );

  const json: any = await response.json();
  const errs = json.data?.appSubscriptionCreate?.userErrors ?? [];
  if (errs.length > 0) {
    console.error("[billing] appSubscriptionCreate userErrors:", errs);
    throw new Error("Could not create subscription: " + JSON.stringify(errs));
  }

  return {
    confirmationUrl: json.data?.appSubscriptionCreate?.confirmationUrl ?? null,
    alreadyActive: false,
  };
}

/**
 * Creates an AppUsageRecord for a sale. Idempotent via Shopify's idempotencyKey.
 *
 * Throws on hard errors (cap exceeded, no subscription, etc.).
 * Returns the gid of the created UsageRecord on success.
 */
export async function createUsageRecord(
  admin: AdminApiContext,
  params: {
    subscriptionLineItemId: string;
    amount: string;       // Decimal string (e.g. "5.00")
    currency: string;
    description: string;
    idempotencyKey: string; // saleId
  }
): Promise<string> {
  const response = await admin.graphql(
    `#graphql
    mutation CreateUsageRecord(
      $description: String!,
      $price: MoneyInput!,
      $subscriptionLineItemId: ID!,
      $idempotencyKey: String
    ) {
      appUsageRecordCreate(
        description: $description,
        price: $price,
        subscriptionLineItemId: $subscriptionLineItemId,
        idempotencyKey: $idempotencyKey
      ) {
        userErrors { field message }
        appUsageRecord {
          id
          createdAt
        }
      }
    }`,
    {
      variables: {
        description: params.description,
        price: { amount: parseFloat(params.amount), currencyCode: params.currency },
        subscriptionLineItemId: params.subscriptionLineItemId,
        idempotencyKey: params.idempotencyKey,
      },
    }
  );

  const json: any = await response.json();
  const errs = json.data?.appUsageRecordCreate?.userErrors ?? [];
  if (errs.length > 0) {
    const message = errs.map((e: any) => e.message).join("; ");
    // Common errors:
    //  - "Capped amount exceeded for this billing cycle"
    //  - "Subscription is not active"
    throw new Error(`appUsageRecordCreate failed: ${message}`);
  }

  const id = json.data?.appUsageRecordCreate?.appUsageRecord?.id;
  if (!id) {
    throw new Error("appUsageRecordCreate returned no UsageRecord");
  }
  return id;
}
