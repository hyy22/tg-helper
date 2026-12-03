import type { TaskConfig } from './types';
export function nextRun(c: TaskConfig, now = Date.now()): number {
  if (c.schedule === 'immediate') return now;
  if (c.schedule === 'interval') return now + c.intervalMinutes * 60000;
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: c.timezone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  // Walking real instants handles DST folds and gaps without ambiguous local date arithmetic.
  let t = Math.floor(now / 60000) * 60000 + 60000;
  for (let i = 0; i < 60 * 49; i++, t += 60000) if (c.times.includes(formatter.format(t))) return t;
  throw new Error('APP:未来 49 小时内没有有效定时时间');
}
