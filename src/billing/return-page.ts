// The page Stripe Checkout and the Billing Portal send a person back to. It is a
// browser page, so like the /connect pages (src/mcp/front.ts) it is not in api/openapi.yaml,
// which is the CLI's contract. It is static: no sign-in, and nothing is read from the request,
// the stores or Stripe, so it serves whether or not billing is configured.
import type { Handler } from "../http.js";
import type { Logger } from "../log.js";
import { billingReturnPage } from "../mcp/html.js";

/** The deployment's `billing_return_url` is this path on the API's own URL (infra/environments). */
export const BILLING_RETURN_PATH = "/billing/return";

export function withBillingReturnPage(next: Handler, logger: Logger): Handler {
  return async (req) => {
    if (req.method.toUpperCase() === "GET" && req.path === BILLING_RETURN_PATH) {
      const started = Date.now();
      const res = billingReturnPage();
      logger.info("request", {
        method: "GET",
        route: BILLING_RETURN_PATH,
        status: res.status,
        ms: Date.now() - started,
      });
      return res;
    } else {
      return next(req);
    }
  };
}
