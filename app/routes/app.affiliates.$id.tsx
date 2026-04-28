import { useState } from "react";
import type {
  ActionFunctionArgs,
  HeadersFunction,
  LoaderFunctionArgs,
} from "react-router";
import {
  Form,
  data,
  useActionData,
  useLoaderData,
  useNavigation,
} from "react-router";
import { Decimal } from "decimal.js";
import {
  Banner,
  BlockStack,
  Box,
  Button,
  Card,
  Checkbox,
  FormLayout,
  InlineStack,
  Page,
  Text,
  TextField,
} from "@shopify/polaris";
import { boundary } from "@shopify/shopify-app-react-router/server";

import { authenticate } from "../shopify.server";
import db from "../db.server";
import { getOrCreateShop } from "../lib/shop.server";
import {
  deleteOrDeactivateAffiliate,
  getAffiliate,
  updateAffiliate,
  validateAffiliateInput,
  type AffiliateInput,
  type AffiliateValidationErrors,
} from "../lib/affiliates.server";

type LoaderData = {
  affiliate: {
    id: string;
    code: string;
    name: string;
    commissionRatePercent: string;
    active: boolean;
  };
  metrics: {
    salesCount: number;
    totalGenerated: string;
    totalCommission: string;
  };
};

type ActionData = {
  errors: AffiliateValidationErrors;
  values: {
    name: string;
    commissionRatePercent: string;
    active: boolean;
  };
};

export const loader = async ({
  request,
  params,
}: LoaderFunctionArgs): Promise<LoaderData> => {
  const { session } = await authenticate.admin(request);
  const shop = await getOrCreateShop(session.shop);

  const affiliateId = params.id!;
  const affiliate = await getAffiliate(shop.id, affiliateId);
  if (!affiliate) {
    throw new Response("Not Found", { status: 404 });
  }

  const aggregate = await db.sale.aggregate({
    where: { affiliateId },
    _count: { _all: true },
    _sum: { orderTotal: true, affiliateCommission: true },
  });

  const ratePercent = new Decimal(affiliate.commissionRate.toString())
    .mul(100)
    .toFixed(2);

  return {
    affiliate: {
      id: affiliate.id,
      code: affiliate.code,
      name: affiliate.name,
      commissionRatePercent: ratePercent,
      active: affiliate.active,
    },
    metrics: {
      salesCount: aggregate._count._all,
      totalGenerated: aggregate._sum.orderTotal?.toString() ?? "0",
      totalCommission: aggregate._sum.affiliateCommission?.toString() ?? "0",
    },
  };
};

export const action = async ({ request, params }: ActionFunctionArgs) => {
  const { session, redirect } = await authenticate.admin(request);
  const shop = await getOrCreateShop(session.shop);

  const affiliateId = params.id!;
  const formData = await request.formData();
  const intent = String(formData.get("intent") ?? "");

  if (intent === "delete") {
    const result = await deleteOrDeactivateAffiliate(shop.id, affiliateId);
    const status = result.deactivated ? "deactivated" : "deleted";
    return redirect(`/app/affiliates?status=${status}`);
  }

  if (intent === "update") {
    const rawName = String(formData.get("name") ?? "");
    const rawRate = String(formData.get("commissionRatePercent") ?? "");
    const active = formData.has("active");

    const existing = await getAffiliate(shop.id, affiliateId);
    if (!existing) {
      throw new Response("Not Found", { status: 404 });
    }

    const input: AffiliateInput = {
      code: existing.code,
      name: rawName,
      commissionRatePercent: Number(rawRate),
    };

    const allErrors = validateAffiliateInput(input);
    const errors: AffiliateValidationErrors = {};
    if (allErrors?.name) errors.name = allErrors.name;
    if (allErrors?.commissionRate) errors.commissionRate = allErrors.commissionRate;

    if (Object.keys(errors).length > 0) {
      return data(
        {
          errors,
          values: { name: rawName, commissionRatePercent: rawRate, active },
        },
        { status: 400 },
      );
    }

    try {
      await updateAffiliate(shop.id, affiliateId, {
        name: rawName,
        commissionRatePercent: Number(rawRate),
        active,
      });
      return redirect("/app/affiliates");
    } catch {
      return data(
        {
          errors: { _form: "No se pudo guardar el cambio. Intenta de nuevo." },
          values: { name: rawName, commissionRatePercent: rawRate, active },
        },
        { status: 500 },
      );
    }
  }

  return data({ errors: { _form: "Acción no reconocida." } }, { status: 400 });
};

