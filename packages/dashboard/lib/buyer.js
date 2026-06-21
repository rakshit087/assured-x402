import "server-only";

// Re-export the headless buyer client from the sibling package so the route
// handlers drive the exact same x402 purchase / refund / feedback logic.
export {
  payForResource,
  submitFeedback,
  waitForRefund,
} from "../../buyer/client.js";
