// Time series for one activity, read from its original FIT file. Garmin's own series
// (`/details`) has answered 404 on the Personal API since 17 December 2026, while the
// documented file download still holds every second the watch recorded.
// Two passes keep this inside the free plan's CPU limit: the first only notes where each
// record is, the second reads the requested channels and averages them into rows.
// Location fields aren't listed below, so they are never read or returned.

import { z } from 'zod';
import { getActivityFile } from '../garmin/endpoints';
import { GarminError } from '../garmin/errors';
import { unzipFit } from '../garmin/fit';
import { round, speedToKmh, speedToPace } from '../lib/units';
import { defineTool } from './define';

type Value = number | string | null;

/** A FIT record field: value = raw / scale - offset. */
interface FitField {
  id: number;
  scale?: number;
  offset?: number;
}

interface Channel {
  /** Output column name, with its unit. */
  column: string;
  /** First field present in the record wins. */
  fields: FitField[];
  /** Added to the value when present (the fraction of a cadence). */
  plus?: FitField;
  convert: (value: number) => Value;
}

const SPEED: FitField[] = [
  { id: 73, scale: 1000 },
  { id: 6, scale: 1000 },
];
const HEART_RATE: FitField[] = [{ id: 3 }];
const DISTANCE: FitField[] = [{ id: 5, scale: 100 }];
const TIMESTAMP = 253;

const whole = (value: number) => round(value);
const same = (value: number) => round(value, 1);

const CHANNELS = {
  hr: { column: 'hr_bpm', fields: HEART_RATE, convert: same },
  pace: { column: 'pace_min_per_km', fields: SPEED, convert: speedToPace },
  speed: { column: 'speed_kmh', fields: SPEED, convert: speedToKmh },
  cadence: {
    column: 'cadence_spm',
    fields: [{ id: 4 }],
    plus: { id: 53, scale: 128 },
    convert: whole,
  },
  power: { column: 'power_w', fields: [{ id: 7 }], convert: whole },
  elevation: {
    column: 'elevation_m',
    fields: [
      { id: 78, scale: 5, offset: 500 },
      { id: 2, scale: 5, offset: 500 },
    ],
    convert: same,
  },
  ground_contact_time: { column: 'gct_ms', fields: [{ id: 41, scale: 10 }], convert: whole },
  vertical_oscillation: {
    column: 'vertical_oscillation_cm',
    fields: [{ id: 39, scale: 100 }],
    convert: same,
  },
  vertical_ratio: {
    column: 'vertical_ratio_pct',
    fields: [{ id: 83, scale: 100 }],
    convert: same,
  },
  stride_length: {
    column: 'stride_length_m',
    fields: [{ id: 85, scale: 10_000 }],
    convert: (value: number) => round(value, 2),
  },
  respiration: {
    column: 'respiration_brpm',
    fields: [{ id: 108, scale: 100 }, { id: 99 }],
    convert: same,
  },
  temperature: { column: 'temperature_c', fields: [{ id: 13 }], convert: same },
} satisfies Record<string, Channel>;

type ChannelName = keyof typeof CHANNELS;
const CHANNEL_NAMES = Object.keys(CHANNELS) as [ChannelName, ...ChannelName[]];
const DEFAULT_CHANNELS: ChannelName[] = ['hr', 'pace', 'cadence', 'power', 'elevation'];

const DEFAULT_POINTS = 100;
const MAX_POINTS = 600;

/** FIT `sport` values recorded per leg on foot: running, walking, hiking, mountaineering. */
const FOOT_SPORTS = new Set([1, 11, 16, 17]);

