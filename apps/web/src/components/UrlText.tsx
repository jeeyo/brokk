// Web addresses in a bot's text (untrusted: Markdown.tsx) and in the
// owner's own messages. An address is shown short, so it does not take over
// a phone screen: the host in full, so where it points is always plain, and
// the start of the path. A tap asks first, then opens it in the browser.
//
// Not an <a href>: a long press ("Open in new tab") or a middle click would
// open a real link without asking. Only http and https open.

import { CopyIcon, ExternalLinkIcon, TriangleAlertIcon } from "lucide-react";
import { useState, type KeyboardEvent, type ReactNode } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";

/** Addresses in running text: http(s), up to a space or closing bracket. */
const URL_RE = /https?:\/\/[^\s<>()[\]{}"'`]+[^\s<>()[\]{}"'`.,;:!?]/g;

/** Past this many characters (after the host), the path is folded. */
const PATH_KEEP = 22;

/** The address, if it is one that may be opened (http or https). */
export function openable(url: string): URL | null {
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:" ? u : null;
  } catch {
    return null;
  }
}

const bareHost = (host: string) => host.toLowerCase().replace(/^www\./, "");

/**
 * The short form of an address, or null when it is short already (or is
 * not one): `host/path/start…`. The host is never cut.
 */
export function shortUrl(url: string): string | null {
  const u = openable(url);
  if (!u) return null;
  const rest = (u.pathname === "/" ? "" : u.pathname) + u.search + u.hash;
  if (rest.length <= PATH_KEEP) return null;
  // Cut at a `/` where one falls near the limit, so a word is not halved.
  const head = rest.slice(0, PATH_KEEP);
  const slash = head.lastIndexOf("/");
  const kept = slash > 6 ? head.slice(0, slash + 1) : head;
  return `${bareHost(u.host)}${kept}…`;
}

/** Second-level endings sold as one: `co.th`, `co.uk`, `com.au`, `ac.th`… */
const SECOND_LEVEL = new Set([
  "ac",
  "co",
  "com",
  "edu",
  "go",
  "gov",
  "in",
  "mi",
  "ne",
  "net",
  "or",
  "org",
]);

/**
 * The site a host belongs to, the part that decides where a page comes from:
 * `login-verify.example` for `kasikornbank.com.login-verify.example`, and
 * `bank.co.th` for `www.bank.co.th`. An approximation (no public suffix
 * list), for showing it plainly.
 */
export function siteOf(hostname: string): string {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (/^[\d.]+$/.test(host) || host.includes(":")) return host;
  const labels = host.split(".");
  if (labels.length <= 2) return host;
  const last = labels[labels.length - 1] ?? "";
  const second = labels[labels.length - 2] ?? "";
  const keep = last.length === 2 && SECOND_LEVEL.has(second) ? 3 : 2;
  return labels.slice(-keep).join(".");
}

/**
 * The site a link's text names, when it names one that is not where the
 * link goes (`[paypal.com](https://evil.example)`), or null.
 */
export function misleadingText(text: string, url: string): string | null {
  const u = openable(url);
  const m = /(?:https?:\/\/)?((?:[a-z0-9-]+\.)+[a-z]{2,})(?=[/:?#\s]|$)/i.exec(
    text.trim(),
  );
  if (!u || !m?.[1]) return null;
  const named = bareHost(m[1]);
  // The same site (or a part of it) is fine; a look-alike in front of
  // another site (`bank.com.evil.example`) is not.
  return siteOf(named) === siteOf(u.hostname) ? null : named;
}

/**
 * Something in a message that opens an address, after asking: `children`
 * is what is shown (the short address, or a Markdown link's text).
 */
export function OpenLink({
  url,
  text,
  className,
  children,
}: {
  url: string;
  /** A Markdown link's own text, checked against where the link goes. */
  text?: string;
  className?: string;
  children: ReactNode;
}) {
  const [asking, setAsking] = useState(false);
  const u = openable(url);
  if (!u) return <>{children}</>;
  const ask = () => setAsking(true);
  const onKey = (e: KeyboardEvent) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    e.preventDefault();
    ask();
  };
  return (
    <>
      {/* A span, not a <button>: a button is laid out as a box even when
          inline, so an address would jump to its own line. */}
      <span
        role="link"
        tabIndex={0}
        className={cn(
          "cursor-pointer rounded-sm underline decoration-current/40 underline-offset-3 outline-none focus-visible:ring-2 focus-visible:ring-ring/50 active:opacity-60",
          className,
        )}
        title={url}
        data-testid="url-text"
        onClick={ask}
        onKeyDown={onKey}
      >
        {children}
      </span>
      <ConfirmOpen
        url={u}
        warn={text ? misleadingText(text, url) : null}
        open={asking}
        onOpenChange={setAsking}
      />
    </>
  );
}

