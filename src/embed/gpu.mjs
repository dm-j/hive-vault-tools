// EMBED_GPU: false (default: CPU only), "auto" (a GPU if one works, otherwise CPU), or "cuda" | "vulkan" | "metal".
// The time budgets adapt on their own: they use the measured ms per input, so a GPU simply makes them roomier.
export function parseGpu(v) {
  if (v === undefined || v === "" || v === "false" || v === "0" || v === "cpu") return false;
  if (["auto", "cuda", "vulkan", "metal"].includes(v)) return v;
  throw new Error(`EMBED_GPU must be false, auto, cuda, vulkan or metal (got "${v}")`);
}