export const getActivityStreamsTool = defineTool({
  name: 'garmin_get_activity_streams',
  title: 'Get Garmin activity streams',
  description: [
    'Time series for one activity, from the second-by-second recording in its original',
    'file, for questions like "did my HR drift in the last 10 km?" or "where did my pace',
    'fade?". Returns `columns` and `rows`: each row is the average of the seconds since the',
    'row before it, and starts with the distance (km) and elapsed time (s) where it ends.',
    'Pauses show as jumps in time. For every single second of a part (such as one interval',
    'rep), pass from_s and to_s, with points at least the seconds between them. `halves`',
    'compares the first and second half of the chosen part: average HR, pace and',
    'decoupling_pct (how much speed per heartbeat fell; under 5 is usually called aerobic).',
    `Default channels: ${DEFAULT_CHANNELS.join(', ')}; channels the activity didn't record`,
    'are left out. Use speed instead of pace for cycling. Location is never returned.',
    'Get the activity id from garmin_search_activities. On the Cloudflare free plan a very',
    'long activity can fail with a connector error (CPU limit).',
  ].join(' '),
  inputSchema: z.object({
    activity_id: z.number().int().positive().describe('Garmin activity ID.'),
    channels: z
      .array(z.enum(CHANNEL_NAMES))
      .min(1)
      .optional()
      .describe(`Channels to include. Default: ${DEFAULT_CHANNELS.join(', ')}.`),
    points: z
      .number()
      .int()
      .min(10)
      .max(MAX_POINTS)
      .optional()
      .describe(`Most rows to return (default ${DEFAULT_POINTS}, max ${MAX_POINTS}).`),
    from_s: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe('Start of the part to return, in elapsed seconds. Default: the start.'),
    to_s: z
      .number()
      .int()
      .min(1)
      .optional()
      .describe('End of the part to return, in elapsed seconds. Default: the end.'),
  }),
  async run(input, context) {
    const zip = await getActivityFile(context.client, input.activity_id);
    let recording: Recording;
    try {
      recording = findRecords(await unzipFit(zip));
    } catch (error) {
      if (error instanceof GarminError) throw error;
      throw new GarminError(
        'invalid_response',
        `Could not read the Garmin file for activity ${input.activity_id}.`,
      );
    }
    return {
      activity_id: input.activity_id,
      ...formatStreams(recording, {
        channels: input.channels ?? DEFAULT_CHANNELS,
        points: input.points ?? DEFAULT_POINTS,
        from: input.from_s ?? 0,
        to: input.to_s ?? Number.POSITIVE_INFINITY,
      }),
    };
  },
});

/** Where a field sits in a message, and its FIT base type. */
interface Slot {
  offset: number;
  baseType: number;
}

interface Layout {
  globalNumber: number;
  size: number;
  littleEndian: boolean;
  slots: Map<number, Slot>;
}

export interface Recording {
  view: DataView;
  onFoot: boolean;
  /** One entry per record: its position in the file, its layout and its FIT timestamp (s). */
  positions: number[];
  layouts: Layout[];
  times: number[];
}

const RECORD = 20;
/** Messages that name the sport → the field that holds it: session and sport. */
const SPORT_FIELD: Record<number, number> = { 18: 5, 12: 0 };

/** Byte width of the numeric FIT base types, by the low five bits of the type. */
const BASE_TYPE_SIZE = [1, 1, 1, 2, 2, 4, 4];

/** A field's raw value, or undefined when it is absent or FIT's "invalid" marker. */
function readRaw(
  view: DataView,
  position: number,
  layout: Layout,
  id: number,
): number | undefined {
  const slot = layout.slots.get(id);
  if (!slot) return undefined;
  const at = position + slot.offset;
  let value: number;
  let invalid: number;
  switch (slot.baseType) {
    case 1:
      value = view.getInt8(at);
      invalid = 0x7f;
      break;
    case 3:
      value = view.getInt16(at, layout.littleEndian);
      invalid = 0x7fff;
      break;
    case 4:
      value = view.getUint16(at, layout.littleEndian);
      invalid = 0xffff;
      break;
    case 5:
      value = view.getInt32(at, layout.littleEndian);
      invalid = 0x7fffffff;
      break;
    case 6:
      value = view.getUint32(at, layout.littleEndian);
      invalid = 0xffffffff;
      break;
    default:
      value = view.getUint8(at);
      invalid = 0xff;
  }
  return value === invalid ? undefined : value;
}