/** An address in a message: shown short, opened after asking. */
export function UrlText({
  url,
  className,
}: {
  url: string;
  className?: string;
}) {
  if (!openable(url)) return <>{url}</>;
  return (
    <OpenLink url={url} className={cn("wrap-anywhere", className)}>
      {shortUrl(url) ?? url}
    </OpenLink>
  );
}

/** The question before an address opens: where it really goes. */
function ConfirmOpen({
  url,
  warn,
  open,
  onOpenChange,
}: {
  url: URL;
  warn: string | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const href = url.href;
  const site = siteOf(url.hostname);
  const go = () => {
    // No opener and no referrer: the page learns nothing of brokk.
    window.open(href, "_blank", "noopener,noreferrer");
    onOpenChange(false);
  };
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(href);
      toast.success("Address copied.");
    } catch {
      toast.error("Could not copy the address.");
    }
    onOpenChange(false);
  };
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-testid="confirm-open">
        <DialogHeader>
          <DialogTitle>Open this link?</DialogTitle>
          <DialogDescription>
            It opens in your browser. Check that this is where you meant to go.
          </DialogDescription>
        </DialogHeader>
        <div className="grid min-w-0 gap-1.5 rounded-lg bg-muted p-3">
          {/* The site in bold, what comes before it dimmed: in
              `bank.com.login-verify.example` the page is login-verify's. */}
          <span
            className="text-base wrap-anywhere"
            data-testid="confirm-open-host"
          >
            <span className="text-muted-foreground">
              {url.hostname.slice(0, url.hostname.length - site.length)}
            </span>
            <strong className="font-semibold">{site}</strong>
          </span>
          <span className="max-h-32 overflow-y-auto overscroll-none font-mono text-xs text-muted-foreground wrap-anywhere select-all">
            {href}
          </span>
        </div>
        {warn && (
          <p
            className="m-0 flex items-start gap-2 rounded-lg bg-warning p-3 text-sm text-warning-foreground"
            role="alert"
            data-testid="confirm-open-warn"
          >
            <TriangleAlertIcon aria-hidden className="mt-0.5 size-4 shrink-0" />
            <span>
              The link says <strong>{warn}</strong>, but it goes to{" "}
              <strong>{site}</strong>.
            </span>
          </p>
        )}
        <div className="grid gap-2 wide:flex wide:flex-row-reverse">
          {/* With a warning, Cancel is the easy choice and Open is not. */}
          {warn && <Button onClick={() => onOpenChange(false)}>Cancel</Button>}
          <Button
            variant={warn ? "destructive" : "default"}
            onClick={go}
            data-testid="confirm-open-go"
          >
            <ExternalLinkIcon aria-hidden />
            {warn ? "Open anyway" : "Open"}
          </Button>
          <Button variant="outline" onClick={() => void copy()}>
            <CopyIcon aria-hidden />
            Copy address
          </Button>
          {!warn && (
            <Button variant="ghost" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** Plain text with any addresses in it shown as UrlText. */
export function TextWithUrls({ text }: { text: string }): ReactNode {
  const parts: ReactNode[] = [];
  let last = 0;
  for (const m of text.matchAll(URL_RE)) {
    const at = m.index;
    if (at > last) parts.push(text.slice(last, at));
    parts.push(<UrlText key={at} url={m[0]} />);
    last = at + m[0].length;
  }
  if (last === 0) return text;
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}
