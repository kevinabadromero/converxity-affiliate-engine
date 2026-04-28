# BUGFIX Fase 3 — Redirect a confirmationUrl debe salir del iframe

> Léelo completo. Implementa los cambios en orden estricto. La Fase 3 está casi completa, solo falta el redirect correctamente.

---

## Síntoma observado

Tras instalar la app, el `afterAuth` (o el loader de `/app`) llama `ensureSubscription` y obtiene un `confirmationUrl` válido (no hay errores en los logs del server, devuelve 302). El navegador queda con un iframe roto que muestra:

```
Unsafe attempt to load URL https://admin.shopify.com/store/.../charges/353695301633/...
from frame with URL chrome-error://chromewebdata/
Refused to display 'https://admin.shopify.com/' in a frame because it set 'X-Frame-Options' to 'deny'.
```

## Causa

Shopify exige que la redirección al `confirmationUrl` (la pantalla de aprobación de la subscription) sea **top-level**, fuera del iframe del admin embebido. Un `redirect()` normal de React Router se ejecuta dentro del iframe, y el navegador lo bloquea por X-Frame-Options.

## Solución

Hay dos partes:

1. El loader de `app/routes/app.tsx` ya NO debe hacer `redirect(confirmationUrl)`. En su lugar, debe **devolver la URL como dato** para que el componente la maneje en el cliente.
2. El componente debe usar **App Bridge** (`Redirect.Action.REMOTE`) o un `<meta http-equiv="refresh">` con `target="_top"` para escapar del iframe.

Vamos por la opción más confiable y simple: header de re-autorización que el template del Shopify React Router ya entiende.

---

## Pasos

### Paso 1 — Lee el archivo actual

```bash
cat app/routes/app.tsx
```

Identifica el `loader`. Verás algo como:

```ts
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session, admin } = await authenticate.admin(request);
  const shop = await getOrCreateShop(session.shop);
  const appUrl = process.env.SHOPIFY_APP_URL ?? "https://affiliates.auraux.dev";

  const { confirmationUrl, alreadyActive } = await ensureSubscription(
    admin, shop.id, appUrl
  );

  if (!alreadyActive && confirmationUrl) {
    return redirect(confirmationUrl);  // ← esto es el bug
  }

  // ...resto del loader
};
```

### Paso 2 — Cambiar el redirect a un header especial

Reemplaza el bloque `if (!alreadyActive && confirmationUrl)` por esto:

```ts
if (!alreadyActive && confirmationUrl) {
  // Top-level redirect via App Bridge — escapes the embedded admin iframe.
  // The X-Shopify-API-Request-Failure-Reauthorize-Url header tells App Bridge
  // to perform a top-level redirect, breaking out of the iframe.
  throw new Response(null, {
    status: 302,
    headers: {
      "X-Shopify-API-Request-Failure-Reauthorize-Url": confirmationUrl,
      Location: confirmationUrl,
    },
  });
}
```

**Por qué funciona:** El template de Shopify React Router App incluye un boundary que intercepta esta respuesta y hace el redirect correctamente vía App Bridge. Es el patrón documentado por Shopify para estos casos.

### Paso 3 — Si el paso 2 NO arregla (fallback con App Bridge cliente)

Si después del cambio del paso 2 sigues viendo el iframe roto, implementa el fallback con App Bridge directamente:

#### 3.1 — Loader retorna data (no redirect)

```ts
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session, admin } = await authenticate.admin(request);
  const shop = await getOrCreateShop(session.shop);
  const appUrl = process.env.SHOPIFY_APP_URL ?? "https://affiliates.auraux.dev";

  const { confirmationUrl, alreadyActive } = await ensureSubscription(
    admin, shop.id, appUrl
  );

  return {
    needsBillingApproval: !alreadyActive && confirmationUrl ? confirmationUrl : null,
    apiKey: process.env.SHOPIFY_API_KEY ?? "",
  };
};
```

#### 3.2 — Componente dispara redirect via App Bridge

En el mismo archivo, el componente default export. Si ya hay un componente con NavMenu, agrega esta lógica al inicio:

```tsx
import { useEffect } from "react";
import { useLoaderData } from "react-router";

export default function App() {
  const data = useLoaderData<typeof loader>();

  useEffect(() => {
    if (data?.needsBillingApproval) {
      // App Bridge global — escapes iframe
      if (typeof window !== "undefined" && (window as any).shopify) {
        (window as any).shopify.redirect.toRemote({ url: data.needsBillingApproval });
      } else {
        // Fallback: top-level redirect from inside the iframe
        if (window.top) {
          window.top.location.href = data.needsBillingApproval;
        } else {
          window.location.href = data.needsBillingApproval;
        }
      }
    }
  }, [data]);

  if (data?.needsBillingApproval) {
    return (
      <div style={{ padding: 24 }}>
        <p>Redirigiendo a la aprobación de suscripción...</p>
      </div>
    );
  }

  // ...resto del JSX original (NavMenu, Outlet, etc.)
}
```

**Importante:** este patrón usa el `window.shopify` global que App Bridge inyecta automáticamente cuando la app está embebida. No requiere imports adicionales.

### Paso 4 — Verificar

1. Reinicia `npm run dev` (Ctrl+C y vuelve a `PORT=6633 npm run dev`).
2. Recarga la app desde el admin de Shopify (o reinstala con `--reset` si hace falta).
3. Esperado:
   - Si el merchant NO tiene subscription activa → el browser hace top-level redirect a `admin.shopify.com/store/.../charges/.../confirm_recurring_application_charge`.
   - Aparece la pantalla de "Approve subscription" con el cap de USD 100/mes y badge de "Test charge".
   - Click Approve → redirige a `/app/billing/return` → de ahí a `/app` (dashboard).

---

## Criterios de aceptación

- [ ] Tras instalación o refresh de `/app` en una shop sin subscription activa, el browser hace **top-level redirect** (no se queda en iframe roto).
- [ ] Aparece la pantalla nativa de Shopify "Approve subscription" mostrando los términos del plan.
- [ ] Click Approve → redirige correctamente a `/app/billing/return` → `/app`.
- [ ] La consola del browser ya NO muestra `Unsafe attempt to load URL` ni `X-Frame-Options: deny`.
- [ ] En BD: `Shop.subscriptionId` queda poblado con el GID del AppSubscriptionLineItem.

---

## Cómo me cuentas que terminaste

Cuando los criterios pasen:

> "Bugfix billing redirect aplicado. Subscription approval flow funcionando."

Si el paso 2 (header) no funciona y tienes que ir al paso 3 (App Bridge cliente), avisa qué pasó con el paso 2 antes de pasar al 3.

Si nada funciona y el iframe sigue roto:
- Pega el contenido completo de `app/routes/app.tsx` actual.
- Pega los logs del server (debe haber un 302 con header de location al confirmationUrl).
- Captura del DevTools console del browser (Network tab → click en el request a `/app` → headers de respuesta).
