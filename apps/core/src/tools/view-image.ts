// Tool `view_image` (Phase 6 addendum, "The view image tool"): fetches an
// image message through brokk-line's `fetch_image` and gives it to the model
// in the tool result, as MCP image content after the text part (C6 q09).
// The run record keeps `{ messageId, contentType, bytes }`; the image itself
// is not stored by brokk-core.

import { IntegrationError, LINE_INTEGRATION } from "@brokk/integration-api";
import { getLogger, getTracer } from "@brokk/telemetry";
import { GrantError } from "../integrations/grants.js";
import { outputInstruments } from "../observe/output-instruments.js";
import { seenSeqs } from "./integration-read.js";
import { ToolError, type ToolDef } from "./types.js";

const log = getLogger("tools");

export const IMAGE_TYPES = [
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
] as const;

export const viewImage: ToolDef = {
  name: "view_image",
  description:
    "Look at the picture of one LINE image message you were given or read (kind `image`). Use it only when the messages around it make the picture matter; never look at every image. Stickers and audio cannot be read.",
  readIntegration: LINE_INTEGRATION,
  outsideTransaction: true,
  inputSchema: {
    type: "object",
    properties: {
      messageId: { type: "string", minLength: 1, maxLength: 200 },
    },
    required: ["messageId"],
    additionalProperties: false,
  },
  async run(args, { run, ctx, q }) {
    const messageId = args["messageId"];
    if (
      typeof messageId !== "string" ||
      messageId === "" ||
      messageId.length > 200
    )
      throw new ToolError("bad_input", "messageId");
    try {
      return await give(messageId);
    } catch (err) {
      const outcome =
        err instanceof ToolError && err.outcome === "refused"
          ? "refused"
          : "error";
      outputInstruments().viewImage(outcome);
      throw err;
    }

    async function give(id: string) {
      const seen = await seenSeqs(q, run.runId);
      const rows = seen.length
        ? await q<{ kind: string; media_ref: string | null }[]>`
            select kind, media_ref from events
            where seq = any(${seen}::bigint[]) and integration = ${LINE_INTEGRATION}
              and external_id = ${id}
            limit 1`
        : [];
      const row = rows[0];
      if (!row) throw new ToolError("unknown_source");
      if (row.kind !== "image" || row.media_ref === null)
        throw new ToolError("not_image");

      const given = await q<{ n: number }[]>`
        select count(*)::int as n from run_tool_calls
        where run_id = ${run.runId} and tool = 'view_image' and outcome = 'ok'`;
      if ((given[0]?.n ?? 0) >= ctx.config.viewImagePerRun)
        throw new ToolError("image_limit");

      if (!ctx.line) throw new ToolError("integration_unavailable");
      const span = getTracer("tools").startSpan("image.fetch", {
        attributes: { "run.id": run.runId },
      });
      let image: { bytes: Uint8Array; contentType: string };
      try {
        image = await ctx.line.fetchImage(run.botId, { messageId: id });
        span.setAttribute("bytes", image.bytes.length);
        if ((IMAGE_TYPES as readonly string[]).includes(image.contentType))
          span.setAttribute("image.type", image.contentType);
      } catch (err) {
        if (err instanceof IntegrationError) {
          span.setAttribute("error.type", err.code);
          if (err.code === "media_missing" || err.code === "not_found")
            throw new ToolError("not_found");
          throw new ToolError("integration_unavailable");
        }
        if (err instanceof GrantError) throw new ToolError("not_granted");
        throw err;
      } finally {
        span.end();
      }
      if (!(IMAGE_TYPES as readonly string[]).includes(image.contentType))
        throw new ToolError("not_image");
      if (image.bytes.length > ctx.config.viewImageMaxBytes)
        throw new ToolError("image_too_large");

      outputInstruments().viewImage("ok", image.bytes.length);
      log.info("image.given", {
        "run.id": run.runId,
        bytes: image.bytes.length,
        "image.type": image.contentType,
      });
      return {
        items: [
          {
            messageId: id,
            contentType: image.contentType,
            bytes: image.bytes.length,
          },
        ],
        images: [{ mimeType: image.contentType, bytes: image.bytes }],
      };
    }
  },
};
