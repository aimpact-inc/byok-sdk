// Test fixture: the loader captures and digests this stdio entry; no test runs it.
export async function compute_dcf_valuation({ tsCode }) {
  return { widgetSpec: { tsCode, rows: [] } };
}
