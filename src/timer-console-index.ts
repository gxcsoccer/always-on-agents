import { digest } from "./connectors/declarations/content";

export const timerDetailRef = (scope: string, id: string) => digest(["console-timer", scope, id]);
