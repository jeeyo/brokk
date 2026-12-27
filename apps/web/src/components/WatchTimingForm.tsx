// Phase 13: how often bots' watches check an integration, and in which hours.
// The admin sets it on the integration's card, for every user's bots.

import { useState, type FormEvent } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { api, type WatchTiming } from "../api/client";
import { Problem } from "./Notice";

const EVERY_MINUTES_MAX = 1440;

export function WatchTimingForm({
  timing,
  onSaved,
}: {
  timing: WatchTiming;
  onSaved: (t: WatchTiming) => void;
}) {
  const id = `watch-timing-${timing.integration}`;
  const [every, setEvery] = useState(String(timing.everyMinutes));
  const [allDay, setAllDay] = useState(timing.hours === null);
  const [from, setFrom] = useState(timing.hours?.from ?? "07:00");
  const [to, setTo] = useState(timing.hours?.to ?? "23:00");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | undefined>();

  const save = async (e: FormEvent) => {
    e.preventDefault();
    const everyMinutes = Number(every);
    if (
      !Number.isInteger(everyMinutes) ||
      everyMinutes < 1 ||
      everyMinutes > EVERY_MINUTES_MAX
    )
      return setProblem(
        `Minutes is a whole number from 1 to ${EVERY_MINUTES_MAX}.`,
      );
    if (!allDay && (!from || !to || from === to))
      return setProblem("Give two different times, or choose all day.");
    const hours = allDay ? null : { from, to };
    // Only what changed: the rest keeps following the integration's own.
    const change = {
      ...(everyMinutes !== timing.everyMinutes ? { everyMinutes } : {}),
      ...(hours?.from !== timing.hours?.from || hours?.to !== timing.hours?.to
        ? { hours }
        : {}),
    };
    setBusy(true);
    setProblem(undefined);
    try {
      onSaved(await api.setWatchTiming(timing.integration, change));
      toast.success("Saved when watches check.");
    } catch {
      setProblem("Could not save when watches check.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <form
      className="grid gap-3"
      aria-labelledby={`${id}-h`}
      data-testid="watch-timing"
      onSubmit={(e) => void save(e)}
    >
      <div className="grid gap-1">
        <h3 id={`${id}-h`} className="m-0 text-base font-semibold">
          When watches check
        </h3>
        <p className="m-0 text-sm text-muted-foreground">
          For every bot. A watch can be set to check less often, or in other
          hours, by asking its bot.
        </p>
      </div>
      <div className="grid gap-1.5">
        <Label htmlFor={`${id}-every`}>Minutes between checks</Label>
        <Input
          id={`${id}-every`}
          inputMode="numeric"
          className="h-11 max-w-32"
          value={every}
          onChange={(e) => setEvery(e.target.value)}
        />
      </div>
      <div className="flex min-h-11 items-center gap-3">
        <Switch
          id={`${id}-all-day`}
          checked={allDay}
          onCheckedChange={(v) => setAllDay(v === true)}
        />
        <Label htmlFor={`${id}-all-day`}>All day and night</Label>
      </div>
      {!allDay && (
        <div className="grid max-w-80 grid-cols-2 gap-3">
          <div className="grid gap-1.5">
            <Label htmlFor={`${id}-from`}>From</Label>
            <Input
              id={`${id}-from`}
              type="time"
              className="h-11"
              value={from}
              onChange={(e) => setFrom(e.target.value)}
            />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor={`${id}-to`}>To</Label>
            <Input
              id={`${id}-to`}
              type="time"
              className="h-11"
              value={to}
              onChange={(e) => setTo(e.target.value)}
            />
          </div>
        </div>
      )}
      <Button
        type="submit"
        variant="outline"
        className="h-11 justify-self-start"
        disabled={busy}
      >
        Save times
      </Button>
      {problem && <Problem role="alert">{problem}</Problem>}
    </form>
  );
}
