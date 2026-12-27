// Tool `view_render` (Phase 6 addendum, "The render tool"): accepts A2UI's
// Express format, checks it with A2UI's library for agents and brokk's own
// walk, and stores the checked messages. A refusal is the tool error
// `view_invalid:<reason>` and nothing else: the library's messages can
// quote the model's text, so they are never returned, logged or stored.

import { getLogger, getTracer } from "@brokk/telemetry";
import { VIEW_LIMITS } from "@brokk/views";
import { outputInstruments } from "../observe/output-instruments.js";
import { addTurn } from "../runs/turns.js";
import { viewPromptSnippet } from "../views/catalog.js";
import { insertView } from "../views/store.js";
import { checkExpress } from "../views/validate.js";
import { ToolError, type ToolDef } from "./types.js";

const log = getLogger("tools");

export const VIEW_NOTE = "The view is shown to the owner.";

let description: string | undefined;

function viewDescription(): string {
  description ??= [
    "Show the owner a table or a list, drawn in brokk's web page. Use it for things to look at (a plan, a schedule, a comparison); it cannot ask, approve or submit anything.",
    "Write `express` in A2UI Express with only Text, List and Table. Every value is a literal: no data bindings ($...), no Event(...), no check rules (?...), no functions. There are no images, buttons or input fields, and links are shown as plain text.",
    `Limits: Text at most ${VIEW_LIMITS.textMax} characters; List at most ${VIEW_LIMITS.listChildrenMax} children; Table ${VIEW_LIMITS.tableColumnsMin} to ${VIEW_LIMITS.tableColumnsMax} columns, at most ${VIEW_LIMITS.tableRowsMax} rows, each row as long as columns, each cell at most ${VIEW_LIMITS.cellMax} characters; at most ${VIEW_LIMITS.componentsMax} components in a view.`,
    "Example:",
    'root = List([heading, plans])\nheading = Text("This week", variant="heading")\nplans = Table(columns=["Day", "Plan"], rows=[["Sat 21 Nov", "Lunch"], ["Sun 22 Nov", "Market"]])',
    "A refusal answers view_invalid:<reason>; then answer in plain text instead.",
    "",
    viewPromptSnippet(),
  ].join("\n\n");
  return description;
}

export const viewRender: ToolDef = {
  name: "view_render",
  get description() {
    return viewDescription();
  },
  inputSchema: {
    type: "object",
    properties: {
      title: { type: "string", minLength: 1, maxLength: VIEW_LIMITS.titleMax },
      express: {
        type: "string",
        minLength: 1,
        maxLength: VIEW_LIMITS.expressMax,
      },
    },
    required: ["title", "express"],
    additionalProperties: false,
  },
  async run(args, { run, q }) {
    const title = args["title"];
    if (
      typeof title !== "string" ||
      title.trim() === "" ||
      title.length > VIEW_LIMITS.titleMax
    )
      throw new ToolError("bad_input", "title");
    const express = args["express"];
    if (
      typeof express !== "string" ||
      express.trim() === "" ||
      express.length > VIEW_LIMITS.expressMax
    )
      throw new ToolError("bad_input", "express");

    const span = getTracer("views").startSpan("view.check", {
      attributes: { "run.id": run.runId },
    });
    const checked = (() => {
      try {
        return checkExpress(express);
      } finally {
        span.end();
      }
    })();
    if (!checked.ok) {
      span.setAttribute("view.reason", checked.reason);
      outputInstruments().view("refused", checked.reason);
      log.info("view.refused", {
        "run.id": run.runId,
        "view.reason": checked.reason,
      });
      throw new ToolError("view_invalid", checked.reason);
    }
    span.setAttribute("components", checked.components);

    const conversationId = run.mode === "owner" ? run.conversationId : null;
    const viewId = await insertView(q, {
      botId: run.botId,
      runId: run.runId,
      conversationId,
      title: title.trim().replace(/\s+/g, " "),
      source: express,
      messages: checked.messages,
      components: checked.components,
    });
    if (conversationId) {
      await addTurn(q, conversationId, {
        role: "view",
        runId: run.runId,
        viewId,
      });
    }
    outputInstruments().view("ok");
    log.info("view.stored", {
      "run.id": run.runId,
      "view.id": viewId,
      components: checked.components,
    });
    return { items: [{ viewId }], note: VIEW_NOTE };
  },
};
