export function calculateTicketServiceFee(
  priceCents: number,
  settings: Record<string, number>
): number {
  if (priceCents <= 0) return 0;
  const pct = Math.round((priceCents * (settings.service_fee_percent ?? 8)) / 100);
  const minFee = settings.service_fee_min ?? 500;
  return Math.max(pct, minFee);
}
