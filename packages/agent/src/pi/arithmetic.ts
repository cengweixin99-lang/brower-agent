// Evaluate a bounded batch of sums of products. This covers quantities, fees,
// and differences without executing model-supplied code.
export function calculateRows(input: unknown): string {
  if (!Array.isArray(input) || !input.length || input.length > 32) throw new Error("invalid_calculations");
  const rows = input.map((entry: unknown) => {
    if (
      !entry ||
      typeof entry !== "object" ||
      !("label" in entry) ||
      typeof entry.label !== "string" ||
      !entry.label.trim() ||
      entry.label.length > 100 ||
      !("terms" in entry) ||
      !Array.isArray(entry.terms) ||
      !entry.terms.length ||
      entry.terms.length > 16
    )
      throw new Error("invalid_calculation");
    let value = 0;
    for (const factors of entry.terms as unknown[]) {
      if (!Array.isArray(factors) || !factors.length || factors.length > 8) throw new Error("invalid_term");
      let product = 1;
      for (const n of factors as unknown[]) {
        if (typeof n !== "number" || !Number.isSafeInteger(n)) throw new Error("use_safe_integers");
        product *= n;
        if (!Number.isSafeInteger(product)) throw new Error("calculation_overflow");
      }
      value += product;
      if (!Number.isSafeInteger(value)) throw new Error("calculation_overflow");
    }
    return { label: entry.label, value, signed: value > 0 ? `+${value}` : String(value) };
  });
  return JSON.stringify(rows.sort((a, b) => a.value - b.value));
}
