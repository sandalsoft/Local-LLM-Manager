import React, { useState } from "react";
import ReactMarkdown from "react-markdown";
import {
  AlertTriangle,
  Award,
  Download,
  Loader2,
  Send,
  ThumbsDown,
  Trash2,
} from "lucide-react";
import type { MemoryBudget } from "../../../contracts/glossary.js";
import {
  api,
  formatBytes,
  type ArenaSession,
  type ArenaTurn,
  type ModelRecord,
} from "../api.js";
import { AlignmentBadge } from "./AlignmentBadge.js";

interface ArenaViewProps {
  readonly models: readonly ModelRecord[];
  readonly memoryBudget: MemoryBudget | undefined;
  readonly selectedModelIds: readonly string[];
  readonly onChangeSelectedModels: (ids: string[]) => void;
  readonly sessions: readonly ArenaSession[];
  readonly onSessionsChanged: () => void;
}

export const ArenaView: React.FC<ArenaViewProps> = ({
  models,
  memoryBudget,
  selectedModelIds,
  onChangeSelectedModels,
  sessions,
  onSessionsChanged,
}) => {
  const [activeSessionId, setActiveSessionId] = useState<string | null>(
    sessions[0]?.id ?? null,
  );
  const [prompt, setPrompt] = useState("");
  const [streaming, setStreaming] = useState(false);
  const [liveDeltas, setLiveDeltas] = useState<Record<string, string>>({});
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const chatCapableModels = models.filter(
    (m) =>
      (m.backend === "ollama" || m.backend === "llama_cpp") &&
      m.securityScanStatus !== "unsafe" &&
      m.runtimeState !== "downloading",
  );

  const activeSession =
    sessions.find((s) => s.id === activeSessionId) ?? null;

  const effectiveModelIds = activeSession
    ? activeSession.modelIds
    : selectedModelIds;

  const combinedSelectedBytes = effectiveModelIds.reduce((sum, id) => {
    const m = models.find((x) => x.id === id);
    return sum + (m?.estimatedRamBytes ?? 0);
  }, 0);

  const ceilingBytes = memoryBudget?.allocatableCeilingBytes ?? 112 * 1024 ** 3;
  const exceedsSimultaneousBudget = combinedSelectedBytes > ceilingBytes;

  const toggleModelSelection = (id: string) => {
    if (selectedModelIds.includes(id)) {
      onChangeSelectedModels(selectedModelIds.filter((x) => x !== id));
    } else if (selectedModelIds.length < 4) {
      onChangeSelectedModels([...selectedModelIds, id]);
    }
  };

  const handleStartNewSession = async () => {
    if (selectedModelIds.length < 1 || selectedModelIds.length > 4) return;
    setErrorMsg(null);
    try {
      const created = await api.createArenaSession([...selectedModelIds]);
      onSessionsChanged();
      setActiveSessionId(created.id);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSendPrompt = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!prompt.trim() || streaming) return;
    setErrorMsg(null);

    let targetSession = activeSession;
    if (!targetSession) {
      if (selectedModelIds.length < 1) {
        setErrorMsg("Select 1 to 4 models to start chatting.");
        return;
      }
      try {
        targetSession = await api.createArenaSession([...selectedModelIds]);
        onSessionsChanged();
        setActiveSessionId(targetSession.id);
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
        return;
      }
    }

    const currentPrompt = prompt.trim();
    setPrompt("");
    setStreaming(true);
    setLiveDeltas({});

    try {
      await api.streamArenaTurn({
        sessionId: targetSession.id,
        prompt: currentPrompt,
        onPaneEvent: (ev) => {
          if (ev.kind === "delta" && ev.tokenDelta) {
            setLiveDeltas((prev) => ({
              ...prev,
              [ev.modelId]: (prev[ev.modelId] ?? "") + ev.tokenDelta!,
            }));
          }
        },
      });
      setLiveDeltas({});
      onSessionsChanged();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setStreaming(false);
    }
  };

  const handleVote = async (
    turn: ArenaTurn,
    vote:
      | { kind: "model"; winnerModelId: string }
      | { kind: "tie" }
      | { kind: "all_bad" },
  ) => {
    await api.voteArenaTurn(turn.id, vote);
    onSessionsChanged();
  };

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
      {/* Left Sidebar: Session History & Simultaneous Arena Builder */}
      <aside className="space-y-4 lg:col-span-3">
        <div className="rounded-2xl border border-slate-800 bg-slate-900/70 p-4">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
            New Chat / Arena (1–4 Models)
          </h3>
          <p className="mt-1 text-xs text-slate-400">
            All selected models run simultaneously in RAM (`REQ-CHAT-002`).
          </p>

          <div className="mt-3 max-h-48 space-y-1.5 overflow-y-auto pr-1">
            {chatCapableModels.map((m) => {
              const checked = selectedModelIds.includes(m.id);
              return (
                <label
                  key={m.id}
                  className={`flex cursor-pointer items-center justify-between rounded-lg border px-2.5 py-1.5 text-xs ${
                    checked
                      ? "border-indigo-500 bg-indigo-500/15 text-white"
                      : "border-slate-800 bg-slate-950 text-slate-300 hover:border-slate-700"
                  }`}
                >
                  <div className="flex min-w-0 items-center gap-1.5 pr-2">
                    <span className="truncate">{m.name}</span>
                    <AlignmentBadge profile={m.alignmentProfile} compact />
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <span className="font-mono text-[10px] text-slate-400">
                      {formatBytes(m.estimatedRamBytes)}
                    </span>
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggleModelSelection(m.id)}
                      className="accent-indigo-500"
                    />
                  </div>
                </label>
              );
            })}
          </div>

          <div
            className={`mt-3 rounded-lg px-2.5 py-1.5 font-mono text-[11px] ${
              exceedsSimultaneousBudget
                ? "border border-rose-500/40 bg-rose-500/10 text-rose-300"
                : "bg-slate-950 text-slate-400"
            }`}
          >
            Simultaneous RAM: {formatBytes(combinedSelectedBytes)} /{" "}
            {formatBytes(ceilingBytes)}
          </div>

          <button
            type="button"
            disabled={
              selectedModelIds.length === 0 || exceedsSimultaneousBudget
            }
            onClick={() => void handleStartNewSession()}
            className="mt-3 w-full rounded-xl bg-indigo-600 py-2 text-xs font-semibold text-white hover:bg-indigo-500 disabled:opacity-40"
          >
            Start {selectedModelIds.length > 1 ? `${selectedModelIds.length}-Model Arena` : "Chat Session"}
          </button>
        </div>

        {/* Saved Sessions */}
        <div className="rounded-2xl border border-slate-800 bg-slate-900/70 p-4">
          <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-300">
            Saved Sessions
          </h3>
          <div className="mt-2 space-y-1.5">
            {sessions.length === 0 ? (
              <p className="text-xs text-slate-500">No sessions yet.</p>
            ) : (
              sessions.map((s) => (
                <div
                  key={s.id}
                  className={`flex items-center justify-between rounded-lg px-2.5 py-2 text-xs ${
                    activeSession?.id === s.id
                      ? "bg-indigo-600/25 text-indigo-200"
                      : "text-slate-300 hover:bg-slate-800"
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => setActiveSessionId(s.id)}
                    className="flex-1 truncate text-left"
                  >
                    {s.title}
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      void api.deleteArenaSession(s.id).then(() => {
                        if (activeSessionId === s.id) setActiveSessionId(null);
                        onSessionsChanged();
                      })
                    }
                    className="ml-2 text-slate-500 hover:text-rose-400"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              ))
            )}
          </div>
        </div>
      </aside>

      {/* Main Arena / Chat Canvas */}
      <section className="flex flex-col rounded-2xl border border-slate-800 bg-slate-900/60 p-5 lg:col-span-9">
        {activeSession && (
          <div className="mb-4 flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 pb-3">
            <div>
              <h2 className="text-sm font-semibold text-white">
                {activeSession.title}
              </h2>
              <p className="text-xs text-slate-400">
                {activeSession.modelIds.length} simultaneous model(s)
              </p>
            </div>
            <div className="flex gap-2">
              <a
                href={`/api/arena/sessions/${encodeURIComponent(activeSession.id)}/export?format=markdown`}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 rounded-lg border border-slate-700 px-2.5 py-1 text-xs text-slate-300 hover:bg-slate-800"
              >
                <Download className="h-3.5 w-3.5" /> Export Markdown
              </a>
              <a
                href={`/api/arena/sessions/${encodeURIComponent(activeSession.id)}/export?format=json`}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 rounded-lg border border-slate-700 px-2.5 py-1 text-xs text-slate-300 hover:bg-slate-800"
              >
                <Download className="h-3.5 w-3.5" /> JSON
              </a>
            </div>
          </div>
        )}

        {errorMsg && (
          <div className="mb-4 flex items-center gap-2 rounded-xl border border-rose-500/40 bg-rose-500/10 p-3 text-xs text-rose-200">
            <AlertTriangle className="h-4 w-4 shrink-0 text-rose-400" />
            {errorMsg}
          </div>
        )}

        <div className="min-h-96 flex-1 space-y-6 overflow-y-auto pr-1">
          {activeSession?.turns.map((turn) => (
            <div key={turn.id} className="space-y-3">
              <div className="rounded-xl bg-indigo-500/15 px-4 py-2.5 text-sm text-indigo-100">
                <span className="mr-2 text-xs font-bold uppercase text-indigo-400">
                  Prompt:
                </span>
                {turn.prompt}
              </div>

              <div
                className={`grid grid-cols-1 gap-3 ${
                  turn.panes.length === 2
                    ? "md:grid-cols-2"
                    : turn.panes.length >= 3
                      ? "md:grid-cols-2 xl:grid-cols-3"
                      : ""
                }`}
              >
                {turn.panes.map((pane) => {
                  const isWinner =
                    turn.vote?.kind === "model" &&
                    turn.vote.winnerModelId === pane.modelId;
                  const paneModel = models.find((x) => x.id === pane.modelId);
                  return (
                    <div
                      key={pane.modelId}
                      className={`flex flex-col justify-between rounded-xl border p-3.5 text-xs ${
                        isWinner
                          ? "border-emerald-500 bg-emerald-950/20"
                          : pane.status === "error" || pane.status === "timeout"
                            ? "border-rose-500/40 bg-rose-950/15"
                            : "border-slate-800 bg-slate-950"
                      }`}
                    >
                      <div>
                        <div className="flex flex-wrap items-center justify-between gap-1.5 border-b border-slate-800/80 pb-2">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-semibold text-white">
                              {pane.modelName}
                            </span>
                            {paneModel && (
                              <AlignmentBadge
                                profile={paneModel.alignmentProfile}
                                locked={paneModel.alignmentLocked}
                                compact
                              />
                            )}
                          </div>
                          <span className="font-mono text-[11px] text-slate-400">
                            {pane.timeToFirstTokenMs !== null
                              ? `TTFT ${pane.timeToFirstTokenMs}ms`
                              : pane.status}{" "}
                            • {pane.tokensPerSecond} tok/s
                          </span>
                        </div>
                        <div className="prose prose-invert prose-xs mt-2.5 max-w-none text-slate-200">
                          {pane.responseText ? (
                            <ReactMarkdown>{pane.responseText}</ReactMarkdown>
                          ) : (
                            <p className="text-rose-300">
                              {pane.errorMessage ?? "No output"}
                            </p>
                          )}
                        </div>
                      </div>

                      {turn.panes.length >= 2 && (
                        <div className="mt-3 border-t border-slate-800/80 pt-2">
                          <button
                            type="button"
                            onClick={() =>
                              void handleVote(turn, {
                                kind: "model",
                                winnerModelId: pane.modelId,
                              })
                            }
                            className={`inline-flex items-center gap-1 rounded px-2 py-1 text-[11px] font-medium ${
                              isWinner
                                ? "bg-emerald-600 text-white"
                                : "bg-slate-800 text-slate-300 hover:bg-slate-700"
                            }`}
                          >
                            <Award className="h-3 w-3" />
                            {isWinner ? "Winner" : "Vote Best"}
                          </button>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              {turn.panes.length >= 2 && (
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => void handleVote(turn, { kind: "tie" })}
                    className={`rounded-lg border px-2.5 py-1 text-[11px] ${
                      turn.vote?.kind === "tie"
                        ? "border-indigo-400 bg-indigo-500/20 text-indigo-200"
                        : "border-slate-800 text-slate-400 hover:bg-slate-800"
                    }`}
                  >
                    Vote Tie
                  </button>
                  <button
                    type="button"
                    onClick={() => void handleVote(turn, { kind: "all_bad" })}
                    className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1 text-[11px] ${
                      turn.vote?.kind === "all_bad"
                        ? "border-rose-400 bg-rose-500/20 text-rose-200"
                        : "border-slate-800 text-slate-400 hover:bg-slate-800"
                    }`}
                  >
                    <ThumbsDown className="h-3 w-3" /> Both/All Weak
                  </button>
                </div>
              )}
            </div>
          ))}

          {/* Live Concurrent Streaming Panes */}
          {streaming && (
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              {effectiveModelIds.map((modelId) => {
                const m = models.find((x) => x.id === modelId);
                return (
                  <div
                    key={modelId}
                    className="rounded-xl border border-indigo-500/40 bg-slate-950 p-3.5 text-xs"
                  >
                    <div className="flex items-center justify-between border-b border-slate-800 pb-2">
                      <div className="flex items-center gap-1.5">
                        <span className="font-semibold text-indigo-300">
                          {m?.name ?? modelId}
                        </span>
                        {m && (
                          <AlignmentBadge
                            profile={m.alignmentProfile}
                            locked={m.alignmentLocked}
                            compact
                          />
                        )}
                      </div>
                      <Loader2 className="h-3.5 w-3.5 animate-spin text-indigo-400" />
                    </div>
                    <div className="mt-2 whitespace-pre-wrap text-slate-200">
                      {liveDeltas[modelId] || "Waiting for first token..."}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <form
          onSubmit={(e) => void handleSendPrompt(e)}
          className="mt-4 flex gap-2 border-t border-slate-800 pt-4"
        >
          <input
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            disabled={streaming || exceedsSimultaneousBudget}
            placeholder={
              exceedsSimultaneousBudget
                ? "Selected Arena models exceed 112 GB simultaneous RAM ceiling — adjust selection"
                : "Send prompt simultaneously to selected model(s)..."
            }
            className="flex-1 rounded-xl border border-slate-700 bg-slate-950 px-4 py-2.5 text-sm text-white placeholder:text-slate-500 focus:border-indigo-500 focus:outline-hidden disabled:opacity-50"
          />
          <button
            type="submit"
            disabled={streaming || !prompt.trim() || exceedsSimultaneousBudget}
            className="inline-flex items-center gap-2 rounded-xl bg-indigo-600 px-5 py-2.5 text-sm font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
          >
            {streaming ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Send className="h-4 w-4" />
            )}
            Send
          </button>
        </form>
      </section>
    </div>
  );
};
