"use client";

import { useState } from "react";
import { ChevronDown } from "lucide-react";
import ExecutionPanel from "./ExecutionPanel";
import MailInboxPanel from "./MailInboxPanel";
import DecisionCard from "./DecisionCard";
import MessageDetail from "./MessageDetail";
import OpenCasesPanel, { type CaseNav, type QueueFilter } from "./OpenCasesPanel";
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

  const handleOpenCase = (messageId: string) => {
    openCaseInUrl(messageId);
  };

  const handleCloseCase = () => {
    openCaseInUrl(null);
  };

  // The legacy case record is loaded only when the owner asks for it.
  // Remembered per case, so opening another case starts collapsed again.
  const [recordFor, setRecordFor] = useState<string | null>(null);

  /**
   * The open case: the decision card IS the case view; the older, full record
   * stays one click away for the rare look-up. Drawn by the queue in place of
   * the case's own card.
   */
  const renderCase = (id: string, nav: CaseNav) => {
    const showRecord = recordFor === id;
    return (
      <div id="active-case-detail" className="space-y-2">
        {/* A decision changes whose move it is: the queue is read again at once. */}
        <DecisionCard messageId={id} onClose={handleCloseCase} onDecided={() => window.dispatchEvent(new Event("cs-mail-refresh"))} next={nav.next} onToList={nav.toList} />
        <div className="rounded-xl border border-rule bg-surface">
          <button
            type="button"
            aria-expanded={showRecord}
            aria-controls="full-case-record"
            onClick={() => setRecordFor(showRecord ? null : id)}
            className="flex w-full items-center justify-between gap-3 rounded-xl px-4 py-2.5 text-left text-[13px] font-medium text-ink-2 hover:bg-surface-tint sm:px-6"
          >
            <span>Full case record</span>
            <ChevronDown size={16} className={showRecord ? "shrink-0 rotate-180 text-ink-3 transition-transform" : "shrink-0 text-ink-3 transition-transform"} />
          </button>
          {showRecord && (
            <div id="full-case-record" className="border-t border-rule p-3 sm:p-4">
              <MessageDetail messageId={id} onClose={handleCloseCase} />
            </div>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className="space-y-4">
      {/* 1. Primary block: open cases waiting for a reply; the open case unfolds inside it */}
      <OpenCasesPanel
        storeFilter={storeFilter}
        filter={queueFilter}
        onFilterChange={onQueueFilterChange}
        selectedCaseId={caseId}
        onOpenCase={handleOpenCase}
        renderCase={renderCase}
        onCloseCase={handleCloseCase}
      />

      {/* An open case has the screen to itself; the rest belongs to the list view. */}
      {!caseId && (
        <>
          {/* 2. Compact Seller Central cross-check line right below open cases */}
          <ScreenQueuePanel />

          {/* 3. Mail history archive (rows with messageId open the case too) */}
          <MailInboxPanel period={period} onOpenCase={handleOpenCase} />

          {/* 4. Preserved reply execution journal */}
          <ExecutionPanel />
        </>
      )}
    </div>
  );
}
