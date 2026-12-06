import { digest } from "./connectors/declarations/content";

export const timerWindowSize = 64;

export const timerDetailRef = (scope: string, id: string) => digest(["console-timer", scope, id]);
