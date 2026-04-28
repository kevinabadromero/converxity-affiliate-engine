import { register } from "@shopify/web-pixels-extension";

register(({ analytics, browser, settings, init }) => {
  const endpoint = (settings as { endpoint?: string })?.endpoint;
  if (!endpoint) {
    console.error(
      "[affiliate-pixel] No endpoint configured in pixel settings",
    );
    return;
  }

  analytics.subscribe("checkout_completed", async (event) => {
    try {
      const affiliateCode = await browser.localStorage.getItem(
        "converxity_affiliate_code",
      );
      if (!affiliateCode) {
        return;
      }

      const orderId = (event as any)?.data?.checkout?.order?.id;
      if (!orderId) {
        console.error(
          "[affiliate-pixel] checkout_completed without order.id",
        );
        return;
      }

      const shopDomain = (init as any)?.context?.document?.location?.host as
        | string
        | undefined;
      if (!shopDomain) {
        console.error("[affiliate-pixel] No shop domain in init context");
        return;
      }

      const payload = {
        shop: shopDomain,
        orderId: String(orderId),
        affiliateCode: affiliateCode,
      };

      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        keepalive: true,
      });

      if (!response.ok) {
        console.error("[affiliate-pixel] Backend responded:", response.status);
        return;
      }

      const result = (await response
        .json()
        .catch(() => null)) as { status?: string } | null;
      if (
        result?.status === "processed" ||
        result?.status === "duplicate"
      ) {
        await browser.localStorage.removeItem("converxity_affiliate_code");
        await browser.localStorage.removeItem(
          "converxity_affiliate_captured_at",
        );
      }
    } catch (err) {
      console.error("[affiliate-pixel] error:", err);
    }
  });
});
