-- CreateTable
CREATE TABLE "AdjustmentLedgerPenalty" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "storeId" TEXT NOT NULL,
    "transactionId" TEXT NOT NULL,
    "postedUtc" TEXT,
    "dateEt" TEXT,
    "orderId" TEXT,
    "amountCents" INTEGER NOT NULL,
    "labelPaidCents" INTEGER,
    "carrierChargeCents" INTEGER,
    "carrier" TEXT,
    "tracking" TEXT,
    "declared" TEXT,
    "audited" TEXT,
    "cls" TEXT,
    "pattern" TEXT,
    "disputable" TEXT,
    "reason" TEXT,
    "precedent" TEXT,
    "caseIds" TEXT,
    "statusRaw" TEXT,
    "state" TEXT,
    "creditTx" TEXT,
    "creditDate" TEXT,
    "firstSeenEt" TEXT,
    "source" TEXT,
    "removedAt" DATETIME,
    "syncedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "AdjustmentLedgerCredit" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "storeId" TEXT NOT NULL,
    "transactionId" TEXT NOT NULL,
    "postedUtc" TEXT,
    "dateEt" TEXT,
    "amountCents" INTEGER NOT NULL,
    "kind" TEXT,
    "matchedOrder" TEXT,
    "matchedIn" TEXT,
    "firstSeenEt" TEXT,
    "removedAt" DATETIME,
    "syncedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL
);

-- CreateTable
CREATE TABLE "AdjustmentLedgerQueueRow" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "storeId" TEXT NOT NULL,
    "rowNo" INTEGER NOT NULL,
    "orderId" TEXT,
    "date" TEXT,
    "carrier" TEXT,
    "cls" TEXT,
    "amountCents" INTEGER,
    "tracking" TEXT,
    "declared" TEXT,
    "audited" TEXT,
    "storeName" TEXT,
    "vps" TEXT,
    "caseIds" TEXT,
    "statusRaw" TEXT,
    "syncedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateTable
CREATE TABLE "AdjustmentLedgerSource" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "storeId" TEXT NOT NULL,
    "sourceId" TEXT NOT NULL,
    "mtimeUtc" DATETIME,
    "rows" INTEGER NOT NULL DEFAULT 0,
    "badRows" INTEGER NOT NULL DEFAULT 0,
    "status" TEXT NOT NULL,
    "error" TEXT,
    "receivedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- CreateTable
CREATE TABLE "AdjustmentCase" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    "storeId" TEXT NOT NULL,
    "caseId" TEXT NOT NULL,
    "parentCaseId" TEXT,
    "attemptNo" INTEGER NOT NULL DEFAULT 1,
    "status" TEXT NOT NULL,
    "channel" TEXT,
    "pattern" TEXT,
    "groundKey" TEXT,
    "groundVersion" INTEGER,
    "amazonAgent" TEXT,
    "filedAt" DATETIME,
    "lastAmazonReplyAt" DATETIME,
    "lastOurReplyAt" DATETIME,
    "nextActionAt" DATETIME,
    "nextActionType" TEXT,
    "reopenDeadlineAt" DATETIME,
    "creditDueAt" DATETIME,
    "claimedCents" INTEGER NOT NULL DEFAULT 0,
    "creditedCents" INTEGER NOT NULL DEFAULT 0,
    "probableCents" INTEGER NOT NULL DEFAULT 0,
    "lineCount" INTEGER NOT NULL DEFAULT 0,
    "statusSource" TEXT NOT NULL DEFAULT 'IMPORT',
    "statusRaw" TEXT,
    "notes" TEXT
);

-- CreateTable
CREATE TABLE "AdjustmentCaseLine" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "caseRowId" TEXT NOT NULL,
    "storeId" TEXT NOT NULL,
    "transactionId" TEXT NOT NULL,
    "orderId" TEXT,
    "amountCents" INTEGER NOT NULL,
    "isCurrent" BOOLEAN NOT NULL DEFAULT false,
    "outcome" TEXT NOT NULL DEFAULT 'OPEN',
    CONSTRAINT "AdjustmentCaseLine_caseRowId_fkey" FOREIGN KEY ("caseRowId") REFERENCES "AdjustmentCase" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "AdjustmentCaseEvent" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "caseRowId" TEXT NOT NULL,
    "at" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "type" TEXT NOT NULL,
    "amazonAgent" TEXT,
    "messageRef" TEXT,
    "summary" TEXT,
    "sourceType" TEXT,
    CONSTRAINT "AdjustmentCaseEvent_caseRowId_fkey" FOREIGN KEY ("caseRowId") REFERENCES "AdjustmentCase" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateTable
CREATE TABLE "AdjustmentCreditAllocation" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "storeId" TEXT NOT NULL,
    "allocKey" TEXT NOT NULL,
    "creditTx" TEXT NOT NULL,
    "penaltyTx" TEXT,
    "caseId" TEXT,
    "cents" INTEGER NOT NULL,
    "method" TEXT NOT NULL,
    "confidence" TEXT NOT NULL,
    "evidence" TEXT
);

