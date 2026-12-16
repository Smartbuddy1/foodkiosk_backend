export const dayMs = 86400000;
export function indiaTime(date: Date) {
  return new Date(date.getTime() + 330 * 60000).toISOString();
}
export function indiaDay(date: Date) {
  return indiaTime(date).slice(0, 10);
}
export function startOfIndiaDay(day: string) {
  return new Date(day + "T00:00:00+05:30");
}
