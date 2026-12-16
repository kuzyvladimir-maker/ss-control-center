/** GET /api/adjustments/jobs?status=READY — задания решателя с полными текстами. */
import { NextRequest, NextResponse } from "next/server";
import { prisma } from "@/lib/prisma";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  const status = request.nextUrl.searchParams.get("status");
  const jobs = await prisma.adjustmentJob.findMany({
    where: { storeId: "store1", ...(status ? { status } : {}) },
    orderBy: [{ priority: "asc" }, { createdAt: "asc" }],
    take: 200,
  });
  return NextResponse.json({ jobs: jobs.map((j) => ({ ...j, orderIds: JSON.parse(j.orderIds), transactions: JSON.parse(j.transactions), claimToken: undefined })) });
}
