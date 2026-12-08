import { type NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";
import {
  applyPackagingAction,
  PACKAGING_SETTING_KEY,
  parsePackagingStore,
  serializePackagingStore,
  validatePackagingAction,
} from "@/lib/procurement/packaging-needs";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const row = await prisma.setting.findUnique({
      where: { key: PACKAGING_SETTING_KEY },
      select: { value: true },
    });
    const store = parsePackagingStore(row?.value);
    return NextResponse.json(
      { revision: store.revision, items: store.items },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : "Unknown error";
    console.error("[procurement/packaging GET]", e);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}

export async function PATCH(req: NextRequest) {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const validated = validatePackagingAction(body);
  if (!validated.ok) {
    return NextResponse.json({ error: validated.error }, { status: 400 });
  }

  try {
    const result = await prisma.$transaction(async (tx) => {
      const existing = await tx.setting.findUnique({
        where: { key: PACKAGING_SETTING_KEY },
        select: { value: true },
      });
      const current = parsePackagingStore(existing?.value);
      const applied = applyPackagingAction(current, validated.action);
      if (!applied.ok) return applied;

      await tx.setting.upsert({
        where: { key: PACKAGING_SETTING_KEY },
        create: {
          key: PACKAGING_SETTING_KEY,
          value: serializePackagingStore(applied.store),
        },
        update: {
          value: serializePackagingStore(applied.store),
        },
      });
      return applied;
    });

    if (!result.ok) {
      if (result.conflict) {
        return NextResponse.json(
          {
            error: result.error,
            conflict: true,
            revision: result.store.revision,
            items: result.store.items,
          },
          { status: 409, headers: { "Cache-Control": "private, no-store" } },
        );
      }
      return NextResponse.json({ error: result.error }, { status: 400 });
    }

    return NextResponse.json(
      { revision: result.store.revision, items: result.store.items, item: result.item },
      { headers: { "Cache-Control": "private, no-store" } },
    );
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : "Unknown error";
    console.error("[procurement/packaging PATCH]", e);
    return NextResponse.json({ error: msg }, { status: 500 });
  }
}