function formatMoney(amount: string) {
  return new Intl.NumberFormat("es-CO", {
    style: "currency",
    currency: "COP",
    maximumFractionDigits: 2,
  }).format(Number(amount));
}

export default function AffiliateDetail() {
  const { affiliate, metrics } = useLoaderData<typeof loader>();
  const actionData = useActionData<ActionData>();
  const navigation = useNavigation();
  const isSubmitting = navigation.state === "submitting";

  const [name, setName] = useState(
    actionData?.values.name ?? affiliate.name,
  );
  const [rate, setRate] = useState(
    actionData?.values.commissionRatePercent ?? affiliate.commissionRatePercent,
  );
  const [active, setActive] = useState(
    actionData?.values.active ?? affiliate.active,
  );

  const errors = actionData?.errors;

  return (
    <Page
      backAction={{ content: "Afiliados", url: "/app/affiliates" }}
      title={affiliate.name}
    >
      <BlockStack gap="400">
        <Card>
          <Form method="post">
            <input type="hidden" name="intent" value="update" />
            <BlockStack gap="400">
              {errors?._form && <Banner tone="critical">{errors._form}</Banner>}
              <FormLayout>
                <Box>
                  <BlockStack gap="100">
                    <Text as="h3" variant="headingSm" tone="subdued">
                      Código
                    </Text>
                    <Text as="p" variant="bodyLg" fontWeight="semibold">
                      {affiliate.code}
                    </Text>
                    <Text as="p" tone="subdued" variant="bodySm">
                      El código no se puede modificar después de creado para
                      preservar enlaces existentes.
                    </Text>
                  </BlockStack>
                </Box>
                <TextField
                  label="Nombre"
                  name="name"
                  value={name}
                  onChange={setName}
                  autoComplete="off"
                  error={errors?.name}
                  requiredIndicator
                />
                <TextField
                  label="Comisión"
                  name="commissionRatePercent"
                  type="number"
                  value={rate}
                  onChange={setRate}
                  autoComplete="off"
                  suffix="%"
                  error={errors?.commissionRate}
                  min={0}
                  max={100}
                  step={0.01}
                  requiredIndicator
                />
                <Checkbox
                  label="Afiliado activo"
                  name="active"
                  checked={active}
                  onChange={setActive}
                />
              </FormLayout>
              <InlineStack gap="200" align="end">
                <Button url="/app/affiliates">Cancelar</Button>
                <Button
                  variant="primary"
                  submit
                  loading={isSubmitting && navigation.formData?.get("intent") === "update"}
                >
                  Guardar cambios
                </Button>
              </InlineStack>
            </BlockStack>
          </Form>
        </Card>

        <Card>
          <BlockStack gap="300">
            <Text as="h2" variant="headingMd">
              Métricas del afiliado
            </Text>
            <InlineStack gap="600" wrap>
              <BlockStack gap="100">
                <Text as="p" variant="headingSm" tone="subdued">
                  Total de ventas
                </Text>
                <Text as="p" variant="headingLg">
                  {metrics.salesCount}
                </Text>
              </BlockStack>
              <BlockStack gap="100">
                <Text as="p" variant="headingSm" tone="subdued">
                  Total generado
                </Text>
                <Text as="p" variant="headingLg">
                  {formatMoney(metrics.totalGenerated)}
                </Text>
              </BlockStack>
              <BlockStack gap="100">
                <Text as="p" variant="headingSm" tone="subdued">
                  Total a pagar
                </Text>
                <Text as="p" variant="headingLg">
                  {formatMoney(metrics.totalCommission)}
                </Text>
              </BlockStack>
            </InlineStack>
          </BlockStack>
        </Card>

        <Card>
          <BlockStack gap="300">
            <Text as="h2" variant="headingMd">
              Zona de peligro
            </Text>
            <Text as="p" tone="subdued">
              Si el afiliado tiene ventas registradas se desactivará en lugar de
              eliminarlo, para preservar el historial.
            </Text>
            <Form
              method="post"
              onSubmit={(e) => {
                if (
                  !confirm(
                    "¿Estás seguro de eliminar este afiliado? Esta acción no se puede deshacer.",
                  )
                ) {
                  e.preventDefault();
                }
              }}
            >
              <input type="hidden" name="intent" value="delete" />
              <InlineStack align="start">
                <Button
                  tone="critical"
                  variant="primary"
                  submit
                  disabled={isSubmitting}
                  loading={
                    isSubmitting &&
                    navigation.formData?.get("intent") === "delete"
                  }
                >
                  Eliminar afiliado
                </Button>
              </InlineStack>
            </Form>
          </BlockStack>
        </Card>
      </BlockStack>
    </Page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
