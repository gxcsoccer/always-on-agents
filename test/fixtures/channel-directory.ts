import {
  largeGroupNotice,
  type BindingSummary,
  type Page,
  type Place,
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
const page = <T>(items: T[]): Page<T> => ({ items, nextCursor: null });
type Fixture = {
  places: Page<Place>;
  bindings: Page<BindingSummary>;
  notice: string;
};

/** Console examples contain only what a viewer receives from these two read surfaces. */
export const directoryFixtures = {
  noGroup: {
    places: page([web]),
    bindings: page([]),
    notice: largeGroupNotice,
  },
  severalGroups: {
    places: page([web, product, support]),
    bindings: page([
      {
        id: "workflow-one",
        kind: "workflow",
        place: product,
        name: "每周汇总",
        setter: null,
        standing: "active",
        lastRun: null,
      },
    ]),
    notice: largeGroupNotice,
  },
  unknownEligibility: {
    places: { ...page([web]), incomplete: true },
    bindings: { ...page([]), incomplete: true },
    notice: largeGroupNotice,
  },
  largeGroup: {
    places: page([web]),
    bindings: page([]),
    notice: largeGroupNotice,
  },
  placeWithoutBinding: {
    places: page([support]),
    bindings: page([]),
    notice: largeGroupNotice,
  },
} satisfies Record<string, Fixture>;
