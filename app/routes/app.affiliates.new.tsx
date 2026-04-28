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
  useNavigation,
} from "react-router";
import {
  Banner,
  BlockStack,
  Button,
  Card,
  FormLayout,
  InlineStack,
  Page,
  TextField,
} from "@shopify/polaris";
import { boundary } from "@shopify/shopify-app-react-router/server";

import { authenticate } from "../shopify.server";
import { getOrCreateShop } from "../lib/shop.server";
import {
  AffiliateUniqueCodeError,
  createAffiliate,
  validateAffiliateInput,
  type AffiliateInput,
  type AffiliateValidationErrors,
} from "../lib/affiliates.server";

type ActionData = {
  errors: AffiliateValidationErrors;
  values: {
    code: string;
    name: string;
    commissionRatePercent: string;
  };
};

export const loader = async ({ request }: LoaderFunctionArgs) => {
  await authenticate.admin(request);
  return null;
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { session, redirect } = await authenticate.admin(request);
  const shop = await getOrCreateShop(session.shop);

  const formData = await request.formData();
  const rawCode = String(formData.get("code") ?? "");
  const rawName = String(formData.get("name") ?? "");
  const rawRate = String(formData.get("commissionRatePercent") ?? "");

  const input: AffiliateInput = {
    code: rawCode,
    name: rawName,
    commissionRatePercent: Number(rawRate),
  };

  const values = {
    code: rawCode,
    name: rawName,
    commissionRatePercent: rawRate,
  };

  const errors = validateAffiliateInput(input);
  if (errors) {
    return data({ errors, values }, { status: 400 });
  }

  try {
    await createAffiliate(shop.id, input);
    return redirect("/app/affiliates");
  } catch (e) {
    if (e instanceof AffiliateUniqueCodeError) {
      return data(
        {
          errors: { code: "Ya existe un afiliado con ese código." },
          values,
        },
        { status: 400 },
      );
    }
    return data(
      {
        errors: { _form: "No se pudo crear el afiliado. Intenta de nuevo." },
        values,
      },
      { status: 500 },
    );
  }
};

export default function NewAffiliate() {
  const actionData = useActionData<ActionData>();
  const navigation = useNavigation();
  const isSubmitting = navigation.state === "submitting";

  const [code, setCode] = useState(actionData?.values.code ?? "");
  const [name, setName] = useState(actionData?.values.name ?? "");
  const [rate, setRate] = useState(
    actionData?.values.commissionRatePercent ?? "",
  );

  const errors = actionData?.errors;

  return (
    <Page
      backAction={{ content: "Afiliados", url: "/app/affiliates" }}
      title="Nuevo afiliado"
    >
      <Card>
        <Form method="post">
          <BlockStack gap="400">
            {errors?._form && <Banner tone="critical">{errors._form}</Banner>}
            <FormLayout>
              <TextField
                label="Código"
                name="code"
                value={code}
                onChange={(v) => setCode(v.toUpperCase())}
                autoComplete="off"
                helpText="Solo letras, números, guiones y guiones bajos. Se mostrará en mayúsculas."
                error={errors?.code}
                requiredIndicator
              />
              <TextField
                label="Nombre"
                name="name"
                value={name}
                onChange={setName}
                autoComplete="off"
                helpText="Nombre interno para identificar al afiliado."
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
                helpText="Porcentaje de cada venta referida que se le pagará al afiliado."
                error={errors?.commissionRate}
                min={0}
                max={100}
                step={0.01}
                requiredIndicator
              />
            </FormLayout>
            <InlineStack gap="200" align="end">
              <Button url="/app/affiliates">Cancelar</Button>
              <Button
                variant="primary"
                submit
                loading={isSubmitting}
              >
                Crear afiliado
              </Button>
            </InlineStack>
          </BlockStack>
        </Form>
      </Card>
    </Page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
