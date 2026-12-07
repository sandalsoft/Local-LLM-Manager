import React from "react";
import { Lock, Scissors, Shield, Unlock } from "lucide-react";
import type { AlignmentProfile } from "../../../contracts/glossary.js";

interface AlignmentBadgeProps {
  readonly profile: AlignmentProfile;
  readonly locked?: boolean;
  readonly showAligned?: boolean;
  readonly compact?: boolean;
}

export const AlignmentBadge: React.FC<AlignmentBadgeProps> = ({
  profile,
  locked = false,
  showAligned = false,
  compact = false,
}) => {
  if (profile === "aligned" && !showAligned) {
    return null;
  }

  const pad = compact ? "px-1.5 py-0.5 text-[10px]" : "px-2.5 py-0.5 text-[11px]";

  if (profile === "ablated") {
    return (
      <span
        className={`inline-flex items-center gap-1 rounded-full border border-fuchsia-500/45 bg-fuchsia-500/15 font-medium text-fuchsia-200 ${pad}`}
        title={
          locked
            ? "Ablated (refusal-vector abliterated / orthogonalized — manually locked)"
            : "Ablated (refusal-vector abliterated / orthogonalized weights)"
        }
      >
        <Scissors className="h-3 w-3 shrink-0 text-fuchsia-300" />
        <span>Ablated</span>
        {locked && <Lock className="h-2.5 w-2.5 opacity-80" />}
      </span>
    );
  }

  if (profile === "uncensored") {
    return (
      <span
        className={`inline-flex items-center gap-1 rounded-full border border-orange-500/45 bg-orange-500/15 font-medium text-orange-200 ${pad}`}
        title={
          locked
            ? "Uncensored (unfiltered / unrestricted fine-tune — manually locked)"
            : "Uncensored (unfiltered / unrestricted fine-tune)"
        }
      >
        <Unlock className="h-3 w-3 shrink-0 text-orange-300" />
        <span>Uncensored</span>
        {locked && <Lock className="h-2.5 w-2.5 opacity-80" />}
      </span>
    );
  }

  return (
    <span
      className={`inline-flex items-center gap-1 rounded-full border border-slate-700 bg-slate-800/80 font-medium text-slate-300 ${pad}`}
      title={locked ? "Standard Aligned (manually locked)" : "Standard Aligned"}
    >
      <Shield className="h-3 w-3 shrink-0 text-slate-400" />
      <span>Aligned</span>
      {locked && <Lock className="h-2.5 w-2.5 opacity-80" />}
    </span>
  );
};
