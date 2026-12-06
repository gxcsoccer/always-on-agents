import { dayOf, timeOf } from "./work";

export { dayOf as calendarDay } from "./work";

export const dateTime = (at: number) => dayOf(at) + " " + timeOf(at);
