/**
 * Immediate wake signal for the Seller Central reply sender on OpenClawHelper.
 *
 * Reuses `CODEX_IMAGE_WORKER_URL` (deriving sibling `/customer-hub-send-wake`
 * from `.../generate`) and `CODEX_IMAGE_WORKER_TOKEN`. Sends `{}` with
 * `redirect: "error"`, a short bounded timeout, no buyer/task data, and zero
 * retries. Returns a fixed safe status and never throws, so an already saved
 * approval or switch change is never lost or retried.
 */
import { prisma } from "@/lib/prisma";
import { hasQueuedAutoSendTasks } from "./cs-tasks";

const WORKER_URL_ENV = "CODEX_IMAGE_WORKER_URL";
const WORKER_TOKEN_ENV = "CODEX_IMAGE_WORKER_TOKEN";

export const CUSTOMER_HUB_SEND_WAKE_PATH = "/customer-hub-send-wake";
export const CUSTOMER_HUB_SEND_WAKE_TIMEOUT_MS = 2_500;

export type WakeSendStatus = "woken" | "skipped" | "failed";

export interface WakeSendOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  workerUrl?: string;
  workerToken?: string;
}

export function customerHubSendWakeEndpoint(
  generateUrl: string | undefined = process.env[WORKER_URL_ENV],
): string | null {
  const base = (generateUrl ?? "").trim();
  if (!base || !/\/generate\/?$/.test(base)) return null;
  return base.replace(/\/generate\/?$/, CUSTOMER_HUB_SEND_WAKE_PATH);
}

export async function wakeCustomerHubSender(
  opts?: WakeSendOptions,
): Promise<{ status: WakeSendStatus }> {
  const endpoint = customerHubSendWakeEndpoint(
    opts && "workerUrl" in opts ? opts.workerUrl : process.env[WORKER_URL_ENV],
  );
  const token = (
    (opts && "workerToken" in opts ? opts.workerToken : process.env[WORKER_TOKEN_ENV]) ?? ""
  ).trim();
  if (!endpoint || !token) return { status: "skipped" };

  const doFetch = opts?.fetchImpl ?? fetch;
  const timeoutMs = opts?.timeoutMs ?? CUSTOMER_HUB_SEND_WAKE_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await doFetch(endpoint, {
      method: "POST",
      redirect: "error",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: "{}",
      signal: controller.signal,
    });
    return { status: response.ok ? "woken" : "failed" };
  } catch {
    return { status: "failed" };
  } finally {
    clearTimeout(timer);
  }
}

export async function wakeSenderIfQueuedAutoSend(
  db = prisma,
  opts?: WakeSendOptions,
): Promise<{ status: WakeSendStatus }> {
  try {
    if (!(await hasQueuedAutoSendTasks(db))) return { status: "skipped" };
  } catch {
    return { status: "failed" };
  }
  return wakeCustomerHubSender(opts);
}
