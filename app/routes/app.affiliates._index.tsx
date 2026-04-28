import { useEffect } from "react";
import type { HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useLoaderData, useNavigate, useSearchParams } from "react-router";
import { Decimal } from "decimal.js";
import {
  Badge,
  Banner,
  BlockStack,
  Card,
  EmptyState,
  IndexTable,
  Page,
  Text,
  useIndexResourceState,
} from "@shopify/polaris";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";

import { authenticate } from "../shopify.server";
import db from "../db.server";
import { getOrCreateShop } from "../lib/shop.server";

type AffiliateRow = {
  id: string;
  code: string;
  name: string;
  commissionRatePercent: string;
  active: boolean;
  salesCount: number;
  totalGenerated: string;
};

type LoaderData = {
  affiliates: AffiliateRow[];
};

export const loader = async ({
  request,
}: LoaderFunctionArgs): Promise<LoaderData> => {
  const { session } = await authenticate.admin(request);
  const shop = await getOrCreateShop(session.shop);

  const affiliates = await db.affiliate.findMany({
    where: { shopId: shop.id },
    orderBy: { createdAt: "desc" },
    include: {
      _count: { select: { sales: true } },
      sales: { select: { orderTotal: true } },
    },
  });

  return {
    affiliates: affiliates.map((a) => {
      const total = a.sales.reduce(
        (acc, s) => acc.plus(new Decimal(s.orderTotal.toString())),
        new Decimal(0),
      );
      const ratePercent = new Decimal(a.commissionRate.toString())
        .mul(100)
        .toFixed(2);
      return {
        id: a.id,
        code: a.code,
        name: a.name,
        commissionRatePercent: ratePercent,
        active: a.active,
        salesCount: a._count.sales,
        totalGenerated: total.toFixed(2),
      };
    }),
  };
};

function formatMoney(amount: string) {
  return new Intl.NumberFormat("es-CO", {
    style: "currency",
    currency: "COP",
    maximumFractionDigits: 2,
  }).format(Number(amount));
}

export default function AffiliatesIndex() {
  const { affiliates } = useLoaderData<typeof loader>();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const shopify = useAppBridge();

  const status = searchParams.get("status");

  useEffect(() => {
    if (!status) return;
    if (status === "deactivated") {
      shopify.toast.show("Afiliado desactivado (tenía ventas registradas).");
    } else if (status === "deleted") {
      shopify.toast.show("Afiliado eliminado.");
    }
    const next = new URLSearchParams(searchParams);
    next.delete("status");
    setSearchParams(next, { replace: true });
  }, [status, shopify, searchParams, setSearchParams]);

  const resourceName = { singular: "afiliado", plural: "afiliados" };

  const { selectedResources, allResourcesSelected, handleSelectionChange } =
    useIndexResourceState(
      affiliates.map((a) => ({ id: a.id })) as { id: string }[],
    );

  if (affiliates.length === 0) {
    return (
      <Page title="Afiliados">
        <Card>
          <EmptyState
            heading="Aún no tienes afiliados"
            action={{
              content: "Crear primer afiliado",
              url: "/app/affiliates/new",
            }}
            image=""
          >
            <p>
              Crea un afiliado, asígnale un código único y una comisión, y
              compártele su enlace de referido.
            </p>
          </EmptyState>
        </Card>
      </Page>
    );
  }

  const rows = affiliates.map((a, index) => (
    <IndexTable.Row
      id={a.id}
      key={a.id}
      position={index}
      selected={selectedResources.includes(a.id)}
      onClick={() => navigate(`/app/affiliates/${a.id}`)}
    >
      <IndexTable.Cell>
        <Text as="span" fontWeight="semibold">
          {a.code}
        </Text>
      </IndexTable.Cell>
      <IndexTable.Cell>{a.name}</IndexTable.Cell>
      <IndexTable.Cell>{a.commissionRatePercent}%</IndexTable.Cell>
      <IndexTable.Cell>
        {a.active ? (
          <Badge tone="success">Activo</Badge>
        ) : (
          <Badge tone="warning">Inactivo</Badge>
        )}
      </IndexTable.Cell>
      <IndexTable.Cell>{a.salesCount}</IndexTable.Cell>
      <IndexTable.Cell>{formatMoney(a.totalGenerated)}</IndexTable.Cell>
    </IndexTable.Row>
  ));

  return (
    <Page
      title="Afiliados"
      primaryAction={{ content: "Nuevo afiliado", url: "/app/affiliates/new" }}
    >
      <BlockStack gap="400">
        {status === "deactivated" && (
          <Banner tone="info">
            El afiliado fue desactivado en lugar de eliminado porque tiene
            ventas registradas.
          </Banner>
        )}
        <Card padding="0">
          <IndexTable
            resourceName={resourceName}
            itemCount={affiliates.length}
            selectedItemsCount={
              allResourcesSelected ? "All" : selectedResources.length
            }
            onSelectionChange={handleSelectionChange}
            selectable={false}
            headings={[
              { title: "Código" },
              { title: "Nombre" },
              { title: "Comisión" },
              { title: "Estado" },
              { title: "Ventas" },
              { title: "Total generado" },
            ]}
          >
            {rows}
          </IndexTable>
        </Card>
      </BlockStack>
    </Page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
