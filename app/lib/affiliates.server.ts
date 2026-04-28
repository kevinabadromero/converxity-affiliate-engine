import { Decimal } from "decimal.js";
import { Prisma, type Affiliate } from "@prisma/client";
import db from "../db.server";

export type AffiliateInput = {
  code: string;
  name: string;
  commissionRatePercent: number;
};

export type AffiliateValidationErrors = {
  code?: string;
  name?: string;
  commissionRate?: string;
  _form?: string;
};

export class AffiliateUniqueCodeError extends Error {
  code = "UNIQUE_CODE" as const;
  constructor(message = "Ya existe un afiliado con ese código.") {
    super(message);
  }
}

const CODE_REGEX = /^[A-Z0-9_-]+$/;

export function validateAffiliateInput(
  input: AffiliateInput,
): AffiliateValidationErrors | null {
  const errors: AffiliateValidationErrors = {};

  const code = (input.code ?? "").trim().toUpperCase();
  if (!code) {
    errors.code = "El código es obligatorio.";
  } else if (code.length < 3 || code.length > 50) {
    errors.code = "El código debe tener entre 3 y 50 caracteres.";
  } else if (!CODE_REGEX.test(code)) {
    errors.code = "Solo se permiten letras, números, guiones y guiones bajos.";
  }

  const name = (input.name ?? "").trim();
  if (!name) {
    errors.name = "El nombre es obligatorio.";
  } else if (name.length > 100) {
    errors.name = "El nombre no puede superar los 100 caracteres.";
  }

  const rate = input.commissionRatePercent;
  if (rate === null || rate === undefined || Number.isNaN(rate)) {
    errors.commissionRate = "Ingresa un número válido.";
  } else if (rate <= 0) {
    errors.commissionRate = "La comisión debe ser mayor a 0.";
  } else if (rate > 100) {
    errors.commissionRate = "La comisión no puede ser mayor a 100.";
  } else {
    const decimals = rate.toString().split(".")[1];
    if (decimals && decimals.length > 2) {
      errors.commissionRate = "Máximo 2 decimales.";
    }
  }

  return Object.keys(errors).length > 0 ? errors : null;
}

export async function listAffiliates(shopId: string) {
  return db.affiliate.findMany({
    where: { shopId },
    orderBy: { createdAt: "desc" },
  });
}

export async function getAffiliate(shopId: string, affiliateId: string) {
  return db.affiliate.findFirst({
    where: { id: affiliateId, shopId },
  });
}

export async function createAffiliate(
  shopId: string,
  input: AffiliateInput,
): Promise<Affiliate> {
  const code = input.code.trim().toUpperCase();
  const name = input.name.trim();
  const commissionRate = new Decimal(input.commissionRatePercent)
    .div(100)
    .toFixed(4);

  try {
    return await db.affiliate.create({
      data: {
        shopId,
        code,
        name,
        commissionRate,
      },
    });
  } catch (e) {
    if (
      e instanceof Prisma.PrismaClientKnownRequestError &&
      e.code === "P2002"
    ) {
      throw new AffiliateUniqueCodeError();
    }
    throw e;
  }
}

export async function updateAffiliate(
  shopId: string,
  affiliateId: string,
  input: Partial<AffiliateInput> & { active?: boolean },
): Promise<Affiliate> {
  const existing = await db.affiliate.findFirst({
    where: { id: affiliateId, shopId },
  });
  if (!existing) {
    throw new Error("Afiliado no encontrado.");
  }

  const data: Prisma.AffiliateUpdateInput = {};
  if (input.name !== undefined) {
    data.name = input.name.trim();
  }
  if (input.commissionRatePercent !== undefined) {
    data.commissionRate = new Decimal(input.commissionRatePercent)
      .div(100)
      .toFixed(4);
  }
  if (input.active !== undefined) {
    data.active = input.active;
  }

  return db.affiliate.update({
    where: { id: affiliateId },
    data,
  });
}

export async function deleteOrDeactivateAffiliate(
  shopId: string,
  affiliateId: string,
): Promise<{ deleted: boolean; deactivated: boolean }> {
  const existing = await db.affiliate.findFirst({
    where: { id: affiliateId, shopId },
  });
  // Idempotent: if it's already gone, treat as a successful delete.
  if (!existing) {
    return { deleted: true, deactivated: false };
  }

  const salesCount = await db.sale.count({ where: { affiliateId } });
  if (salesCount > 0) {
    await db.affiliate.update({
      where: { id: affiliateId },
      data: { active: false },
    });
    return { deleted: false, deactivated: true };
  }

  await db.affiliate.delete({ where: { id: affiliateId } });
  return { deleted: true, deactivated: false };
}
