import type { HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useLoaderData, useNavigate } from "react-router";
import {
  Badge,
  Banner,
  BlockStack,
  Button,
  Card,
  EmptyState,
  InlineGrid,
  Layout,
  Page,
  Text,
} from "@shopify/polaris";
import { boundary } from "@shopify/shopify-app-react-router/server";

import { authenticate } from "../shopify.server";
import db from "../db.server";
import { getOrCreateShop } from "../lib/shop.server";
import { getActiveSubscriptionLineItemId } from "../lib/billing.server";

type SaleStatus = "PENDING" | "BILLED" | "FAILED";

type DashboardData = {
  totals: {
    orderTotal: string;
    affiliateCommission: string;
    appServiceFee: string;
  };
  affiliateCount: number;
  hasAnyAffiliate: boolean;
  hasActiveSubscription: boolean;
  recentSales: Array<{
    id: string;
    affiliateCode: string;
    affiliateName: string;
    orderTotal: string;
    currency: string;
    status: SaleStatus;
    occurredAt: string;
  }>;
};

export const loader = async ({
  request,
}: LoaderFunctionArgs): Promise<DashboardData> => {
  const { session, admin } = await authenticate.admin(request);
  const shop = await getOrCreateShop(session.shop);

  const [totals, affiliateCount, anyAffiliate, recentSales, lineItemId] =
    await Promise.all([
      db.sale.aggregate({
        where: { shopId: shop.id },
        _sum: { orderTotal: true, affiliateCommission: true, appServiceFee: true },
      }),
      db.affiliate.count({ where: { shopId: shop.id, active: true } }),
      db.affiliate.findFirst({
        where: { shopId: shop.id },
        select: { id: true },
      }),
      db.sale.findMany({
        where: { shopId: shop.id },
        orderBy: { occurredAt: "desc" },
        take: 5,
        include: { affiliate: { select: { code: true, name: true } } },
      }),
      getActiveSubscriptionLineItemId(admin, shop.id),
    ]);

  return {
    totals: {
      orderTotal: totals._sum.orderTotal?.toString() ?? "0",
      affiliateCommission: totals._sum.affiliateCommission?.toString() ?? "0",
      appServiceFee: totals._sum.appServiceFee?.toString() ?? "0",
    },
    affiliateCount,
    hasAnyAffiliate: Boolean(anyAffiliate),
    hasActiveSubscription: !!lineItemId,
    recentSales: recentSales.map((s) => ({
      id: s.id,
      affiliateCode: s.affiliate.code,
      affiliateName: s.affiliate.name,
      orderTotal: s.orderTotal.toString(),
      currency: s.currency,
      status: s.status as SaleStatus,
      occurredAt: s.occurredAt.toISOString(),
    })),
  };
};

const STATUS_CONFIG: Record<
  SaleStatus,
  { tone: "info" | "success" | "critical"; label: string }
> = {
  PENDING: { tone: "info", label: "Pendiente" },
  BILLED: { tone: "success", label: "Cobrada" },
  FAILED: { tone: "critical", label: "Falló" },
};

function formatMoney(amount: string, currency = "COP") {
  const value = Number(amount);
  return new Intl.NumberFormat("es-CO", {
    style: "currency",
    currency,
    maximumFractionDigits: 2,
  }).format(value);
}

