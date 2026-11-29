type SearchIdentity = {
  veeqoOrderId: string | null;
  channelKind: string | null;
  orderNumber: string;
};

export function shippingSearchKey(hit: SearchIdentity) {
  return hit.veeqoOrderId && /^\d+$/.test(hit.veeqoOrderId)
    ? `veeqo:${hit.veeqoOrderId}`
    : `source:${hit.channelKind ?? ""}:${hit.orderNumber.trim().toUpperCase()}`;
}

export function isShownShippingOrder(hit: SearchIdentity, shownVeeqoIds: ReadonlySet<string>) {
  return !!hit.veeqoOrderId && shownVeeqoIds.has(hit.veeqoOrderId);
}
