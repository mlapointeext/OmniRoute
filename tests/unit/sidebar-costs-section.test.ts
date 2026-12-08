import test from "node:test";
import assert from "node:assert/strict";

const sidebarVisibility = await import("../../src/shared/constants/sidebarVisibility.ts");

function findSection(id: string) {
  return sidebarVisibility.SIDEBAR_SECTIONS.find((s) => s.id === id);
}

test("costs section exists in SIDEBAR_SECTIONS", () => {
  const section = findSection("costs");
  assert.ok(section, "costs section must exist");
});

test("costs section keeps the non-Radar items in order", () => {
  const section = findSection("costs");
  assert.ok(section, "costs section must exist");

  const items = sidebarVisibility.getSectionItems(section);

  const itemIds = items.map((i) => i.id);
  assert.deepEqual(itemIds, [
    "costs",
    "costs-pricing",
    "costs-teams",
    "costs-budget",
    "costs-free-tiers",
    "free-provider-rankings",
  ]);
});

test("costs section items have correct hrefs", () => {
  const section = findSection("costs");
  assert.ok(section, "costs section must exist");

  const items = sidebarVisibility.getSectionItems(section);
  const hrefs = items.map((i) => ({ id: i.id, href: i.href }));

  assert.deepEqual(hrefs, [
    { id: "costs", href: "/dashboard/costs" },
    { id: "costs-pricing", href: "/dashboard/costs/pricing" },
    { id: "costs-teams", href: "/dashboard/costs/teams" },
    { id: "costs-budget", href: "/dashboard/costs/budget" },
    { id: "costs-free-tiers", href: "/dashboard/free-tiers" },
    { id: "free-provider-rankings", href: "/dashboard/free-provider-rankings" },
  ]);
});

test("costs item uses costsOverview i18nKey (not costs)", () => {
  const section = findSection("costs");
  assert.ok(section, "costs section must exist");

  const costsItem = sidebarVisibility.getSectionItems(section).find((i) => i.id === "costs");
  assert.ok(costsItem, "costs item must exist in costs section");
  assert.equal(costsItem.i18nKey, "costsOverview");
  assert.equal(costsItem.subtitleKey, "costsOverviewSubtitle");
});

test("costs item was removed from analytics section", () => {
  const analyticsSection = findSection("analytics");
  assert.ok(analyticsSection, "analytics section must exist");

  const analyticsItems = sidebarVisibility.getSectionItems(analyticsSection);
  const analyticsItemIds = analyticsItems.map((i) => i.id);

  assert.equal(
    analyticsItemIds.includes("costs" as sidebarVisibility.HideableSidebarItemId),
    false,
    "costs item must not be in analytics section"
  );
});

test("costs section is positioned between analytics and monitoring", () => {
  const sectionIds = sidebarVisibility.SIDEBAR_SECTIONS.map((s) => s.id);
  const analyticsIdx = sectionIds.indexOf("analytics");
  const costsIdx = sectionIds.indexOf("costs");
  const monitoringIdx = sectionIds.indexOf("monitoring");

  assert.ok(analyticsIdx !== -1, "analytics section must exist");
  assert.ok(costsIdx !== -1, "costs section must exist");
  assert.ok(monitoringIdx !== -1, "monitoring section must exist");

  assert.ok(
    analyticsIdx < costsIdx,
    `analytics (${analyticsIdx}) must come before costs (${costsIdx})`
  );
  assert.ok(
    costsIdx < monitoringIdx,
    `costs (${costsIdx}) must come before monitoring (${monitoringIdx})`
  );
});

test("costs section titleKey is costsSection", () => {
  const section = findSection("costs");
  assert.ok(section, "costs section must exist");
  assert.equal(section.titleKey, "costsSection");
  assert.equal(section.titleFallback, "Costs");
});

test("Costs shows bundled free tiers and no hosted Radar navigation", () => {
  const section = findSection("costs");
  assert.ok(section, "costs section must exist");
  const items = sidebarVisibility.getSectionItems(section);
  assert.ok(items.some((item) => item.href === "/dashboard/free-tiers"));
  assert.ok(items.every((item) => !item.href?.startsWith("/dashboard/radar")));
  for (const item of items) {
    assert.equal(item.featureFlagKey, undefined, `${item.id} must not be flag-gated`);
    assert.equal(
      sidebarVisibility.isSidebarItemVisibleForFlags(item, { RADAR_ENABLED: false }),
      true
    );
  }
});

test("generic sidebar visibility still honors a flag when a caller supplies one", () => {
  const section = findSection("costs");
  assert.ok(section, "costs section must exist");
  const costs = sidebarVisibility.getSectionItems(section).find((item) => item.id === "costs");
  assert.ok(costs);
  const fixture = { ...costs, featureFlagKey: "RADAR_ENABLED" as const };

  assert.equal(sidebarVisibility.isSidebarItemVisibleForFlags(fixture, {}), true);
  assert.equal(sidebarVisibility.isSidebarItemVisibleForFlags(fixture, { RADAR_ENABLED: false }), false);
  assert.equal(sidebarVisibility.isSidebarItemVisibleForFlags(fixture, { RADAR_ENABLED: true }), true);
});
