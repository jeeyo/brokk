// Push notifications, on the Alerts page: a switch that subscribes this
// browser (asking for notification permission only when the owner turns it
// on), its name, "Send a test", and the other subscribed devices with
// "Remove". When notifications are blocked, a sentence says how to allow
// them. Nothing here reads or stores chat text.

import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { UnauthorizedError } from "../api/client";
import {
  base64UrlToBytes,
  currentSubscription,
  LABEL_MAX,
  pushApi,
  pushSupported,
  registerServiceWorker,
  rememberedId,
  rememberId,
  subscriptionInput,
  type PushSubscriptionSummary,
} from "../api/push";
import { formatDateTime } from "../format";
import { goToLogin } from "../load";
import { Field } from "./Field";
import { Empty } from "./LoadState";
import { Notice, Problem } from "./Notice";
import { Pill } from "./Pill";
import { Section } from "./Section";

type State =
  | { kind: "loading" }
  | { kind: "unsupported" }
  | { kind: "off" }
  | { kind: "error" }
  | {
      kind: "ready";
      publicKey: string;
      subscriptions: PushSubscriptionSummary[];
      /** This browser's row, when it is subscribed. */
      mine: PushSubscriptionSummary | undefined;
      permission: NotificationPermission;
    };

function sameKey(a: ArrayBuffer | null | undefined, b: Uint8Array): boolean {
  if (!a) return false;
  const x = new Uint8Array(a);
  return x.length === b.length && x.every((v, i) => v === b[i]);
}

function deviceName(s: PushSubscriptionSummary): string {
  return s.label ?? "Unnamed device";
}

async function load(): Promise<State> {
  if (!pushSupported()) return { kind: "unsupported" };
  const publicKey = await pushApi.key();
  if (publicKey === null) return { kind: "off" };
  const [subscriptions, browserSub] = await Promise.all([
    pushApi.subscriptions(),
    currentSubscription(),
  ]);
  const id = rememberedId();
  const mine = browserSub ? subscriptions.find((s) => s.id === id) : undefined;
  return {
    kind: "ready",
    publicKey,
    subscriptions,
    mine,
    permission: Notification.permission,
  };
}

