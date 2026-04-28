import { useState } from "react";
import type {
  ActionFunctionArgs,
  HeadersFunction,
  LoaderFunctionArgs,
} from "react-router";
import { Form, data, useActionData, useNavigation } from "react-router";
import {
  Banner,
  BlockStack,
  Button,
  Card,
  List,
  Page,
  Text,
} from "@shopify/polaris";
import { boundary } from "@shopify/shopify-app-react-router/server";

import { authenticate } from "../shopify.server";

type ActionData =
  | { status: "ok"; message: string; webPixelId?: string }
  | { status: "error"; message: string; userErrors?: Array<{ field?: string[]; message?: string }> };

export const loader = async ({ request }: LoaderFunctionArgs) => {
  await authenticate.admin(request);
  return null;
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { admin } = await authenticate.admin(request);

  const appUrl =
    process.env.SHOPIFY_APP_URL ?? "https://affiliates.auraux.dev";
  const endpoint = `${appUrl}/api/pixel/conversion`;
  const settings = JSON.stringify({ endpoint });

  try {
    // 1. Try create.
    const createRes = await admin.graphql(
      `#graphql
      mutation WebPixelCreate($webPixel: WebPixelInput!) {
        webPixelCreate(webPixel: $webPixel) {
          webPixel { id settings }
          userErrors { field message }
        }
      }`,
      { variables: { webPixel: { settings } } },
    );

    const createJson = (await createRes.json()) as {
      data?: {
        webPixelCreate?: {
          webPixel?: { id?: string; settings?: string };
          userErrors?: Array<{ field?: string[]; message?: string }>;
        };
      };
    };

    const createErrors =
      createJson.data?.webPixelCreate?.userErrors ?? [];
    const createdPixel = createJson.data?.webPixelCreate?.webPixel;

    if (createErrors.length === 0 && createdPixel?.id) {
      return data<ActionData>(
        {
          status: "ok",
          message: `Web Pixel creado correctamente. Endpoint: ${endpoint}`,
          webPixelId: createdPixel.id,
        },
        { status: 200 },
      );
    }

    const alreadySet = createErrors.some((e) =>
      /already.*set|already.*exist|taken/i.test(e.message ?? ""),
    );
    if (!alreadySet) {
      return data<ActionData>(
        {
          status: "error",
          message: "La mutación de creación devolvió errores.",
          userErrors: createErrors,
        },
        { status: 400 },
      );
    }

    // 2. Pixel already exists. Look it up via currentAppInstallation, then update.
    const lookupRes = await admin.graphql(
      `#graphql
      query CurrentAppInstallationPixel {
        currentAppInstallation {
          id
        }
      }`,
    );
    await lookupRes.json(); // we don't actually need the install id; using webPixels query instead

    const pixelsRes = await admin.graphql(
      `#graphql
      query WebPixels {
        webPixel {
          id
          settings
        }
      }`,
    );
    const pixelsJson = (await pixelsRes.json()) as {
      data?: { webPixel?: { id?: string; settings?: string } | null };
      errors?: unknown;
    };

    const existingId = pixelsJson.data?.webPixel?.id;
    if (!existingId) {
      return data<ActionData>(
        {
          status: "error",
          message:
            "El pixel ya existe pero no se pudo encontrar su ID para actualizarlo. Revisa los permisos de la app o contacta a soporte.",
        },
        { status: 500 },
      );
    }

    const updateRes = await admin.graphql(
      `#graphql
      mutation WebPixelUpdate($id: ID!, $webPixel: WebPixelInput!) {
        webPixelUpdate(id: $id, webPixel: $webPixel) {
          webPixel { id settings }
          userErrors { field message }
        }
      }`,
      { variables: { id: existingId, webPixel: { settings } } },
    );

    const updateJson = (await updateRes.json()) as {
      data?: {
        webPixelUpdate?: {
          webPixel?: { id?: string; settings?: string };
          userErrors?: Array<{ field?: string[]; message?: string }>;
        };
      };
    };

    const updateErrors =
      updateJson.data?.webPixelUpdate?.userErrors ?? [];
    const updatedPixel = updateJson.data?.webPixelUpdate?.webPixel;

    if (updateErrors.length > 0) {
      return data<ActionData>(
        {
          status: "error",
          message: "La mutación de actualización devolvió errores.",
          userErrors: updateErrors,
        },
        { status: 400 },
      );
    }

    return data<ActionData>(
      {
        status: "ok",
        message: `Web Pixel actualizado correctamente. Endpoint: ${endpoint}`,
        webPixelId: updatedPixel?.id,
      },
      { status: 200 },
    );
  } catch (e) {
    return data<ActionData>(
      {
        status: "error",
        message: e instanceof Error ? e.message : "Error desconocido",
      },
      { status: 500 },
    );
  }
};

export default function SetupPixel() {
  const actionData = useActionData<ActionData>();
  const navigation = useNavigation();
  const isSubmitting = navigation.state === "submitting";
  const [submitted, setSubmitted] = useState(false);

  return (
    <Page
      backAction={{ content: "Inicio", url: "/app" }}
      title="Registrar Web Pixel"
    >
      <BlockStack gap="400">
        <Card>
          <BlockStack gap="300">
            <Text as="h2" variant="headingMd">
              ¿Qué hace esto?
            </Text>
            <Text as="p">
              Registra el Web Pixel "affiliate-pixel" en esta tienda de
              Shopify, configurando el endpoint del backend que recibe los
              eventos de conversión.
            </Text>
            <Text as="p" tone="subdued">
              Normalmente esto ocurre automáticamente cuando se instala la app
              por primera vez. Úsalo solo si el pixel no aparece en
              <strong> Configuración → Eventos de cliente</strong>.
            </Text>
          </BlockStack>
        </Card>

        {actionData?.status === "ok" && (
          <Banner tone="success" title="Listo">
            <p>{actionData.message}</p>
            {actionData.webPixelId && (
              <p>ID del pixel: {actionData.webPixelId}</p>
            )}
          </Banner>
        )}

        {actionData?.status === "error" && (
          <Banner tone="critical" title="No se pudo registrar el pixel">
            <p>{actionData.message}</p>
            {actionData.userErrors && actionData.userErrors.length > 0 && (
              <List type="bullet">
                {actionData.userErrors.map((e, i) => (
                  <List.Item key={i}>
                    {e.field?.join(".") ?? "global"}: {e.message}
                  </List.Item>
                ))}
              </List>
            )}
          </Banner>
        )}

        <Card>
          <Form
            method="post"
            onSubmit={() => setSubmitted(true)}
          >
            <BlockStack gap="300">
              <Button
                variant="primary"
                submit
                loading={isSubmitting}
                disabled={isSubmitting || submitted}
              >
                Registrar Web Pixel
              </Button>
            </BlockStack>
          </Form>
        </Card>
      </BlockStack>
    </Page>
  );
}

export const headers: HeadersFunction = (headersArgs) => {
  return boundary.headers(headersArgs);
};
