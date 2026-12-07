import React, { useMemo, useState } from "react";
import {
  AlertTriangle,
  Ban,
  CheckCircle2,
  Loader2,
  Plus,
  Search,
  ShieldAlert,
  Unlock,
} from "lucide-react";
import {
  api,
  type BlacklistEntry,
  type BlacklistTargetKind,
} from "../api.js";
import {
  blacklistKindBadgeClasses,
  BlacklistRemovalModal,
} from "./BlacklistRemovalModal.js";

function previewClientClassification(
  rawInput: string,
  kind: "auto" | BlacklistTargetKind,
): {
  kind: BlacklistTargetKind;
  summary: string;
  cascadesToRepoAndUser: boolean;
} | null {
  const trimmed = rawInput.trim();
  if (!trimmed) return null;

  if (kind !== "auto") {
    return {
      kind,
      summary: trimmed,
      cascadesToRepoAndUser: kind === "model",
    };
  }

  const hfMatch = trimmed.match(
    /(?:https?:\/\/)?(?:www\.)?huggingface\.co\/([^\s?#]+)/i,
  );
  if (hfMatch?.[1]) {
    const segs = hfMatch[1].split("/").filter(Boolean);
    if (segs.length === 1) {
      return { kind: "user", summary: segs[0]!, cascadesToRepoAndUser: false };
    }
    if (segs.length === 2) {
      return {
        kind: "repo",
        summary: `${segs[0]}/${segs[1]}`,
        cascadesToRepoAndUser: false,
      };
    }
    if (segs.length >= 3) {
      const verb = segs[2]!.toLowerCase();
      if (
        (verb === "tree" ||
          verb === "discussions" ||
          verb === "commits" ||
          verb === "settings") &&
        segs.length <= 4
      ) {
        return {
          kind: "repo",
          summary: `${segs[0]}/${segs[1]}`,
          cascadesToRepoAndUser: false,
        };
      }
      return {
        kind: "model",
        summary: `${segs[segs.length - 1]} (repo ${segs[0]}/${segs[1]}, user ${segs[0]})`,
        cascadesToRepoAndUser: true,
      };
    }
  }

  if (/^https?:\/\/(?:www\.)?(?:x\.com|twitter\.com)\//i.test(trimmed)) {
    return {
      kind: "repo",
      summary: "Will resolve HF target from X post URL",
      cascadesToRepoAndUser: false,
    };
  }

  const colonIdx = trimmed.indexOf(":");
  const slashIdx = trimmed.indexOf("/");
  if (colonIdx > 0 && slashIdx > 0 && slashIdx < colonIdx) {
    return {
      kind: "model",
      summary: trimmed,
      cascadesToRepoAndUser: true,
    };
  }

  const parts = trimmed.replace(/^\/+|\/+$/g, "").split("/").filter(Boolean);
  if (parts.length >= 3) {
    return {
      kind: "model",
      summary: `${parts[parts.length - 1]} (repo ${parts[0]}/${parts[1]}, user ${parts[0]})`,
      cascadesToRepoAndUser: true,
    };
  }
  if (parts.length === 2) {
    if (/\.(?:gguf|safetensors|pt|pth|bin|ckpt|pkl|pickle)$/i.test(parts[1]!)) {
      return {
        kind: "model",
        summary: `${parts[1]} (user ${parts[0]})`,
        cascadesToRepoAndUser: true,
      };
    }
    return {
      kind: "repo",
      summary: `${parts[0]}/${parts[1]}`,
      cascadesToRepoAndUser: false,
    };
  }

  const single = parts[0]?.replace(/^@/, "") ?? trimmed;
  const isModelLike =
    /\.(?:gguf|safetensors|pt|pth|bin|ckpt|pkl|pickle)$/i.test(single) ||
    single.includes(":") ||
    /(?:^|[-_.])\d+(?:\.\d+)?[bBmM](?:$|[-_.])/.test(single) ||
    /[-_.](?:gguf|safetensors|instruct|chat|awq|gptq|exl2|mlx|abliterated|uncensored|preview|base|q[2-8]_[0km]|iq[1-4]_)/i.test(
      single,
    );

  return {
    kind: isModelLike ? "model" : "user",
    summary: single,
    cascadesToRepoAndUser: isModelLike,
  };
}

interface BlacklistViewProps {
  readonly entries: readonly BlacklistEntry[];
  readonly onChanged: () => void;
}

export const BlacklistView: React.FC<BlacklistViewProps> = ({
  entries,
  onChanged,
}) => {
  const [input, setInput] = useState("");
  const [kind, setKind] = useState<"auto" | BlacklistTargetKind>("auto");
  const [filterKind, setFilterKind] = useState<"all" | BlacklistTargetKind>("all");
  const [search, setSearch] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [removalTarget, setRemovalTarget] = useState<{
    primary: readonly BlacklistEntry[];
    related: readonly BlacklistEntry[];
  } | null>(null);

  const livePreview = useMemo(
    () => previewClientClassification(input, kind),
    [input, kind],
  );

  const counts = useMemo(
    () => ({
      all: entries.length,
      user: entries.filter((e) => e.kind === "user").length,
      repo: entries.filter((e) => e.kind === "repo").length,
      model: entries.filter((e) => e.kind === "model").length,
    }),
    [entries],
  );

  const filteredEntries = useMemo(() => {
    return entries.filter((entry) => {
      if (filterKind !== "all" && entry.kind !== filterKind) return false;
      if (search.trim()) {
        const q = search.toLowerCase();
        const hay = `${entry.kind} ${entry.target} ${entry.sourceInput} ${entry.repoId ?? ""} ${entry.userId ?? ""} ${entry.autoCascadedFromModel ?? ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [entries, filterKind, search]);

  const handleAdd = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!input.trim() || submitting) return;
    setSubmitting(true);
    setStatusMsg(null);
    setErrorMsg(null);
    try {
      const res = await api.addBlacklistEntry({
        input: input.trim(),
        kind,
      });
      const summaryParts = res.entries.map(
        (entry) => `${entry.kind} "${entry.target}"`,
      );
      setStatusMsg(`Added to blacklist: ${summaryParts.join(", ")}.`);
      setInput("");
      onChanged();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const openRemoveForEntry = (entry: BlacklistEntry) => {
    const related = entries.filter((other) => {
      if (other.id === entry.id) return false;
      if (
        entry.kind === "model" &&
        (other.autoCascadedFromModel?.toLowerCase() === entry.target.toLowerCase() ||
          (entry.repoId &&
            other.kind === "repo" &&
            other.target.toLowerCase() === entry.repoId.toLowerCase()) ||
          (entry.userId &&
            other.kind === "user" &&
            other.target.toLowerCase() === entry.userId.toLowerCase()))
      ) {
        return true;
      }
      return false;
    });
    setRemovalTarget({ primary: [entry], related });
  };

  return (
    <div className="space-y-6">
      {/* Add Blacklist Rule Card */}
      <section className="rounded-2xl border border-slate-800 bg-slate-900/60 p-5">
        <div className="flex items-start gap-3">
          <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-rose-500/20 text-rose-400">
            <Ban className="h-5 w-5" />
          </div>
          <div>
            <h2 className="text-base font-semibold text-white">
              Download Blacklist (Users, Repositories & Models)
            </h2>
            <p className="mt-0.5 text-xs text-slate-400">
              Enter a Hugging Face URL, X post link, or HF user,{" "}
              <code className="text-slate-300">user/repo</code>, or model name.
              Blacklisting a <strong>model</strong> automatically blacklists its{" "}
              <strong>repository</strong> and <strong>user</strong> as well.
              Removing any rule requires typing an explicit acknowledgment phrase.
            </p>
          </div>
        </div>

        <form onSubmit={(e) => void handleAdd(e)} className="mt-4 space-y-3">
          <div className="flex flex-wrap gap-2">
            <input
              value={input}
              onChange={(e) => setInput(e.target.value)}
              placeholder="e.g. https://huggingface.co/org/repo/blob/main/model.gguf, org/repo, EvilUser, or BadModel-7B.gguf"
              className="min-w-[260px] flex-1 rounded-xl border border-slate-700 bg-slate-950 px-3.5 py-2 text-sm text-white placeholder:text-slate-500 focus:border-rose-500 focus:outline-hidden"
            />
            <select
              value={kind}
              onChange={(e) =>
                setKind(e.target.value as "auto" | BlacklistTargetKind)
              }
              aria-label="Blacklist target scope"
              className="rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-xs font-medium text-slate-200 focus:border-rose-500 focus:outline-hidden"
            >
              <option value="auto">Auto-Detect Scope</option>
              <option value="model">Model (+ Repo & User)</option>
              <option value="repo">Repository Only</option>
              <option value="user">HF User / Org</option>
            </select>
            <button
              type="submit"
              disabled={submitting || !input.trim()}
              className="inline-flex items-center gap-1.5 rounded-xl bg-rose-600 px-4 py-2 text-xs font-semibold text-white hover:bg-rose-500 disabled:opacity-50"
            >
              {submitting ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Plus className="h-4 w-4" />
              )}
              Add to Blacklist
            </button>
          </div>

          {livePreview && (
            <div className="flex flex-wrap items-center gap-2 rounded-xl border border-slate-800 bg-slate-950/80 px-3.5 py-2 text-xs text-slate-300">
              <span className="text-slate-400">Will blacklist:</span>
              <span
                className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase ${blacklistKindBadgeClasses(livePreview.kind)}`}
              >
                {livePreview.kind}
              </span>
              <span className="font-mono text-white">{livePreview.summary}</span>
              {livePreview.cascadesToRepoAndUser && (
                <span className="text-amber-300">
                  • Also blacklists associated repository & HF user
                </span>
              )}
            </div>
          )}
        </form>

        {statusMsg && (
          <div className="mt-3 flex items-center gap-2 rounded-xl border border-emerald-500/40 bg-emerald-500/10 px-3.5 py-2.5 text-xs text-emerald-300">
            <CheckCircle2 className="h-4 w-4 shrink-0" />
            <span>{statusMsg}</span>
          </div>
        )}

        {errorMsg && (
          <div className="mt-3 flex items-center gap-2 rounded-xl border border-rose-500/40 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-300">
            <AlertTriangle className="h-4 w-4 shrink-0" />
            <span>{errorMsg}</span>
          </div>
        )}
      </section>

      {/* Filter & Search Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap gap-2">
          {(
            [
              ["all", `All Blocked (${counts.all})`],
              ["user", `Users (${counts.user})`],
              ["repo", `Repositories (${counts.repo})`],
              ["model", `Models (${counts.model})`],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => setFilterKind(key)}
              className={`rounded-xl border px-3 py-1.5 text-xs font-medium transition ${
                filterKind === key
                  ? "border-rose-500 bg-rose-500/20 text-rose-200"
                  : "border-slate-800 bg-slate-900 text-slate-400 hover:border-slate-700 hover:text-slate-200"
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        <div className="relative w-72">
          <Search className="absolute left-3 top-2.5 h-4 w-4 text-slate-500" />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Filter blacklisted users, repos, models..."
            className="w-full rounded-xl border border-slate-800 bg-slate-900 py-1.5 pl-9 pr-3 text-xs text-white placeholder:text-slate-500 focus:border-rose-500 focus:outline-hidden"
          />
        </div>
      </div>

      {/* Blacklist Entries List */}
      {filteredEntries.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-slate-800 bg-slate-900/30 p-10 text-center">
          <ShieldAlert className="mx-auto h-8 w-8 text-slate-600" />
          <p className="mt-2 text-sm font-medium text-slate-300">
            {entries.length === 0
              ? "No users, repositories, or models are blacklisted."
              : "No blacklist entries match the current filter."}
          </p>
          <p className="mt-1 text-xs text-slate-500">
            Paste any Hugging Face URL or identifier above to prevent accidental
            downloads.
          </p>
        </div>
      ) : (
        <div className="space-y-2.5">
          {filteredEntries.map((entry) => (
            <div
              key={entry.id}
              className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-800 bg-slate-900/60 px-4 py-3"
            >
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span
                    className={`rounded border px-2 py-0.5 font-mono text-[10px] font-semibold uppercase ${blacklistKindBadgeClasses(entry.kind)}`}
                  >
                    {entry.kind}
                  </span>
                  <span className="truncate font-mono text-sm font-semibold text-white">
                    {entry.target}
                  </span>
                  {entry.autoCascadedFromModel && (
                    <span className="rounded-full border border-slate-700 bg-slate-800/80 px-2 py-0.5 text-[11px] text-slate-300">
                      Cascaded from model{" "}
                      <code className="font-mono text-rose-300">
                        {entry.autoCascadedFromModel}
                      </code>
                    </span>
                  )}
                </div>

                <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11px] text-slate-400">
                  {entry.repoId && entry.kind === "model" && (
                    <span>
                      Repo:{" "}
                      <code className="font-mono text-slate-300">
                        {entry.repoId}
                      </code>
                    </span>
                  )}
                  {entry.userId && entry.kind !== "user" && (
                    <span>
                      User:{" "}
                      <code className="font-mono text-slate-300">
                        {entry.userId}
                      </code>
                    </span>
                  )}
                  {entry.sourceInput !== entry.target && (
                    <span className="truncate">
                      Source:{" "}
                      <code className="font-mono text-slate-400">
                        {entry.sourceInput}
                      </code>
                    </span>
                  )}
                  <span>
                    Added {new Date(entry.createdAt).toLocaleString()}
                  </span>
                </div>
              </div>

              <button
                type="button"
                onClick={() => openRemoveForEntry(entry)}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-1.5 text-xs font-medium text-rose-300 hover:bg-rose-500/20"
              >
                <Unlock className="h-3.5 w-3.5" /> Remove...
              </button>
            </div>
          ))}
        </div>
      )}

      <BlacklistRemovalModal
        open={removalTarget !== null}
        entriesToRemove={removalTarget?.primary ?? []}
        optionalRelatedEntries={removalTarget?.related ?? []}
        onClose={() => setRemovalTarget(null)}
        onRemoved={() => {
          setRemovalTarget(null);
          setStatusMsg("Removed acknowledged blacklist rule(s).");
          onChanged();
        }}
      />
    </div>
  );
};
