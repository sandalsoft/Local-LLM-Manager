import React, { useEffect, useState } from "react";
import { AlertTriangle, CheckCircle2, Loader2, ShieldAlert, X } from "lucide-react";
import {
  api,
  BLACKLIST_REMOVAL_ACK_PHRASE,
  isValidBlacklistRemovalAck,
  type BlacklistEntry,
  type BlacklistTargetKind,
} from "../api.js";

export function blacklistKindBadgeClasses(kind: BlacklistTargetKind): string {
  switch (kind) {
    case "model":
      return "border-rose-500/40 bg-rose-500/15 text-rose-300";
    case "repo":
      return "border-violet-500/40 bg-violet-500/15 text-violet-300";
    case "user":
      return "border-amber-500/40 bg-amber-500/15 text-amber-300";
  }
}

interface BlacklistRemovalModalProps {
  readonly open: boolean;
  readonly entriesToRemove: readonly BlacklistEntry[];
  readonly optionalRelatedEntries?: readonly BlacklistEntry[];
  readonly onClose: () => void;
  readonly onRemoved: (removedIds: readonly string[]) => void;
}

export const BlacklistRemovalModal: React.FC<BlacklistRemovalModalProps> = ({
  open,
  entriesToRemove,
  optionalRelatedEntries = [],
  onClose,
  onRemoved,
}) => {
  const [ackInput, setAckInput] = useState("");
  const [selectedRelatedIds, setSelectedRelatedIds] = useState<string[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      setAckInput("");
      setSelectedRelatedIds([]);
      setSubmitting(false);
      setErrorMsg(null);
    }
  }, [open, entriesToRemove]);

  if (!open || entriesToRemove.length === 0) return null;

  const ackMatched = isValidBlacklistRemovalAck(ackInput);

  const toggleRelated = (id: string) => {
    setSelectedRelatedIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
  };

  const handleConfirmRemoval = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!ackMatched || submitting) return;
    setSubmitting(true);
    setErrorMsg(null);
    try {
      const ids = Array.from(
        new Set([...entriesToRemove.map((entry) => entry.id), ...selectedRelatedIds]),
      );
      const res = await api.removeBlacklistEntries(ids, ackInput);
      onRemoved(res.removedIds);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
      setSubmitting(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="blacklist-removal-title"
      className="fixed inset-0 z-[60] flex items-center justify-center bg-black/80 p-4 backdrop-blur-xs"
    >
      <div className="w-full max-w-lg rounded-2xl border border-rose-500/40 bg-slate-950 p-6 shadow-2xl shadow-rose-950/30">
        <div className="flex items-start justify-between gap-3 border-b border-slate-800 pb-4">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-rose-500/20 text-rose-400">
              <ShieldAlert className="h-5 w-5" />
            </div>
            <div>
              <h2
                id="blacklist-removal-title"
                className="text-base font-semibold text-white"
              >
                Remove from Download Blacklist
              </h2>
              <p className="text-xs text-slate-400">
                Explicit typed acknowledgment is required so a mis-click cannot
                accidentally unblock and download a blacklisted item.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-white"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        <form onSubmit={(e) => void handleConfirmRemoval(e)} className="mt-4 space-y-4">
          <div className="rounded-xl border border-slate-800 bg-slate-900/70 p-3">
            <p className="text-xs font-medium text-slate-300">
              Blacklist rule{entriesToRemove.length > 1 ? "s" : ""} to be removed:
            </p>
            <ul className="mt-2 space-y-1.5">
              {entriesToRemove.map((entry) => (
                <li
                  key={entry.id}
                  className="flex flex-wrap items-center gap-2 text-xs"
                >
                  <span
                    className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase ${blacklistKindBadgeClasses(entry.kind)}`}
                  >
                    {entry.kind}
                  </span>
                  <span className="font-mono font-medium text-white">
                    {entry.target}
                  </span>
                </li>
              ))}
            </ul>

            {optionalRelatedEntries.length > 0 && (
              <div className="mt-3 border-t border-slate-800 pt-2.5">
                <p className="text-[11px] font-medium text-slate-400">
                  Related cascaded rules (check to also remove):
                </p>
                <div className="mt-1.5 space-y-1.5">
                  {optionalRelatedEntries.map((rel) => (
                    <label
                      key={rel.id}
                      className="flex cursor-pointer items-center gap-2 text-xs text-slate-300"
                    >
                      <input
                        type="checkbox"
                        checked={selectedRelatedIds.includes(rel.id)}
                        onChange={() => toggleRelated(rel.id)}
                        className="rounded border-slate-700 bg-slate-950 text-rose-500"
                      />
                      <span
                        className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase ${blacklistKindBadgeClasses(rel.kind)}`}
                      >
                        {rel.kind}
                      </span>
                      <span className="font-mono">{rel.target}</span>
                    </label>
                  ))}
                </div>
              </div>
            )}
          </div>

          <div className="rounded-xl border border-amber-500/30 bg-amber-950/20 p-3.5 text-xs">
            <p className="text-slate-300">
              To confirm removal, type the following phrase into the input below:
            </p>
            <p className="mt-2 select-none rounded-lg border border-slate-800 bg-slate-950 px-3 py-2 font-mono text-xs font-semibold text-amber-300">
              {BLACKLIST_REMOVAL_ACK_PHRASE}
            </p>

            <input
              type="text"
              autoFocus
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="off"
              spellCheck={false}
              value={ackInput}
              onChange={(e) => setAckInput(e.target.value)}
              placeholder="Type the exact acknowledgment phrase above..."
              className="mt-2.5 w-full rounded-xl border border-slate-700 bg-slate-900 px-3 py-2 text-xs text-white placeholder:text-slate-500 focus:border-rose-500 focus:outline-hidden"
            />

            <div className="mt-2 flex items-center gap-1.5 text-[11px]">
              {ackMatched ? (
                <span className="inline-flex items-center gap-1 text-emerald-400">
                  <CheckCircle2 className="h-3.5 w-3.5" /> Acknowledgment verified
                </span>
              ) : (
                <span className="text-slate-500">
                  Button remains locked until the full acknowledgment phrase matches.
                </span>
              )}
            </div>
          </div>

          {errorMsg && (
            <div className="flex items-center gap-2 rounded-xl border border-rose-500/40 bg-rose-500/10 p-3 text-xs text-rose-300">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              <span>{errorMsg}</span>
            </div>
          )}

          <div className="flex items-center justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={onClose}
              className="rounded-xl border border-slate-700 bg-slate-900 px-4 py-2 text-xs font-medium text-slate-300 hover:bg-slate-800"
            >
              Keep Blacklisted
            </button>
            <button
              type="submit"
              disabled={!ackMatched || submitting}
              className="inline-flex items-center gap-1.5 rounded-xl bg-rose-600 px-4 py-2 text-xs font-semibold text-white hover:bg-rose-500 disabled:cursor-not-allowed disabled:opacity-40"
            >
              {submitting && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              Remove from Blacklist
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};
