// How a view is checked (Phase 6 addendum, "The render tool"), in order; the
// first failure is the answer:
//
// 1. Wrap the text in <a2ui> ... </a2ui> unless it already starts so.
// 2. @a2ui/agent parses it (Express) against brokk's catalog, with no state.
// 3. No text outside the block; exactly one surface.
// 4. validatePayload: the library's own check of the finished messages.
// 5. brokk's own walk (@brokk/views' checkViewMessages), which does not
//    depend on the library.
//
// A refusal is one reason from VIEW_REASONS. The library's error messages
// can quote the model's text, so they are never returned, logged or stored.

import {
  A2uiCompilationError,
  A2uiCompilationParseError,
  A2uiError,
  ExpressForbiddenDatabindingError,
  ExpressMissingRequiredPropertyError,
  ExpressParseError,
  ExpressSyntaxError,
  ExpressUndefinedChildError,
  ExpressUndefinedRootError,
  ExpressUnknownComponentError,
  ExpressUnknownFunctionError,
  ExpressUnknownPropertyError,
  ParseError,
  validatePayload,
  type A2uiRequestProcessor,
} from "@a2ui/agent";
import { checkViewMessages, type ViewReason } from "@brokk/views";
import { newViewProcessor, viewCatalog } from "./catalog.js";

export type ViewCheckResult =
  | { ok: true; messages: unknown[]; components: number }
  | { ok: false; reason: ViewReason };

const OPEN = "<a2ui>";
const CLOSE = "</a2ui>";

/** Step 1. */
export function wrapExpress(express: string): string {
  return express.trimStart().startsWith(OPEN)
    ? express
    : `${OPEN}\n${express}\n${CLOSE}`;
}

/** The reason for an Express compiler error, by its class. */
function expressReason(cause: unknown): ViewReason | undefined {
  if (cause instanceof ExpressUnknownComponentError)
    return "component_not_allowed";
  if (
    cause instanceof ExpressUnknownPropertyError ||
    cause instanceof ExpressForbiddenDatabindingError
  )
    return "property_not_allowed";
  if (
    cause instanceof ExpressMissingRequiredPropertyError ||
    cause instanceof ExpressUndefinedRootError ||
    cause instanceof ExpressUndefinedChildError
  )
    return "missing_property";
  if (cause instanceof ExpressUnknownFunctionError)
    return "function_not_allowed";
  if (cause instanceof ExpressSyntaxError || cause instanceof ExpressParseError)
    return "syntax";
  return undefined;
}

/**
 * The library refused messages it compiled (a value of the wrong kind, a
 * limit, a dangling reference): compile the blocks again without the
 * state check and let brokk's walk name the reason.
 */
function reasonFromCompiled(
  processor: A2uiRequestProcessor,
  text: string,
): ViewReason {
  try {
    const messages: unknown[] = [];
    for (const part of processor.parser.unwrap(text)) {
      if (part.type === "a2ui")
        messages.push(...processor.parser.compile(part.a2uiRaw, true));
    }
    const walked = checkViewMessages(messages);
    return walked.ok ? "invalid" : walked.reason;
  } catch {
    return "invalid";
  }
}

/** The reason for an error thrown by step 2. */
function libraryReason(
  err: unknown,
  processor: A2uiRequestProcessor,
  text: string,
): ViewReason {
  if (err instanceof A2uiCompilationError) {
    const byCause = expressReason(err.cause);
    if (byCause) return byCause;
    if (err instanceof A2uiCompilationParseError) return "syntax";
    return "invalid";
  }
  const direct = expressReason(err);
  if (direct) return direct;
  if (err instanceof ParseError) return "syntax";
  if (err instanceof A2uiError) return reasonFromCompiled(processor, text);
  return "invalid";
}

/** Checks one `view_render` input. Never throws for bad input. */
export function checkExpress(express: string): ViewCheckResult {
  const text = wrapExpress(express);
  const processor = newViewProcessor();
  let parts: ReturnType<A2uiRequestProcessor["parseResponse"]>;
  try {
    parts = processor.parseResponse(text);
  } catch (err) {
    return { ok: false, reason: libraryReason(err, processor, text) };
  }

  const messages: unknown[] = [];
  for (const part of parts) {
    if (part.type === "text") {
      if (part.text.trim() !== "") return { ok: false, reason: "text_outside" };
    } else {
      messages.push(...part.a2ui);
    }
  }
  const surfaces = messages.filter(
    (m) => typeof m === "object" && m !== null && "createSurface" in m,
  ).length;
  if (surfaces !== 1) return { ok: false, reason: "not_one_surface" };

  try {
    validatePayload([viewCatalog()], messages);
  } catch (err) {
    const walked = checkViewMessages(messages);
    return {
      ok: false,
      reason: walked.ok ? (expressReason(err) ?? "invalid") : walked.reason,
    };
  }

  const walked = checkViewMessages(messages);
  if (!walked.ok) return walked;
  return { ok: true, messages, components: walked.components };
}
