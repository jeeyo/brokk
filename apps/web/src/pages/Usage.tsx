// Phase 11 step 3: the signed-in user's limits and use, from the account
// sheet. Runs, model tokens and sandbox minutes today and this month, and
// attached files against their storage limit. The admin sets the limits.

import { api, type Usage, type UsagePeriod } from "../api/client";
import { NotReady } from "../components/LoadState";
import { Section } from "../components/Section";
import { useLoad } from "../load";

const number = new Intl.NumberFormat();

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline justify-between gap-3">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="m-0 font-medium tabular-nums">{value}</dd>
    </div>
  );
}

function Period({ p, runsLimit }: { p: UsagePeriod; runsLimit?: number }) {
  return (
    <dl className="m-0 grid gap-2">
      <Row
        label="Runs"
        value={
          runsLimit === undefined
            ? number.format(p.runs)
            : `${number.format(p.runs)} of ${number.format(runsLimit)}`
        }
      />
      <Row label="Model tokens" value={number.format(p.tokens)} />
      <Row label="Sandbox minutes" value={number.format(p.sandboxMinutes)} />
    </dl>
  );
}

/** A user's use, for this page and the admin's Users page. */
export function UsageSummary({ usage }: { usage: Usage }) {
  return (
    <div className="grid gap-4" data-testid="usage">
      <div className="grid gap-2">
        <h3 className="m-0 text-sm font-semibold">Today</h3>
        <Period p={usage.today} runsLimit={usage.limits.runsPerDay} />
      </div>
      <div className="grid gap-2">
        <h3 className="m-0 text-sm font-semibold">This month</h3>
        <Period p={usage.month} />
      </div>
      <dl className="m-0 grid gap-2">
        <Row
          label="Attached files"
          value={`${usage.attachmentMb} of ${number.format(usage.limits.attachmentMb)} MB`}
        />
      </dl>
    </div>
  );
}

export function UsagePage() {
  const [state, reload] = useLoad(() => api.myUsage(), []);
  return (
    <Section id="usage" title="Your use">
      <NotReady state={state} what="usage" onRetry={reload} />
      {state.kind === "ready" && (
        <>
          <UsageSummary usage={state.value} />
          <p className="m-0 text-sm text-muted-foreground">
            The daily run limit resets at midnight. The admin sets your limits.
          </p>
        </>
      )}
    </Section>
  );
}
