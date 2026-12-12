import { readFileSync, writeFileSync } from 'node:fs';

const [input, output] = process.argv.slice(2);
const pages = JSON.parse(readFileSync(input, 'utf8'));

function parseTimestamp(value) {
  if (typeof value !== 'string') return null;
  const match = /^(\d{4}-\d{2}-\d{2})T((?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)(?:\.(\d+))?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/i.exec(value);
  if (!match || match[0] !== value) return null;
  const [, date, time, fraction = '', zone] = match;
  const calendarDate = new Date(`${date}T00:00:00Z`);
  if (!Number.isFinite(calendarDate.getTime()) || calendarDate.toISOString().slice(0, 10) !== date) return null;
  return { seconds: Date.parse(`${date}T${time}${zone}`) / 1000, fraction: fraction.replace(/0+$/, '') };
}

function compareTimestamps(first, second) {
  // The same whole second can have distinct fractions even when Date.parse rounds both down to the same millisecond.
  if (first.seconds !== second.seconds) return first.seconds - second.seconds;
  if (first.fraction === second.fraction) return 0;
  return first.fraction < second.fraction ? -1 : 1;
}

function duration(start, end) {
  if (!start || !end || compareTimestamps(start, end) > 0) return null;
  const precision = Math.max(start.fraction.length, end.fraction.length);
  const wholeSeconds = BigInt(end.seconds - start.seconds) * 10n ** BigInt(precision);
  const fraction = BigInt(end.fraction.padEnd(precision, '0')) - BigInt(start.fraction.padEnd(precision, '0'));
  return { units: wholeSeconds + fraction, precision };
}

function compareDurations(first, second) {
  const precision = Math.max(first.precision, second.precision);
  const firstUnits = first.units * 10n ** BigInt(precision - first.precision);
  const secondUnits = second.units * 10n ** BigInt(precision - second.precision);
  return firstUnits - secondUnits;
}

function secondsForReport(measurement) {
  return measurement === null ? null : Number(`${measurement.units}e-${measurement.precision}`);
}

const timings = pages.flatMap(page => page.jobs)
  .filter(job => job.name !== 'Aerynth required checks')
  .map(job => {
    const start = parseTimestamp(job.started_at);
    const finish = parseTimestamp(job.completed_at);
    return {
      status: job.status, start, finish,
      queue: duration(parseTimestamp(job.created_at), start),
      execution: duration(start, finish),
      report: {
        name: job.name, conclusion: job.conclusion, attempt: job.run_attempt,
        queuedAt: job.created_at, startedAt: job.started_at, completedAt: job.completed_at,
        steps: job.steps.map(step => ({
          name: step.name, conclusion: step.conclusion,
          runSeconds: secondsForReport(duration(parseTimestamp(step.started_at), parseTimestamp(step.completed_at))),
        })),
      },
    };
  });
const completed = timings.filter(job => job.status === 'completed');
if (!completed.length) throw new Error('No completed verification jobs in workflow timing response');

function longestTiming(field) {
  let longest = null;
  for (const job of completed) {
    const measurement = job[field];
    if (measurement === null) continue;
    const order = longest ? compareDurations(measurement, longest.measurement) : 1n;
    if (order > 0n || (order === 0n && job.report.name < longest.job)) {
      longest = { job: job.report.name, measurement };
    }
  }
  return longest && { job: longest.job, seconds: secondsForReport(longest.measurement) };
}

let firstStart = null;
let lastFinish = null;
for (const job of completed) {
  if (job.execution === null) continue;
  if (!firstStart || compareTimestamps(job.start, firstStart) < 0) firstStart = job.start;
  const finishOrder = lastFinish ? compareTimestamps(job.finish, lastFinish.finish) : 1;
  if (finishOrder > 0 || (finishOrder === 0 && job.report.name < lastFinish.report.name)) lastFinish = job;
}

const parallelWallSeconds = secondsForReport(duration(firstStart, lastFinish?.finish));
const lastFinishingJob = lastFinish?.report.name ?? null;
const longestQueueWait = longestTiming('queue');
const longestExecution = longestTiming('execution');
const jobs = timings.map(({ report: { steps, ...job }, queue, execution }) => ({
  ...job, queueSeconds: secondsForReport(queue), runSeconds: secondsForReport(execution), steps,
}));
const report = { schema: 'aerynth.ci-timings@1', revision: process.env.GITHUB_SHA,
  runAttempt: Number(process.env.GITHUB_RUN_ATTEMPT), parallelWallSeconds, lastFinishingJob,
  jobs, longestQueueWait, longestExecution };
writeFileSync(output, JSON.stringify(report, null, 2) + '\n');
console.log(parallelWallSeconds === null
  ? 'Verification job span and last finishing job: unknown.'
  : `Verification jobs spanned ${parallelWallSeconds}s from first start to final completion. Last to finish was ${lastFinishingJob}.`);
console.log();
const describe = timing => timing ? `${timing.job} (${timing.seconds}s)` : 'unknown';
console.log(`- Longest runner queue wait: ${describe(longestQueueWait)}`);
console.log(`- Longest execution time: ${describe(longestExecution)}`);
