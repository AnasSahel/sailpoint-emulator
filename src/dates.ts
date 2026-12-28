/** The Java `SimpleDateFormat` subset and the date math that SailPoint transforms use. All in UTC. */

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** Formats with a name instead of a pattern. */
const NAMED: Record<string, string> = {
  ISO8601: "yyyy-MM-dd'T'HH:mm:ss.SSSX",
  LDAP: "yyyyMMddHHmmss.S'Z'",
  PEOPLE_SOFT: "MM/dd/yyyy",
};
const EPOCH_1601 = 11_644_473_600_000n;

type Part = { literal: string } | { token: string };

function parts(pattern: string): Part[] {
  const out: Part[] = [];
  for (const m of pattern.matchAll(/'((?:[^']|'')*)'|([A-Za-z])\2*|[^A-Za-z']+/g)) {
    if (m[1] !== undefined) out.push({ literal: m[1] === "" ? "'" : m[1].replaceAll("''", "'") });
    else if (m[2]) out.push({ token: m[0] });
    else out.push({ literal: m[0] });
  }
  return out;
}

const pad = (n: number, width: number) => String(n).padStart(width, "0");

export function formatDate(date: Date, format = "ISO8601"): string {
  if (format === "EPOCH_TIME_JAVA") return String(date.getTime());
  if (format === "EPOCH_TIME_WIN32") return String((BigInt(date.getTime()) + EPOCH_1601) * 10_000n);
  return parts(NAMED[format] ?? format)
    .map((part) => {
      if ("literal" in part) return part.literal;
      const n = part.token.length;
      switch (part.token[0]) {
        case "y":
          return n === 2 ? pad(date.getUTCFullYear() % 100, 2) : pad(date.getUTCFullYear(), n);
        case "M": {
          const name = MONTHS[date.getUTCMonth()]!;
          return n >= 4 ? name : n === 3 ? name.slice(0, 3) : pad(date.getUTCMonth() + 1, n);
        }
        case "d":
          return pad(date.getUTCDate(), n);
        case "E":
          return n >= 4 ? DAYS[date.getUTCDay()]! : DAYS[date.getUTCDay()]!.slice(0, 3);
        case "H":
          return pad(date.getUTCHours(), n);
        case "h":
          return pad(date.getUTCHours() % 12 || 12, n);
        case "m":
          return pad(date.getUTCMinutes(), n);
        case "s":
          return pad(date.getUTCSeconds(), n);
        case "S":
          return pad(date.getUTCMilliseconds(), n);
        case "a":
          return date.getUTCHours() < 12 ? "AM" : "PM";
        case "z":
          return "UTC";
        case "Z":
          return "+0000";
        case "X":
          return "Z";
        default:
          throw new Error(`Unsupported date pattern letter "${part.token[0]}"`);
      }
    })
    .join("");
}

export function parseDate(value: string, format = "ISO8601"): Date {
  const fail = () => new Error(`Unparseable date: "${value}" for format ${format}`);
  if (format === "EPOCH_TIME_JAVA" || format === "EPOCH_TIME_WIN32") {
    if (!/^-?\d+$/.test(value)) throw fail();
    return new Date(format === "EPOCH_TIME_JAVA" ? Number(value) : Number(BigInt(value) / 10_000n - EPOCH_1601));
  }
  if (format === "ISO8601") {
    const time = Date.parse(/T/.test(value) && !/(Z|[+-]\d\d:?\d\d)$/.test(value) ? `${value}Z` : value);
    if (Number.isNaN(time)) throw fail();
    return new Date(time);
  }

  const fields = { y: 1970, M: 1, d: 1, H: 0, m: 0, s: 0, S: 0, offset: 0 };
  let pm: boolean | undefined;
  let rest = value;
  const eat = (pattern: RegExp): string => {
    const m = pattern.exec(rest);
    if (!m || m.index !== 0) throw fail();
    rest = rest.slice(m[0].length);
    return m[0];
  };
  const all = parts(NAMED[format] ?? format);
  all.forEach((part, i) => {
    if ("literal" in part) {
      if (!rest.startsWith(part.literal)) throw fail();
      rest = rest.slice(part.literal.length);
      return;
    }
    const letter = part.token[0]!;
    const n = part.token.length;
    // Without a separator before the next number, take exactly as many digits as the pattern shows.
    const next = all[i + 1];
    const digits = () => Number(eat(next && "token" in next ? new RegExp(`\\d{${n}}`) : /\d+/));
    if (letter === "y") {
      fields.y = digits();
      if (n === 2) fields.y += fields.y < 70 ? 2000 : 1900;
    } else if (letter === "M" && n >= 3) {
      const word = eat(/[A-Za-z]+/).slice(0, 3).toLowerCase();
      fields.M = MONTHS.findIndex((m) => m.toLowerCase().startsWith(word)) + 1;
    } else if (letter === "h") fields.H = digits() % 12;
    else if (letter === "a") pm = eat(/[AaPp][Mm]/).toLowerCase() === "pm";
    else if (letter === "E") eat(/[A-Za-z]+/);
    else if ("zZX".includes(letter)) {
      const zone = eat(/Z|UTC|GMT|[+-]\d\d:?\d\d/);
      const m = /([+-])(\d\d):?(\d\d)/.exec(zone);
      if (m) fields.offset = (Number(m[2]) * 60 + Number(m[3])) * (m[1] === "-" ? -1 : 1);
    } else if (letter in fields) fields[letter as "d"] = digits();
    else throw new Error(`Unsupported date pattern letter "${letter}"`);
  });
  if (rest || fields.M < 1 || fields.M > 12) throw fail();
  if (pm) fields.H += 12;
  return new Date(Date.UTC(fields.y, fields.M - 1, fields.d, fields.H, fields.m - fields.offset, fields.s, fields.S));
}

/** Evaluates `now+1M-2d/d` style expressions. `w` moves whole weeks and `/x` rounds to that unit. */
export function dateMath(start: Date, expression: string, roundUp = false): Date {
  const date = new Date(start);
  let rest = expression.replace(/\s/g, "").replace(/^now/, "");
  while (rest) {
    const m = /^(?:([+-])(\d+)|(\/))([yMwdhHms])/.exec(rest);
    if (!m) throw new Error(`Invalid date math expression "${expression}"`);
    rest = rest.slice(m[0].length);
    const unit = m[4] === "H" ? "h" : m[4]!;
    if (m[3]) {
      floor(date, unit);
      if (roundUp) shift(date, unit, 1);
    } else shift(date, unit, Number(m[2]) * (m[1] === "-" ? -1 : 1));
  }
  return date;
}

function shift(date: Date, unit: string, by: number): void {
  if (unit === "y" || unit === "M") {
    const day = date.getUTCDate();
    date.setUTCDate(1);
    date.setUTCMonth(date.getUTCMonth() + by * (unit === "y" ? 12 : 1));
    const last = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
    date.setUTCDate(Math.min(day, last));
    return;
  }
  const ms = { w: 604_800_000, d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000 }[unit]!;
  date.setTime(date.getTime() + by * ms);
}

function floor(date: Date, unit: string): void {
  if (unit === "w") date.setUTCDate(date.getUTCDate() - date.getUTCDay());
  const level = ["s", "m", "h", "d", "M", "y"].indexOf(unit === "w" ? "d" : unit);
  date.setUTCMilliseconds(0);
  if (level >= 1) date.setUTCSeconds(0);
  if (level >= 2) date.setUTCMinutes(0);
  if (level >= 3) date.setUTCHours(0);
  if (level >= 4) date.setUTCDate(1);
  if (level >= 5) date.setUTCMonth(0);
}
