"use client";

/**
 * The reply to the buyer: the Russian translation the owner reads next to the
 * English text that is actually sent. The English side is the editor; it grows
 * with its text, so the whole reply is always visible.
 */
import { useEffect, useRef } from "react";
import { RotateCcw } from "lucide-react";
import { cn } from "@/lib/utils";

const PROSE = "text-[14px] leading-[1.55] text-ink";

export default function DecisionCardReply({
  text,
  onChange,
  draft,
  translation,
  translationMatches,
  readOnly,
}: {
  text: string;
  onChange: (value: string) => void;
  /** The hub's proposed English text — what the translation was made from. */
  draft: string;
  translation: string | null;
  translationMatches: boolean;
  readOnly: boolean;
}) {
  const area = useRef<HTMLTextAreaElement | null>(null);
  const edited = text.trim() !== draft.trim();

  // Fit the editor to its text (no inner scrollbar, no clipped last line).
  useEffect(() => {
    const el = area.current;
    if (!el) return;
    const fit = () => {
      el.style.height = "0px";
      el.style.height = `${el.scrollHeight + 2}px`;
    };
    fit();
    if (typeof ResizeObserver === "undefined") return;
    let width = el.clientWidth;
    const observer = new ResizeObserver(() => {
      if (el.clientWidth !== width) {
        width = el.clientWidth;
        fit();
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [text]);

  return (
    <div className={cn("grid gap-x-5 gap-y-4", translation && "lg:grid-cols-2")}>
      {translation && (
        <div className="min-w-0">
          <div className="flex h-6 items-center justify-between gap-3">
            <span className="text-[12.5px] font-semibold text-ink">In Russian</span>
            <span className="text-[12px] text-ink-3">for you — not sent</span>
          </div>
          <div className={cn("mt-1.5 whitespace-pre-wrap rounded-xl bg-surface-tint px-4 py-3", PROSE)}>{translation}</div>
          {edited && !translationMatches && <p className="mt-2 text-[12.5px] text-warn-strong">This is the translation of the proposed draft. It does not follow your edits to the English text.</p>}
        </div>
      )}
      <div className="min-w-0">
        <div className="flex h-6 items-center justify-between gap-3">
          <span className="text-[12.5px] font-semibold text-ink">In English</span>
          <span className="flex items-center gap-3 text-[12px] text-ink-3">
            {edited && !readOnly && (
              <button type="button" onClick={() => onChange(draft)} className="inline-flex items-center gap-1 font-medium text-green hover:underline">
                <RotateCcw size={12} /> Back to the draft
              </button>
            )}
            {readOnly ? "goes to the buyer" : edited ? "your text goes to the buyer" : "goes to the buyer — edit if needed"}
          </span>
        </div>
        <textarea
          ref={area}
          aria-label="Reply to the buyer, English"
          value={text}
          onChange={(e) => onChange(e.target.value)}
          readOnly={readOnly}
          spellCheck
          rows={Math.max(6, text.split("\n").length + Math.ceil(text.length / 90))}
          className={cn(
            "mt-1.5 block w-full resize-none overflow-hidden rounded-xl border bg-surface px-4 py-3 font-sans",
            PROSE,
            readOnly ? "border-rule" : "border-rule-strong shadow-[inset_0_1px_2px_rgba(21,32,27,0.04)] focus:border-green-mid focus:outline-none focus:ring-2 focus:ring-green-soft2",
          )}
        />
      </div>
    </div>
  );
}
