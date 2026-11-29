"use client";

import { useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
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
        // The case opens from its first line: who, the deadline, the facts.
        detailRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
      });
    }
  };

  const handleCloseCase = () => {
    openCaseInUrl(null);
  };

  // The legacy case record is loaded only when the owner asks for it.
  // Remembered per case, so opening another case starts collapsed again.
  const [recordFor, setRecordFor] = useState<string | null>(null);
  const showRecord = Boolean(caseId && recordFor === caseId);

  return (
    <div className="space-y-4">
      {caseId && (
        <div ref={detailRef} id="active-case-detail" className="scroll-mt-4 space-y-4">
          {/* The decision card IS the case view. The older, full record of the
              case stays one click away for the rare look-up. */}
          <DecisionCard messageId={caseId} onClose={handleCloseCase} />
          <div className="rounded-[14px] border border-rule bg-surface">
            <button
              type="button"
              aria-expanded={showRecord}
              aria-controls="full-case-record"
              onClick={() => setRecordFor(showRecord ? null : caseId)}
              className="flex w-full items-center justify-between gap-3 rounded-[14px] px-5 py-3.5 text-left text-[13.5px] font-medium text-ink-2 hover:bg-surface-tint sm:px-7"
            >
              <span>Full case record</span>
              <ChevronDown size={16} className={showRecord ? "shrink-0 rotate-180 text-ink-3 transition-transform" : "shrink-0 text-ink-3 transition-transform"} />
            </button>
            {showRecord && (
              <div id="full-case-record" className="border-t border-rule p-3 sm:p-4">
                <MessageDetail messageId={caseId} onClose={handleCloseCase} />
              </div>
            )}
          </div>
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