-- CreateTable
CREATE TABLE "AdjustmentJob" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" DATETIME NOT NULL,
    "storeId" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'READY',
    "dedupeKey" TEXT NOT NULL,
    "caseId" TEXT,
    "parentCaseId" TEXT,
    "pattern" TEXT,
    "groundKey" TEXT,
    "attemptNo" INTEGER,
    "orderIds" TEXT NOT NULL,
    "transactions" TEXT NOT NULL,
    "amountCents" INTEGER NOT NULL DEFAULT 0,
    "subject" TEXT,
    "body" TEXT,
    "bodySha256" TEXT,
    "dueAt" DATETIME,
    "priority" INTEGER NOT NULL DEFAULT 50,
    "mode" TEXT NOT NULL DEFAULT 'STOP_BEFORE_SUBMIT',
    "claimToken" TEXT,
    "claimedAt" DATETIME,
    "claimedBy" TEXT,
    "resultCaseId" TEXT,
    "resultNote" TEXT,
    "evidenceRef" TEXT,
    "completedAt" DATETIME
);

-- CreateTable
CREATE TABLE "AdjustmentKpiSnapshot" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "storeId" TEXT NOT NULL,
    "hourKey" TEXT NOT NULL,
    "capturedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "metrics" TEXT NOT NULL
);

-- CreateIndex
CREATE INDEX "AdjustmentLedgerPenalty_storeId_dateEt_idx" ON "AdjustmentLedgerPenalty"("storeId", "dateEt");

-- CreateIndex
CREATE INDEX "AdjustmentLedgerPenalty_storeId_state_idx" ON "AdjustmentLedgerPenalty"("storeId", "state");

-- CreateIndex
CREATE INDEX "AdjustmentLedgerPenalty_orderId_idx" ON "AdjustmentLedgerPenalty"("orderId");

-- CreateIndex
CREATE UNIQUE INDEX "AdjustmentLedgerPenalty_storeId_transactionId_key" ON "AdjustmentLedgerPenalty"("storeId", "transactionId");

-- CreateIndex
CREATE INDEX "AdjustmentLedgerCredit_storeId_dateEt_idx" ON "AdjustmentLedgerCredit"("storeId", "dateEt");

-- CreateIndex
CREATE UNIQUE INDEX "AdjustmentLedgerCredit_storeId_transactionId_key" ON "AdjustmentLedgerCredit"("storeId", "transactionId");

-- CreateIndex
CREATE INDEX "AdjustmentLedgerQueueRow_storeId_orderId_idx" ON "AdjustmentLedgerQueueRow"("storeId", "orderId");

-- CreateIndex
CREATE UNIQUE INDEX "AdjustmentLedgerQueueRow_storeId_rowNo_key" ON "AdjustmentLedgerQueueRow"("storeId", "rowNo");

-- CreateIndex
CREATE UNIQUE INDEX "AdjustmentLedgerSource_storeId_sourceId_key" ON "AdjustmentLedgerSource"("storeId", "sourceId");

-- CreateIndex
CREATE INDEX "AdjustmentCase_storeId_status_idx" ON "AdjustmentCase"("storeId", "status");

-- CreateIndex
CREATE INDEX "AdjustmentCase_nextActionAt_idx" ON "AdjustmentCase"("nextActionAt");

-- CreateIndex
CREATE UNIQUE INDEX "AdjustmentCase_storeId_caseId_key" ON "AdjustmentCase"("storeId", "caseId");

-- CreateIndex
CREATE INDEX "AdjustmentCaseLine_storeId_transactionId_idx" ON "AdjustmentCaseLine"("storeId", "transactionId");

-- CreateIndex
CREATE UNIQUE INDEX "AdjustmentCaseLine_caseRowId_transactionId_key" ON "AdjustmentCaseLine"("caseRowId", "transactionId");

-- CreateIndex
CREATE INDEX "AdjustmentCaseEvent_caseRowId_at_idx" ON "AdjustmentCaseEvent"("caseRowId", "at");

-- CreateIndex
CREATE UNIQUE INDEX "AdjustmentCaseEvent_caseRowId_messageRef_key" ON "AdjustmentCaseEvent"("caseRowId", "messageRef");

-- CreateIndex
CREATE INDEX "AdjustmentCreditAllocation_storeId_creditTx_idx" ON "AdjustmentCreditAllocation"("storeId", "creditTx");

-- CreateIndex
CREATE INDEX "AdjustmentCreditAllocation_storeId_penaltyTx_idx" ON "AdjustmentCreditAllocation"("storeId", "penaltyTx");

-- CreateIndex
CREATE UNIQUE INDEX "AdjustmentCreditAllocation_allocKey_key" ON "AdjustmentCreditAllocation"("allocKey");

-- CreateIndex
CREATE UNIQUE INDEX "AdjustmentJob_dedupeKey_key" ON "AdjustmentJob"("dedupeKey");

-- CreateIndex
CREATE INDEX "AdjustmentJob_storeId_status_priority_idx" ON "AdjustmentJob"("storeId", "status", "priority");

-- CreateIndex
CREATE INDEX "AdjustmentJob_type_status_idx" ON "AdjustmentJob"("type", "status");

-- CreateIndex
CREATE INDEX "AdjustmentKpiSnapshot_storeId_capturedAt_idx" ON "AdjustmentKpiSnapshot"("storeId", "capturedAt");

-- CreateIndex
CREATE UNIQUE INDEX "AdjustmentKpiSnapshot_storeId_hourKey_key" ON "AdjustmentKpiSnapshot"("storeId", "hourKey");

