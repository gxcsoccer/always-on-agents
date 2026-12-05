import type {
  BindingSummary,
  Page,
  Place,
  PlacesPage,
} from "../../src/channel-directory-types";

const web: Place = { id: "p-self", channel: "web", name: "我的网页会话" };
const product: Place = {
  id: "p-product",
  channel: "feishu_group",
  name: "产品讨论",
};
const support: Place = {
  id: "p-support",
  channel: "feishu_group",
  name: "客户支持",
};
const places = (items: Place[], incomplete = false): PlacesPage => ({
  items,
  notices: ["large_groups_omitted"],
  ...(incomplete && { incomplete: true }),
});
const workflow: BindingSummary = {
  kind: "workflow",
  id: "workflow-one",
  place: product,
  name: "每周汇总",
  setter: null,
  standing: "active",
  lastRun: null,
};
type Fixture = { places: PlacesPage; bindings: Page<BindingSummary> };

/** Each fixture is a pair of HTTP bodies suitable for a console smoke test. */
export const directoryFixtures = {
  noGroup: { places: places([web]), bindings: { items: [] } },
  severalGroups: {
    places: places([web, product, support]),
    bindings: { items: [workflow] },
  },
  unknownEligibility: {
    places: places([web], true),
    bindings: { items: [], incomplete: true },
  },
  // One small confirmed group remains visible alongside an excluded oversized group.
  largeGroup: { places: places([web, product]), bindings: { items: [] } },
  timerWithSetter: {
    places: places([web]),
    bindings: {
      items: [
        {
          id: "timer-one",
          kind: "timer",
          name: "提醒",
          place: web,
          setter: { name: "我", ref: "person-self" },
          standing: "active",
          lastRun: null,
        },
      ],
    },
  },
  placeWithoutBinding: { places: places([support]), bindings: { items: [] } },
  paused: {
    places: places([product]),
    bindings: {
      items: [
        { ...workflow, standing: "paused", pauseReason: { code: "budget" } },
      ],
    },
  },
  lastRunLinked: {
    places: places([product]),
    bindings: {
      items: [
        {
          ...workflow,
          lastRun: {
            at: 1700000000000,
            outcome: "delivered",
            run: { turn_id: "fixture-turn", scope: "fixture:chat:group" },
          },
        },
      ],
    },
  },
  lastRunWithoutLink: {
    places: places([product]),
    bindings: {
      items: [
        {
          ...workflow,
          lastRun: { at: 1700000000000, outcome: "answered", run: null },
        },
      ],
    },
  },
} satisfies Record<string, Fixture>;
