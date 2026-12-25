export type OverviewDetailTab = "processes" | "disks" | "containers";

export function resolveAvailableOverviewTabs(containerCount: number): OverviewDetailTab[] {
  return containerCount > 0 ? ["processes", "containers", "disks"] : ["processes", "disks"];
}

export function sanitizeOverviewDetailTab(
  active: OverviewDetailTab,
  containerCount: number
): OverviewDetailTab {
  if (active === "containers" && containerCount <= 0) {
    return "processes";
  }
  return active;
}
