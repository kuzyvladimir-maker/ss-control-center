"use client";

import { useRef } from "react";
import ExecutionPanel from "./ExecutionPanel";
import MailInboxPanel from "./MailInboxPanel";
import DecisionCard from "./DecisionCard";
import MessageDetail from "./MessageDetail";
import OpenCasesPanel, { type QueueFilter } from "./OpenCasesPanel";
import ScreenQueuePanel from "./ScreenQueuePanel";
import { openCaseInUrl, useSelectedCaseId } from "./case-navigation";

interface MessagesTabProps {
  period?: number;
  storeFilter?: string;
  queueFilter?: QueueFilter;
  onQueueFilterChange?: (filter: QueueFilter) => void;
}

export default function MessagesTab({
  period = 30,
  storeFilter = "all",
  queueFilter = "all",
  onQueueFilterChange,
}: MessagesTabProps) {
  const caseId = useSelectedCaseId();
  const detailRef = useRef<HTMLDivElement | null>(null);

  const handleOpenCase = (messageId: string) => {
    openCaseInUrl(messageId);
    if (typeof window !== "undefined" && typeof window.requestAnimationFrame === "function") {
      window.requestAnimationFrame(() => {
        detailRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      });
    }
  };

  const handleCloseCase = () => {
    openCaseInUrl(null);
  };

  return (
    <div className="space-y-4">
      {caseId && (
        <div ref={detailRef} id="active-case-detail" className="space-y-4">
          {/* The owner's decision comes first; the full case detail follows. */}
          <DecisionCard messageId={caseId} />
          <MessageDetail messageId={caseId} onClose={handleCloseCase} />
        </div>
      )}

      {/* 1. Primary block: open cases waiting for a reply */}
      <OpenCasesPanel
        storeFilter={storeFilter}
        filter={queueFilter}
        onFilterChange={onQueueFilterChange}
        selectedCaseId={caseId}
        onOpenCase={handleOpenCase}
      />

      {/* 2. Compact Seller Central cross-check line right below open cases */}
      <ScreenQueuePanel />

      {/* 3. Mail history archive (rows with messageId open the case too) */}
      <MailInboxPanel period={period} onOpenCase={handleOpenCase} />

      {/* 4. Preserved reply execution journal */}
      <ExecutionPanel />
    </div>
  );
}
