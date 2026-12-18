/** Stands in for `cloudflare:workers` on Node: exports.default.fetch calls the Worker's fetch. */
import worker from "../../src/index";
import { createExecutionContext, env } from "./cloudflare-test";

export const exports = {
  default: {
    fetch: (input: string | Request, init?: RequestInit) =>
      worker.fetch!(new Request(input, init) as Request<unknown, IncomingRequestCfProperties>, env, createExecutionContext()),
  },
};
