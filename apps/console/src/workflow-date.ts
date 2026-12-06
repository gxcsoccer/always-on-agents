import { dayOf } from "./work";

export function calendarDay(at: number) {
  const relative = dayOf(at);
  if (relative === "今天" || relative === "昨天") return relative;
  const date = new Date(at);
  const year = date.getFullYear() === new Date().getFullYear() ? "" : date.getFullYear() + " 年 ";
  return year + (date.getMonth() + 1) + " 月 " + date.getDate() + " 日";
}
