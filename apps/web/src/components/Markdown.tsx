// Draws a bot's Markdown (feed posts, alerts, chat replies, a bot's
// instructions, memory pages) with react-markdown and GitHub-flavoured
// Markdown (remark-gfm: tables, strikethrough, task lists, autolinks).
//
// A bot's text comes from messages and articles other people wrote, so it is
// untrusted (Phase 3 addendum): raw HTML is dropped, never drawn; a link is
// shown as its text and address, and opens only after the owner is shown
// where it really goes and says yes (UrlText.tsx); an image as its
// description, never loaded. Nothing here makes a request or runs anything.

import type { ReactNode } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { OpenLink, openable, shortUrl, UrlText } from "./UrlText";

const headingClass = {
  1: "m-0 font-heading text-lg font-semibold",
  2: "m-0 font-heading text-base font-semibold",
  3: "m-0 font-heading text-sm font-semibold",
} as const;

/** The text inside a node, for comparing a link's text with its address. */
function textOf(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  return "";
}

const components: Components = {
  // Headings sit under the page's own: # is h3.
  h1: ({ children }) => <h3 className={headingClass[1]}>{children}</h3>,
  h2: ({ children }) => <h4 className={headingClass[2]}>{children}</h4>,
  h3: ({ children }) => <h5 className={headingClass[3]}>{children}</h5>,
  h4: ({ children }) => <h5 className={headingClass[3]}>{children}</h5>,
  h5: ({ children }) => <h5 className={headingClass[3]}>{children}</h5>,
  h6: ({ children }) => <h5 className={headingClass[3]}>{children}</h5>,
  p: ({ children }) => <p className="m-0">{children}</p>,
  ul: ({ children, className }) => (
    <ul
      className={
        className?.includes("contains-task-list")
          ? "m-0 grid list-none gap-1 pl-1"
          : "m-0 grid list-disc gap-1 pl-5"
      }
    >
      {children}
    </ul>
  ),
  ol: ({ children, start }) => (
    <ol className="m-0 grid list-decimal gap-1 pl-5" start={start}>
      {children}
    </ol>
  ),
  li: ({ children }) => <li className="[&>ol]:mt-1 [&>ul]:mt-1">{children}</li>,
  // A task list's box: shown, never a control.
  input: ({ checked }) => (
    <input
      type="checkbox"
      checked={Boolean(checked)}
      disabled
      readOnly
      className="mr-1.5 align-middle"
    />
  ),
  blockquote: ({ children }) => (
    <blockquote className="m-0 grid gap-1 border-l-3 border-border pl-3 text-muted-foreground">
      {children}
    </blockquote>
  ),
  hr: () => <hr className="m-0 my-1 border-border" />,
  pre: ({ children }) => (
    <pre className="m-0 max-h-[60vh] overflow-auto rounded-lg border bg-muted p-2 font-mono text-sm whitespace-pre-wrap wrap-anywhere [&>code]:bg-transparent [&>code]:p-0">
      {children}
    </pre>
  ),
  code: ({ children }) => (
    <code className="rounded bg-muted px-1 font-mono text-[0.9em]">
      {children}
    </code>
  ),
  del: ({ children }) => (
    <del className="text-muted-foreground">{children}</del>
  ),
  // Tables scroll sideways inside their own box on a phone; the page never does.
  table: ({ children }) => (
    <div
      className="max-w-full overflow-x-auto rounded-lg border"
      data-testid="md-table"
    >
      <table className="w-max min-w-full border-collapse text-sm">
        {children}
      </table>
    </div>
  ),
  thead: ({ children }) => <thead className="bg-muted/60">{children}</thead>,
  tr: ({ children }) => (
    <tr className="border-b last:border-b-0">{children}</tr>
  ),
  th: ({ children, style }) => (
    <th
      scope="col"
      className="border-b px-2.5 py-1.5 text-left font-semibold whitespace-nowrap"
      style={style}
    >
      {children}
    </th>
  ),
  td: ({ children, style }) => (
    <td
      className="max-w-72 px-2.5 py-1.5 align-top wrap-break-word"
      style={style}
    >
      {children}
    </td>
  ),
  // Not an <a>: the text, and the address when it differs (shortened to
  // its host and the start of its path). A tap asks before opening an http
  // or https address, and warns when the text names another site
  // (UrlText.tsx); any other address is shown, never opened.
  a: ({ children, href }) => {
    const text = textOf(children);
    if (href && href === text && openable(href))
      return (
        <span data-md-link="">
          <UrlText url={href} />
        </span>
      );
    const shown = (
      <>
        {children}
        {href && href !== text && href !== `mailto:${text}` ? (
          <span className="text-muted-foreground">
            {" ("}
            {shortUrl(href) ?? href})
          </span>
        ) : null}
      </>
    );
    return (
      <span data-md-link="">
        {href && openable(href) ? (
          <OpenLink url={href} text={text}>
            {shown}
          </OpenLink>
        ) : (
          shown
        )}
      </span>
    );
  },
  // Not an image: nothing is loaded.
  img: ({ alt }) => (
    <span className="text-muted-foreground">
      [image{alt ? `: ${alt}` : ""}]
    </span>
  ),
};

export function Markdown({ text }: { text: string }) {
  return (
    <div className="grid min-w-0 gap-2 wrap-anywhere">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={components}
        skipHtml
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}