function formatDate(iso: string) {
  return new Intl.DateTimeFormat("es-CO", {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(iso));
}

export default function Dashboard() {
  const {
    totals,
    affiliateCount,
    hasAnyAffiliate,
    hasActiveSubscription,
    recentSales,
  } = useLoaderData<typeof loader>();
  const navigate = useNavigate();

  return (
    <Page title="Dashboard">
      <Layout>
        {!hasActiveSubscription && (
          <Layout.Section>
            <Banner tone="warning" title="Suscripción pendiente">
              <BlockStack gap="200">
                <p>
                  Para que la app pueda procesar conversiones, necesitas
                  aprobar la suscripción.
                </p>
                <div>
                  <Button onClick={() => navigate("/app/billing/setup")}>
                    Aprobar suscripción
                  </Button>
                </div>
              </BlockStack>
            </Banner>
          </Layout.Section>
        )}
        <Layout.Section>
          <InlineGrid columns={{ xs: 1, md: 3 }} gap="400">
            <Card>
              <BlockStack gap="200">
                <Text as="h3" variant="headingSm" tone="subdued">
                  Total ventas referidas
                </Text>
                <Text as="p" variant="heading2xl">
                  {formatMoney(totals.orderTotal)}
                </Text>
              </BlockStack>
            </Card>
            <Card>
              <BlockStack gap="200">
                <Text as="h3" variant="headingSm" tone="subdued">
                  Comisión total a afiliados
                </Text>
                <Text as="p" variant="heading2xl">
                  {formatMoney(totals.affiliateCommission)}
                </Text>
              </BlockStack>
            </Card>
            <Card>
              <BlockStack gap="200">
                <Text as="h3" variant="headingSm" tone="subdued">
                  Comisión total para la app
                </Text>
                <Text as="p" variant="heading2xl">
                  {formatMoney(totals.appServiceFee)}
                </Text>
              </BlockStack>
            </Card>
          </InlineGrid>
        </Layout.Section>

        <Layout.Section>
          <Card>
            <BlockStack gap="200">
              <Text as="h3" variant="headingSm" tone="subdued">
                Afiliados activos
              </Text>
              <Text as="p" variant="heading2xl">
                {affiliateCount}
              </Text>
            </BlockStack>
          </Card>
        </Layout.Section>

        <Layout.Section>
          <Card padding="0">
            <BlockStack gap="0">
              <div style={{ padding: "16px 20px" }}>
                <Text as="h2" variant="headingMd">
                  Ventas recientes
                </Text>
              </div>
              {!hasAnyAffiliate ? (
                <EmptyState
                  heading="Aún no tienes afiliados"
                  action={{
                    content: "Crear primer afiliado",
                    url: "/app/affiliates/new",
                  }}
                  image=""
                >
                  <p>
                    Crea tu primer afiliado para empezar a generar enlaces de
                    referido.
                  </p>
                </EmptyState>
              ) : recentSales.length === 0 ? (
                <EmptyState
                  heading="Aún no se registran ventas"
                  image=""
                >
                  <p>
                    Las ventas aparecerán aquí cuando un cliente compre después
                    de venir de un enlace de afiliado. La captura de ventas
                    requiere instalar el Web Pixel (próximamente).
                  </p>
                </EmptyState>
              ) : (
                <table
                  style={{
                    width: "100%",
                    borderCollapse: "collapse",
                    fontSize: 14,
                  }}
                >
                  <thead>
                    <tr style={{ borderBottom: "1px solid #e1e3e5" }}>
                      <th style={{ textAlign: "left", padding: "12px 20px" }}>
                        Afiliado
                      </th>
                      <th style={{ textAlign: "right", padding: "12px 20px" }}>
                        Total
                      </th>
                      <th style={{ textAlign: "left", padding: "12px 20px" }}>
                        Fecha
                      </th>
                      <th style={{ textAlign: "left", padding: "12px 20px" }}>
                        Estado
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {recentSales.map((s) => {
                      const statusCfg = STATUS_CONFIG[s.status];
                      return (
                        <tr
                          key={s.id}
                          style={{ borderBottom: "1px solid #f1f2f3" }}
                        >
                          <td style={{ padding: "12px 20px" }}>
                            <BlockStack gap="050">
                              <Text as="span" fontWeight="semibold">
                                {s.affiliateCode}
                              </Text>
                              <Text as="span" tone="subdued" variant="bodySm">
                                {s.affiliateName}
                              </Text>
                            </BlockStack>
                          </td>
                          <td
                            style={{
                              padding: "12px 20px",
                              textAlign: "right",
                            }}
                          >
                            {formatMoney(s.orderTotal, s.currency)}
                          </td>
                          <td style={{ padding: "12px 20px" }}>
                            {formatDate(s.occurredAt)}
                          </td>
                          <td style={{ padding: "12px 20px" }}>
                            <Badge tone={statusCfg.tone}>
                              {statusCfg.label}
                            </Badge>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </BlockStack>
          </Card>
        </Layout.Section>
      </Layout>
    </Page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
