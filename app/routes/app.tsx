import type {
  HeadersFunction,
  LinksFunction,
  LoaderFunctionArgs,
} from "react-router";
import { Link, Outlet, useLoaderData, useRouteError } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { AppProvider as ShopifyAppProvider } from "@shopify/shopify-app-react-router/react";
import { NavMenu } from "@shopify/app-bridge-react";
import { AppProvider as PolarisAppProvider } from "@shopify/polaris";

import { getOrCreateShop } from "../lib/shop.server";
import { ensureSubscription } from "../lib/billing.server";

type LinkLikeComponentProps = React.HTMLProps<HTMLAnchorElement> & {
  url: string;
  external?: boolean;
  target?: string;
  children?: React.ReactNode;
};
import polarisStyles from "@shopify/polaris/build/esm/styles.css?url";
import polarisTranslations from "@shopify/polaris/locales/es.json";

import { authenticate } from "../shopify.server";

export const links: LinksFunction = () => [
  { rel: "stylesheet", href: polarisStyles },
];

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

  return {
    needsBillingApproval:
      !alreadyActive && confirmationUrl ? confirmationUrl : null,
    // eslint-disable-next-line no-undef
    apiKey: process.env.SHOPIFY_API_KEY ?? "",
  };
};

// Adapter so Polaris uses React Router navigation (preserves embedded session token).
function PolarisLinkAdapter({
  url,
  external,
  target,
  children,
  ref: _ref,
  ...rest
}: LinkLikeComponentProps) {
  if (external || target === "_blank" || /^https?:\/\//.test(url)) {
    return (
      <a
        href={url}
        target={target ?? "_blank"}
        rel="noopener noreferrer"
        {...rest}
      >
        {children}
      </a>
    );
  }
  return (
    <Link to={url} {...(rest as Record<string, unknown>)}>
      {children}
    </Link>
  );
}

export default function App() {
  const { apiKey, needsBillingApproval } = useLoaderData<typeof loader>();

  if (needsBillingApproval) {
    // Top-level navigation requires user activation in cross-origin iframes.
    // Programmatic redirects throw SecurityError; a click on target="_top" works.
    return (
      <ShopifyAppProvider embedded apiKey={apiKey}>
        <div
          style={{
            padding: 32,
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            gap: 16,
            fontFamily: "system-ui, sans-serif",
          }}
        >
          <h1 style={{ fontSize: 20, margin: 0 }}>
            Aprueba la suscripción para continuar
          </h1>
          <p style={{ margin: 0, color: "#6b6f74", textAlign: "center" }}>
            Para procesar conversiones de afiliados necesitas aprobar el cargo
            de uso (capped USD 100/mes, modo test).
          </p>
          <a
            href={needsBillingApproval}
            target="_top"
            rel="noopener noreferrer"
            style={{
              display: "inline-block",
              padding: "12px 24px",
              background: "#008060",
              color: "white",
              textDecoration: "none",
              borderRadius: 8,
              fontWeight: 600,
            }}
          >
            Aprobar suscripción
          </a>
        </div>
      </ShopifyAppProvider>
    );
  }

  return (
    <ShopifyAppProvider embedded apiKey={apiKey}>
      <PolarisAppProvider
        i18n={polarisTranslations}
        linkComponent={PolarisLinkAdapter}
      >
        <NavMenu>
          <Link to="/app" rel="home">
            Inicio
          </Link>
          <Link to="/app/affiliates">Afiliados</Link>
          <Link to="/app/setup-pixel">Setup Pixel</Link>
        </NavMenu>
        <Outlet />
      </PolarisAppProvider>
    </ShopifyAppProvider>
  );
}

export function ErrorBoundary() {
  return boundary.error(useRouteError());
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
