// Build-time only. Astro supplies raw files and the site tests use the same loader.
import { z } from 'astro/zod';

const text = z.string().trim().min(1);
const entry = z.strictObject({
  id: z
    .string()
    .regex(/^[a-z][\da-z]*(?:-[\da-z]+)*$/)
    .refine(
      id => !['map', 'map-preview', 'theme', 'last'].includes(id),
      'Reserved navigation or storage key',
    ),
  number: z.int().positive(),
  scene: z.literal('lighthouse'),
  control: z.enum(['colours', 'pair', 'boat', 'beacon']).optional(),
  preview: z.boolean().optional(),
  challenge: z.boolean().optional(),
});
const beamCheck = z.strictObject({
  label: text,
  success: text,
  followDeadlines: z.boolean().optional(),
  intervals: z
    .array(
      z.strictObject({
        visible: z.boolean(),
        boatLabel: text.optional(),
        messages: z
          .array(
            z.strictObject({
              from: z.enum(['You', 'boat', 'lighthouse']),
              to: z.enum(['boat', 'lighthouse']),
              handler: text,
            }),
          )
          .optional(),
        durationMs: z.int().positive(),
        feedback: text,
      }),
    )
    .min(1),
});
const counterCheck = z.strictObject({
  label: text,
  success: text,
  counter: text.regex(/^[A-Z_a-z]\w*$/),
  counts: z.array(z.int()).min(2),
});
const check = z.union([beamCheck, counterCheck]);
export type LessonCheck = z.infer<typeof check>;
export type BeamCheck = z.infer<typeof beamCheck>;
export type CounterCheck = z.infer<typeof counterCheck>;

type Read = (path: string) => string | undefined;

const required = (read: Read, path: string) => {
  const content = read(path)?.replaceAll('\r\n', '\n').trimEnd();
  if (!content) {
    throw new Error(`Missing or empty Workshop file: lessons/${path}`);
  }
  return content;
};

const json = <T>(read: Read, path: string, schema: z.ZodType<T>) => {
  const content = required(read, path);
  try {
    return schema.parse(JSON.parse(content));
  } catch (error) {
    throw new Error(`Invalid lessons/${path}: ${String(error)}`);
  }
};

// Only the headings below and inline code spans are part of the lesson format.
// Keep authored prose as plain text all the way to the browser.
const content = (read: Read, id: string, hasChallenge: boolean) => {
  const path = `${id}/lesson.md`;
  const [head, ...sections] = required(read, path).split(/^## /m);
  const [title, ...intro] = head!.split('\n');
  if (
    !title?.startsWith('# ') ||
    !title.slice(2).trim() ||
    !intro.join('').trim()
  ) {
    throw new Error(`lessons/${path}: expected # Title and an introduction`);
  }
  const take = (...names: string[]) => {
    const [name, ...lines] = (sections.shift() ?? '').split('\n');
    const body = lines.join('\n').trim();
    if (!names.includes(name!.trim()) || !body) {
      throw new Error(
        `lessons/${path}: expected ## ${names.join(' or ## ')} with text`,
      );
    }
    return { heading: name!.trim(), body };
  };
  const action = take('Action').body;
  const explanation = take('Explanation').body;
  const exercise = hasChallenge
    ? take('Challenge')
    : take('Try it yourself', 'What happened?');
  const challenge = hasChallenge
    ? {
        hint: take('Hint').body,
        solutionNote: take('Solution').body,
        check: json(read, `${id}/check.json`, check),
        solution: required(read, `${id}/solution.talk`),
      }
    : undefined;
  // Optional, and the only section that may hold several paragraphs.
  const transfer = sections[0]?.startsWith('Take it to Folio\n')
    ? take('Take it to Folio').body.split(/\n{2,}/)
    : undefined;
  const note = take('For programmers').body;
  if (sections.length) {
    throw new Error(
      `lessons/${path}: unexpected heading after For programmers`,
    );
  }
  return {
    title: title.slice(2).trim(),
    intro: intro.join('\n').trim(),
    action,
    explanation,
    exercise: exercise.heading,
    tryIt: exercise.body,
    challenge,
    transfer,
    note,
  };
};

export const loadLessons = (read: Read) => {
  const manifest = json(read, 'manifest.json', z.array(entry).min(1));
  const ids = new Set<string>();
  const numbers = new Set<number>();
  for (const { id, number } of manifest) {
    if (ids.has(id)) {
      throw new Error(`lessons/manifest.json: duplicate lesson ID "${id}"`);
    }
    if (numbers.has(number)) {
      throw new Error(
        `lessons/manifest.json: duplicate lesson number ${number} at "${id}"`,
      );
    }
    ids.add(id);
    numbers.add(number);
  }
  return manifest.map(({ id, challenge, ...meta }) => {
    const lesson = content(read, id, !!challenge);
    const check = lesson.challenge?.check;
    if (
      check &&
      'intervals' in check &&
      meta.control !== 'boat' &&
      check.intervals.some(interval => interval.messages || interval.boatLabel)
    ) {
      throw new Error(
        `lessons/${id}/check.json: messages and boatLabel require the boat control`,
      );
    }
    return {
      ...meta,
      id,
      ...lesson,
      boat:
        meta.control === 'boat' ? required(read, `${id}/boat.talk`) : undefined,
      source: required(read, `${id}/starter.talk`),
    };
  });
};

export type Lesson = ReturnType<typeof loadLessons>[number];