function readLayout(view: DataView, start: number, hasDeveloperFields: boolean) {
  const littleEndian = view.getUint8(start + 1) === 0;
  const globalNumber = view.getUint16(start + 2, littleEndian);
  const fieldCount = view.getUint8(start + 4);
  const wanted = globalNumber === RECORD || globalNumber in SPORT_FIELD;
  const slots = new Map<number, Slot>();

  let offset = start + 5;
  let size = 0;
  for (let index = 0; index < fieldCount; index += 1, offset += 3) {
    const fieldSize = view.getUint8(offset + 1);
    const baseType = view.getUint8(offset + 2) & 0x1f;
    // Arrays and strings have a size other than their type's; no field read here is one.
    if (wanted && BASE_TYPE_SIZE[baseType] === fieldSize) {
      slots.set(view.getUint8(offset), { offset: size, baseType });
    }
    size += fieldSize;
  }
  if (hasDeveloperFields) {
    const developerCount = view.getUint8(offset);
    offset += 1;
    for (let index = 0; index < developerCount; index += 1, offset += 3) {
      size += view.getUint8(offset + 1);
    }
  }
  const layout: Layout = { globalNumber, size, littleEndian, slots };
  return { layout, next: offset };
}

function isFitHeader(view: DataView, start: number): boolean {
  if (start + 12 > view.byteLength) return false;
  const headerSize = view.getUint8(start);
  return (headerSize === 12 || headerSize === 14) && view.getUint32(start + 8, true) === 0x5449462e; // ".FIT"
}

/** First pass: where every record is, without reading its values. */
export function findRecords(bytes: Uint8Array): Recording {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (!isFitHeader(view, 0)) throw new Error('Not a FIT file');
  const found: Recording = { view, onFoot: false, positions: [], layouts: [], times: [] };
  let time = 0;

  let fileStart = 0;
  while (isFitHeader(view, fileStart)) {
    let offset = fileStart + view.getUint8(fileStart);
    const end = offset + view.getUint32(fileStart + 4, true);
    const layouts: (Layout | undefined)[] = [];
    while (offset < end) {
      const header = view.getUint8(offset);
      offset += 1;
      const compressed = (header & 0x80) !== 0;
      if (!compressed && (header & 0x40) !== 0) {
        const read = readLayout(view, offset, (header & 0x20) !== 0);
        layouts[header & 0x0f] = read.layout;
        offset = read.next;
        continue;
      }
      const layout = layouts[compressed ? (header >> 5) & 0x03 : header & 0x0f];
      if (!layout) throw new Error('FIT data message without a definition');
      // A compressed header carries the low five bits of the time instead of a timestamp.
      if (compressed) time += ((header & 0x1f) - (time & 0x1f)) & 0x1f;
      else if (layout.slots.size > 0) time = readRaw(view, offset, layout, TIMESTAMP) ?? time;

      if (layout.globalNumber === RECORD) {
        found.positions.push(offset);
        found.layouts.push(layout);
        found.times.push(time);
      } else {
        const sportField = SPORT_FIELD[layout.globalNumber];
        const sport =
          sportField === undefined ? undefined : readRaw(view, offset, layout, sportField);
        if (sport !== undefined && FOOT_SPORTS.has(sport)) found.onFoot = true;
      }
      offset += layout.size;
    }
    fileStart = end + 2; // the file's CRC
  }
  return found;
}

interface StreamOptions {
  channels: ChannelName[];
  points: number;
  from: number;
  to: number;
}