export function PushSetup() {
  const [state, setState] = useState<State>({ kind: "loading" });
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | undefined>();
  const [label, setLabel] = useState("");

  const refresh = useCallback(async () => {
    try {
      setState(await load());
    } catch (err) {
      if (err instanceof UnauthorizedError) goToLogin();
      else setState({ kind: "error" });
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  if (state.kind === "loading") return null;
  if (state.kind === "off") return null;

  const body = (() => {
    if (state.kind === "unsupported")
      return (
        <Empty>
          This browser cannot receive notifications. On a phone, open brokk in
          Chrome, or add it to the home screen first.
        </Empty>
      );
    if (state.kind === "error")
      return (
        <div className="flex flex-wrap items-center gap-2">
          <Problem>Could not read the notification settings.</Problem>
          <Button variant="outline" onClick={() => void refresh()}>
            Try again
          </Button>
        </div>
      );

    const { mine, permission, publicKey, subscriptions } = state;
    const others = subscriptions.filter((s) => s.id !== mine?.id);

    const turnOn = async () => {
      setProblem(undefined);
      setBusy(true);
      try {
        // Browsers ask only after the owner's own press.
        const asked = await Notification.requestPermission();
        if (asked !== "granted") {
          setState({ ...state, permission: asked });
          return;
        }
        const reg = await registerServiceWorker();
        if (!reg) throw new Error("no service worker");
        await navigator.serviceWorker.ready;
        const key = base64UrlToBytes(publicKey);
        let sub = await reg.pushManager.getSubscription();
        if (sub && !sameKey(sub.options.applicationServerKey, key)) {
          // Made with an older key: the server could not reach it.
          await sub.unsubscribe();
          sub = null;
        }
        sub ??= await reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: key,
        });
        const input = subscriptionInput(sub.toJSON(), label);
        if (!input) throw new Error("subscription without keys");
        const { id } = await pushApi.subscribe(input);
        rememberId(id);
        setLabel("");
        await refresh();
        toast.success("Notifications are on for this device.");
      } catch (err) {
        if (err instanceof UnauthorizedError) goToLogin();
        else setProblem("Could not turn on notifications. Try again.");
      } finally {
        setBusy(false);
      }
    };

    const turnOff = async () => {
      setProblem(undefined);
      setBusy(true);
      try {
        if (mine) await pushApi.remove(mine.id).catch(ignoreMissing);
        const sub = await currentSubscription();
        await sub?.unsubscribe();
        rememberId(null);
        await refresh();
        toast.success("Notifications are off for this device.");
      } catch (err) {
        if (err instanceof UnauthorizedError) goToLogin();
        else setProblem("Could not turn off notifications. Try again.");
      } finally {
        setBusy(false);
      }
    };

    const sendTest = async () => {
      setProblem(undefined);
      setBusy(true);
      try {
        const r = await pushApi.test();
        if (r.sent > 0)
          toast.success(
            `Test sent to ${r.sent} ${r.sent === 1 ? "device" : "devices"}.`,
          );
        else toast.error("No device received the test.");
        if (r.gone > 0 || r.failed > 0) await refresh();
      } catch (err) {
        if (err instanceof UnauthorizedError) goToLogin();
        else setProblem("Could not send a test.");
      } finally {
        setBusy(false);
      }
    };

    const remove = async (s: PushSubscriptionSummary) => {
      setProblem(undefined);
      try {
        await pushApi.remove(s.id).catch(ignoreMissing);
        await refresh();
      } catch (err) {
        if (err instanceof UnauthorizedError) goToLogin();
        else setProblem(`Could not remove ${deviceName(s)}.`);
      }
    };

    return (
      <>
        {permission === "denied" ? (
          <Notice data-testid="push-blocked">
            Notifications are blocked for brokk in this browser. To allow them,
            open the site settings (the icon left of the address), set
            Notifications to Allow, and reload this page.
          </Notice>
        ) : (
          <Label
            className="inline-flex min-h-11 cursor-pointer items-center gap-2.5 font-normal"
            data-testid="push-switch-row"
          >
            <Switch
              checked={mine !== undefined}
              disabled={busy}
              onCheckedChange={(on) => void (on ? turnOn() : turnOff())}
            />
            Notifications on this device
          </Label>
        )}

        {mine ? (
          <div className="grid gap-2" data-testid="push-this-device">
            <p className="m-0 wrap-anywhere">
              On, as <strong>{deviceName(mine)}</strong>
              {mine.failing && (
                <>
                  {" "}
                  <Pill tone="warn">Not reaching it</Pill>
                </>
              )}
            </p>
            <div className="flex flex-wrap gap-2">
              <Button
                variant="outline"
                disabled={busy}
                onClick={() => void sendTest()}
              >
                Send a test
              </Button>
            </div>
          </div>
        ) : (
          permission !== "denied" && (
            <Field label="Name for this device (optional)">
              <Input
                value={label}
                maxLength={LABEL_MAX}
                placeholder="Phone"
                onChange={(e) => setLabel(e.target.value)}
              />
            </Field>
          )
        )}

        {problem && <Problem role="alert">{problem}</Problem>}

        <div className="grid gap-2">
          <h3 className="m-0 text-base font-semibold">Other devices</h3>
          {others.length === 0 ? (
            <Empty>None.</Empty>
          ) : (
            <ul
              className="m-0 grid list-none gap-2 p-0"
              data-testid="push-devices"
            >
              {others.map((s) => (
                <li
                  key={s.id}
                  className="flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-1.5"
                  data-testid="push-device"
                >
                  <span className="min-w-0 wrap-anywhere">
                    <strong>{deviceName(s)}</strong>{" "}
                    <span className="text-sm text-muted-foreground">
                      added {formatDateTime(s.createdAt)}
                    </span>
                    {s.failing && (
                      <>
                        {" "}
                        <Pill tone="warn">Not reaching it</Pill>
                      </>
                    )}
                  </span>
                  <Button variant="outline" onClick={() => void remove(s)}>
                    Remove
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </div>
      </>
    );
  })();

  return (
    <Section id="push-h" title="Notifications">
      <div className="grid gap-3" data-testid="push-setup">
        {body}
      </div>
    </Section>
  );
}

/** A subscription already gone from the server is as good as removed. */
function ignoreMissing(err: unknown): void {
  if (
    typeof err === "object" &&
    err !== null &&
    "status" in err &&
    (err as { status: unknown }).status === 404
  )
    return;
  throw err;
}
