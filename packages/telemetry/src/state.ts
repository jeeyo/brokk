// Settings shared by setup and the logger.
export const state = {
  serviceName: "brokk",
  /** Write log lines to stdout. True until setup decides otherwise. */
  console: true,
  /** Exports everything buffered; set by setupTelemetry, used by the crash handlers. */
  flush: undefined as (() => Promise<void>) | undefined,
};
