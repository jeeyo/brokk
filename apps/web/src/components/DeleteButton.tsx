// Delete with a confirmation step: "Delete" opens a dialog that asks, and
// only its "Delete <what>" button deletes. The dialog stays open with a
// problem line when the delete fails.

import { useState } from "react";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Problem } from "./Notice";

export function DeleteButton({
  what,
  onDelete,
  description,
}: {
  what: string;
  onDelete: () => Promise<void> | void;
  /** What deleting removes, when there is more to say than the name. */
  description?: string;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState(false);

  const remove = async () => {
    setBusy(true);
    setProblem(false);
    try {
      await onDelete();
      setOpen(false);
    } catch {
      setProblem(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <AlertDialog
      open={open}
      onOpenChange={(o) => {
        if (busy) return;
        setOpen(o);
        setProblem(false);
      }}
    >
      <AlertDialogTrigger asChild>
        <Button variant="outline">Delete</Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete {what}?</AlertDialogTitle>
          <AlertDialogDescription>
            {description ?? "This cannot be undone."}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {problem && <Problem role="alert">Could not delete.</Problem>}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>Keep</AlertDialogCancel>
          <Button
            variant="destructive"
            disabled={busy}
            onClick={() => void remove()}
          >
            Delete {what}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
