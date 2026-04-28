import "@shopify/shopify-app-react-router/adapters/node";
import {
  ApiVersion,
  AppDistribution,
  shopifyApp,
} from "@shopify/shopify-app-react-router/server";
import { PrismaSessionStorage } from "@shopify/shopify-app-session-storage-prisma";
import prisma from "./db.server";

const shopify = shopifyApp({
  apiKey: process.env.SHOPIFY_API_KEY,
  apiSecretKey: process.env.SHOPIFY_API_SECRET || "",
  apiVersion: ApiVersion.October25,
  scopes: process.env.SCOPES?.split(","),
  appUrl: process.env.SHOPIFY_APP_URL || "",
  authPathPrefix: "/auth",
  sessionStorage: new PrismaSessionStorage(prisma),
  distribution: AppDistribution.AppStore,
  future: {
    expiringOfflineAccessTokens: true,
  },
  hooks: {
    afterAuth: async ({ session, admin }) => {
      const appUrl =
        process.env.SHOPIFY_APP_URL ?? "https://affiliates.auraux.dev";
      const endpoint = `${appUrl}/api/pixel/conversion`;

      try {
        const response = await admin.graphql(
          `#graphql
          mutation WebPixelCreate($webPixel: WebPixelInput!) {
            webPixelCreate(webPixel: $webPixel) {
              webPixel { id settings }
              userErrors { field message }
            }
          }`,
          {
            variables: {
              webPixel: {
                settings: JSON.stringify({ endpoint }),
              },
            },
          },
        );
        const result = (await response.json()) as {
          data?: {
            webPixelCreate?: {
              userErrors?: Array<{ field?: string[]; message?: string }>;
            };
          };
        };
        const errors = result.data?.webPixelCreate?.userErrors ?? [];
        const alreadyExists = errors.some((e) =>
          /already.*exist|taken/i.test(e.message ?? ""),
        );
        if (errors.length > 0 && !alreadyExists) {
          // eslint-disable-next-line no-console
          console.error("[afterAuth] webPixelCreate errors:", errors);
        }
      } catch (e) {
        // eslint-disable-next-line no-console
        console.error("[afterAuth] webPixelCreate threw:", e);
      }

      // === NEW: ensure subscription exists ===
      try {
        const { getOrCreateShop } = await import("./lib/shop.server");
        const { ensureSubscription } = await import("./lib/billing.server");
        const shop = await getOrCreateShop(session.shop);
        const { confirmationUrl, alreadyActive } = await ensureSubscription(
          admin,
          shop.id,
          appUrl,
        );
        if (!alreadyActive && confirmationUrl) {
          // eslint-disable-next-line no-console
          console.log(
            `[afterAuth] Subscription pending approval. Confirmation URL: ${confirmationUrl}`,
          );
          // Note: can't redirect from afterAuth in this template structure.
          // The merchant lands in /app where we'll handle redirect — see Paso 4.
        } else {
          // eslint-disable-next-line no-console
          console.log("[afterAuth] Subscription already active");
        }
      } catch (e) {
        // eslint-disable-next-line no-console
        console.error("[afterAuth] subscription ensure threw:", e);
      }
    },
  },
  ...(process.env.SHOP_CUSTOM_DOMAIN
    ? { customShopDomains: [process.env.SHOP_CUSTOM_DOMAIN] }
    : {}),
});

export default shopify;
export const apiVersion = ApiVersion.October25;
export const addDocumentResponseHeaders = shopify.addDocumentResponseHeaders;
export const authenticate = shopify.authenticate;
export const unauthenticated = shopify.unauthenticated;
export const login = shopify.login;
export const registerWebhooks = shopify.registerWebhooks;
export const sessionStorage = shopify.sessionStorage;
