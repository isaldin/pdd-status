/** Интервал до следующей проверки: intervalMin ± 20 % (принцип «низкая частота со случайным сдвигом»). */
export function nextDelayMs(intervalMin: number, random: () => number = Math.random): number {
  return Math.round(intervalMin * (0.8 + 0.4 * random()) * 60_000);
}