/** Second pass: the requested channels of the chosen part, averaged into rows. */
export function formatStreams(recording: Recording, options: StreamOptions) {
  const { view, positions, layouts, times } = recording;
  const start = times[0] ?? 0;
  const chosen: number[] = [];
  times.forEach((time, index) => {
    if (time - start >= options.from && time - start <= options.to) chosen.push(index);
  });
  if (chosen.length === 0) {
    return {
      no_data: true,
      note:
        positions.length === 0
          ? 'This activity has no second-by-second recording.'
          : 'Nothing was recorded in that part of the activity.',
    };
  }

  const readField = (index: number, field: FitField): number | undefined => {
    const layout = layouts[index];
    const position = positions[index];
    if (!layout || position === undefined) return undefined;
    const raw = readRaw(view, position, layout, field.id);
    return raw === undefined ? undefined : raw / (field.scale ?? 1) - (field.offset ?? 0);
  };
  const readFirst = (index: number, fields: FitField[]): number | undefined => {
    for (const field of fields) {
      const value = readField(index, field);
      if (value !== undefined) return value;
    }
    return undefined;
  };
  /** The average of a channel over chosen[from..to), or null if it wasn't recorded. */
  const average = (channel: Pick<Channel, 'fields' | 'plus'>, from: number, to: number) => {
    let sum = 0;
    let count = 0;
    for (let at = from; at < to; at += 1) {
      const index = chosen[at] ?? 0;
      const value = readFirst(index, channel.fields);
      if (value === undefined) continue;
      sum += value + (channel.plus ? (readField(index, channel.plus) ?? 0) : 0);
      count += 1;
    }
    return count === 0 ? null : sum / count;
  };

  const channels = options.channels.map((name): Channel => {
    const channel: Channel = CHANNELS[name];
    if (name !== 'cadence') return channel;
    return recording.onFoot
      ? { ...channel, convert: (perLeg) => whole(perLeg * 2) }
      : { ...channel, column: 'cadence_rpm' };
  });

  const rowCount = Math.min(options.points, chosen.length);
  const rows: Value[][] = [];
  for (let row = 0; row < rowCount; row += 1) {
    const from = Math.floor((row * chosen.length) / rowCount);
    const to = Math.floor(((row + 1) * chosen.length) / rowCount);
    const last = chosen[to - 1] ?? 0;
    const distance = readFirst(last, DISTANCE);
    rows.push([
      distance === undefined ? null : round(distance / 1000, 3),
      (times[last] ?? start) - start,
      ...channels.map((channel) => {
        const value = average(channel, from, to);
        return value === null ? null : channel.convert(value);
      }),
    ]);
  }
  const columns = ['distance_km', 'time_s', ...channels.map((channel) => channel.column)];
  const used = columns.map((_, at) => at).filter((at) => rows.some((row) => row[at] !== null));

  const middle = Math.floor(chosen.length / 2);
  const half = (from: number, to: number) => ({
    hr: average({ fields: HEART_RATE }, from, to),
    speed: average({ fields: SPEED }, from, to),
  });
  const first = half(0, middle);
  const second = half(middle, chosen.length);
  const hasHalves = Boolean(first.hr && first.speed && second.hr && second.speed);
  const describe = ({ hr, speed }: typeof first) => ({
    avg_hr_bpm: round(hr, 1),
    avg_pace_min_per_km: speedToPace(speed),
    avg_speed_kmh: speedToKmh(speed),
  });

  return {
    recorded_seconds: chosen.length,
    seconds_per_row: round(chosen.length / rowCount, 1),
    points: rows.length,
    halves: hasHalves
      ? {
          first: describe(first),
          second: describe(second),
          decoupling_pct: round(
            (1 - (second.speed ?? 0) / (second.hr ?? 1) / ((first.speed ?? 1) / (first.hr ?? 1))) *
              100,
            1,
          ),
        }
      : null,
    columns: used.map((at) => columns[at]),
    rows: rows.map((row) => used.map((at) => row[at] ?? null)),
  };
}
