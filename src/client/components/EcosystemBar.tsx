import React, { useState } from "react";
import { Cpu, ExternalLink, Play, Plus, RefreshCw, Server } from "lucide-react";
import type { MemoryBudget } from "../../../contracts/glossary.js";
import { api, formatBytes, type ExternalAppLink } from "../api.js";

interface EcosystemBarProps {
  readonly memoryBudget: MemoryBudget | undefined;
  readonly links: readonly ExternalAppLink[];
  readonly onLinksChanged: () => void;
}

export const EcosystemBar: React.FC<EcosystemBarProps> = ({
  memoryBudget,
  links,
  onLinksChanged,
}) => {
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState("");
  const [url, setUrl] = useState("http://127.0.0.1:");
  const [launchCommand, setLaunchCommand] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);

  const allocPct = memoryBudget
    ? Math.min(
        100,
        Math.round(
          (memoryBudget.allocatedActiveBytes /
            Math.max(1, memoryBudget.allocatableCeilingBytes)) *
            100,
        ),
      )
    : 0;

  const handleSaveLink = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !url.trim()) return;
    await api.upsertEcosystemLink({
      name: name.trim(),
      url: url.trim(),
      launchCommand: launchCommand.trim() || null,
    });
    setName("");
    setUrl("http://127.0.0.1:");
    setLaunchCommand("");
    setAdding(false);
    onLinksChanged();
  };

  const handleLaunch = async (id: string) => {
    setBusyId(id);
    try {
      await api.launchEcosystemApp(id);
      onLinksChanged();
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="border-b border-slate-800 bg-slate-900/80 px-6 py-3">
      <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-4">
        {/* Unified Memory Meter */}
        <div className="flex items-center gap-3">
          <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-indigo-500/15 text-indigo-400">
            <Cpu className="h-5 w-5" />
          </div>
          <div>
            <div className="flex items-center gap-2 text-xs font-medium text-slate-300">
              <span>Apple Silicon Unified Memory Pool</span>
              {memoryBudget && (
                <span className="font-mono text-slate-400">
                  {formatBytes(memoryBudget.allocatedActiveBytes)} /{" "}
                  {formatBytes(memoryBudget.allocatableCeilingBytes)} allocatable
                  <span className="ml-1 text-slate-500">
                    ({formatBytes(memoryBudget.osSafetyReserveBytes)} OS reserve)
                  </span>
                </span>
              )}
            </div>
            <div className="mt-1.5 h-2 w-72 overflow-hidden rounded-full bg-slate-800">
              <div
                className={`h-full transition-all duration-300 ${
                  allocPct > 85
                    ? "bg-rose-500"
                    : allocPct > 60
                      ? "bg-amber-400"
                      : "bg-emerald-500"
                }`}
                style={{ width: `${allocPct}%` }}
              />
            </div>
          </div>
        </div>

        {/* Sibling Local UIs (ComfyUI, OpenWebUI, Custom) */}
        <div className="flex flex-wrap items-center gap-2">
          <span className="mr-1 flex items-center gap-1 text-xs font-medium uppercase tracking-wider text-slate-400">
            <Server className="h-3.5 w-3.5" /> Local UIs:
          </span>

          {links.map((link) => (
            <div
              key={link.id}
              className="flex items-center gap-2 rounded-lg border border-slate-800 bg-slate-950/90 px-3 py-1.5 text-xs"
              title={link.lastStderrSnippet ?? link.url}
            >
              <span
                className={`h-2 w-2 rounded-full ${
                  link.status === "online"
                    ? "bg-emerald-400 shadow-[0_0_8px_rgba(52,211,153,0.7)]"
                    : link.status === "starting"
                      ? "animate-pulse bg-amber-400"
                      : "bg-slate-600"
                }`}
              />
              <span className="font-medium text-slate-200">{link.name}</span>
              <a
                href={link.url}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 rounded bg-slate-800 px-1.5 py-0.5 text-slate-300 hover:bg-slate-700 hover:text-white"
              >
                Open <ExternalLink className="h-3 w-3" />
              </a>
              {link.status === "offline" && link.launchCommand && (
                <button
                  type="button"
                  disabled={busyId === link.id}
                  onClick={() => void handleLaunch(link.id)}
                  className="inline-flex items-center gap-1 rounded bg-indigo-600/80 px-1.5 py-0.5 text-white hover:bg-indigo-500 disabled:opacity-50"
                >
                  <Play className="h-3 w-3" />
                  {busyId === link.id ? "Starting..." : "Start"}
                </button>
              )}
            </div>
          ))}

          <button
            type="button"
            onClick={() => void api.probeEcosystemLinks().then(onLinksChanged)}
            className="rounded-lg border border-slate-800 p-1.5 text-slate-400 hover:bg-slate-800 hover:text-slate-200"
            title="Probe local UI ports now"
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </button>

          <button
            type="button"
            onClick={() => setAdding((v) => !v)}
            className="inline-flex items-center gap-1 rounded-lg border border-slate-800 px-2.5 py-1.5 text-xs text-slate-300 hover:bg-slate-800"
          >
            <Plus className="h-3.5 w-3.5" /> Add UI
          </button>
        </div>
      </div>

      {adding && (
        <form
          onSubmit={(e) => void handleSaveLink(e)}
          className="mx-auto mt-3 flex max-w-7xl flex-wrap items-end gap-3 rounded-lg border border-slate-800 bg-slate-950 p-3"
        >
          <div>
            <label className="block text-xs text-slate-400">App Name</label>
            <input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Forge / InvokeAI"
              className="mt-1 rounded border border-slate-700 bg-slate-900 px-2.5 py-1 text-xs text-white"
            />
          </div>
          <div>
            <label className="block text-xs text-slate-400">Local URL</label>
            <input
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="http://127.0.0.1:7860"
              className="mt-1 w-56 rounded border border-slate-700 bg-slate-900 px-2.5 py-1 text-xs text-white"
            />
          </div>
          <div className="flex-1">
            <label className="block text-xs text-slate-400">
              Optional Launch Command
            </label>
            <input
              value={launchCommand}
              onChange={(e) => setLaunchCommand(e.target.value)}
              placeholder="e.g. python3 ~/ComfyUI/main.py"
              className="mt-1 w-full rounded border border-slate-700 bg-slate-900 px-2.5 py-1 text-xs text-white"
            />
          </div>
          <button
            type="submit"
            className="rounded bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-500"
          >
            Save Link
          </button>
        </form>
      )}
    </div>
  );
};
