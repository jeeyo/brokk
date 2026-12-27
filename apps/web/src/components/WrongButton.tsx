// Marks an item wrong on its run, with an optional note in the owner's own
// words, or removes the mark.

import { FlagIcon } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { api, ApiError } from "../api/client";
import type { ApiWrongMark, WrongTargetKind } from "../api/phase3";
import { Field } from "./Field";
import { Problem } from "./Notice";
import { Pill } from "./Pill";

export const WRONG_NOTE_MAX = 1000;

export function WrongButton({
  runId,
  targetKind,
  targetId,
  mark,
  onChange,
}: {
  runId: string;
  targetKind: WrongTargetKind;
  targetId: string;
  mark: ApiWrongMark | null;
  onChange: (mark: ApiWrongMark | null) => void;
}) {
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | undefined>();

  const save = async () => {
    setBusy(true);
    setProblem(undefined);
    try {
      const m = await api.markWrong(
        runId,
        targetKind,
        targetId,
        note.trim() || undefined,
      );
      setOpen(false);
      setNote("");
      onChange(m);
    } catch (err) {
      setProblem(
        err instanceof ApiError && err.code === "conflict"
          ? "It is already marked."
          : "Could not save the mark.",
      );
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!mark) return;
    setBusy(true);
    setProblem(undefined);
    try {
      await api.unmarkWrong(mark.id);
      onChange(null);
    } catch {
      setProblem("Could not remove the mark.");
    } finally {
      setBusy(false);
    }
  };

  if (mark) {
    return (
      <div className="flex flex-wrap items-center gap-2" data-testid="wrong">
        <Pill tone="warn" data-testid="wrong-mark">
          Marked wrong
        </Pill>
        {mark.note && (
          <span className="text-sm italic wrap-anywhere">{mark.note}</span>
        )}
        <Button variant="outline" onClick={remove} disabled={busy}>
          Unmark
        </Button>
        {problem && <Problem>{problem}</Problem>}
      </div>
    );
  }

  if (!open) {
    return (
      <div className="flex flex-wrap items-center gap-2" data-testid="wrong">
        <Button variant="outline" onClick={() => setOpen(true)}>
          <FlagIcon aria-hidden />
          Wrong
        </Button>
      </div>
    );
  }

  return (
    <div className="grid w-full gap-3" data-testid="wrong">
      <Field label="What is wrong (optional)">
        <Textarea
          value={note}
          maxLength={WRONG_NOTE_MAX}
          rows={2}
          onChange={(e) => setNote(e.target.value)}
        />
      </Field>
      <div className="flex flex-wrap gap-2">
        <Button onClick={save} disabled={busy}>
          Mark wrong
        </Button>
        <Button
          variant="outline"
          onClick={() => setOpen(false)}
          disabled={busy}
        >
          Cancel
        </Button>
      </div>
      {problem && <Problem>{problem}</Problem>}
    </div>
  );
}
