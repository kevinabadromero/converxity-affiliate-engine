import type { Shop } from "@prisma/client";
import db from "../db.server";

export async function getOrCreateShop(shopDomain: string): Promise<Shop> {
  return db.shop.upsert({
    where: { domain: shopDomain },
    update: {},
    create: { domain: shopDomain },
  });
}
