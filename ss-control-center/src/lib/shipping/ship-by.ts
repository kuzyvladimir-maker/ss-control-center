import { utcToPacificYMD } from "./dates";
import { ownShipBy } from "./own-deadline";

type VeeqoDates = {
  dispatch_date?: string | null;
  due_date?: string | null;
  created_at?: string | null;
};

export function isAmazonShippingChannel(channel: string): boolean {
  return channel === "amazon" || channel === "amazon_marketplace";
}

export function resolveShipBy(
  order: VeeqoDates,
  channel: string,
  amazonShipBy?: Date | null,
): { shipBy: string | null; estimated: boolean } {
  const isAmazon = isAmazonShippingChannel(channel);
  if (isAmazon && amazonShipBy && Number.isFinite(amazonShipBy.getTime())) {
    return { shipBy: utcToPacificYMD(amazonShipBy), estimated: false };
  }
  const raw = isAmazon ? order.dispatch_date : order.dispatch_date ?? order.due_date;
  if (raw && Number.isFinite(new Date(raw).getTime())) {
    return { shipBy: utcToPacificYMD(raw), estimated: false };
  }
  // Amazon's Veeqo due_date is Deliver by. Without a ship date we cannot
  // call the order overdue just because an internal estimate has passed.
  const shipBy = isAmazon ? null : ownShipBy(order.created_at);
  return { shipBy, estimated: shipBy !== null };
}
