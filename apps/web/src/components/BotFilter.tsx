// A select of the owner's bots, for filtering the feed and alerts.

import { useEffect, useState } from "react";
import { api } from "../api/client";
import type { ApiBotSummary } from "../api/phase3";
import { Choice } from "./Choice";
import { Field } from "./Field";

const ALL = "all";

export function BotFilter({
  value,
  onChange,
}: {
  value: string | undefined;
  onChange: (botId: string | undefined) => void;
}) {
  const [bots, setBots] = useState<ApiBotSummary[]>([]);
  useEffect(() => {
    let cancelled = false;
    api.bots().then(
      (b) => {
        if (!cancelled) setBots(b);
      },
      () => {},
    );
    return () => {
      cancelled = true;
    };
  }, []);
  return (
    <Field label="Bot" className="wide:max-w-xs">
      <Choice
        value={value ?? ALL}
        options={[
          { value: ALL, label: "All bots" },
          ...bots.map((b) => ({ value: b.id, label: b.name })),
        ]}
        onChange={(v) => onChange(v === ALL ? undefined : v)}
      />
    </Field>
  );
}
