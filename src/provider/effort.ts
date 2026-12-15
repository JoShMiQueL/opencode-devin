export const EFFORT_LEVELS = ["none", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export function effortIndex(segments: string[]): number {
  for (let i = segments.length - 1; i > 0; i--) {
    if ((EFFORT_LEVELS as readonly string[]).includes(segments[i])) return i;
  }
  return -1;
}

export function splitEffortSuffix(uid: string): { base: string; effort?: string } {
  const segments = uid.split("-");
  const index = effortIndex(segments);
  if (index === -1) return { base: uid };
  return {
    base: [...segments.slice(0, index), ...segments.slice(index + 1)].join("-"),
    effort: segments[index],
  };
}

export function withEffortSuffix(modelUid: string, effort: string): string {
  const segments = modelUid.split("-");
  const index = effortIndex(segments);
  if (index === -1) return `${modelUid}-${effort}`;
  segments[index] = effort;
  return segments.join("-");
}
