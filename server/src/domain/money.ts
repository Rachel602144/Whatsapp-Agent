const indianNumberFormatter = new Intl.NumberFormat("en-IN", { maximumFractionDigits: 0 });

/** ₹1,23,456 style formatting (Indian digit grouping). */
export function formatRupees(amountRupees: number): string {
  return `₹${indianNumberFormatter.format(amountRupees)}`;
}

export function roundUpToMultiple(value: number, multiple: number): number {
  if (!Number.isFinite(value)) throw new Error(`Cannot round a non-finite value: ${value}`);
  if (!Number.isInteger(multiple) || multiple < 1) throw new Error(`Rounding multiple must be a positive integer, got ${multiple}`);
  return Math.ceil(value / multiple) * multiple;
}

export function rupeesToPaise(amountRupees: number): number {
  if (!Number.isInteger(amountRupees)) throw new Error(`Rupee amounts must be whole numbers, got ${amountRupees}`);
  return amountRupees * 100;
}
