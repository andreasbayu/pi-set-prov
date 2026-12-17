import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

let writeQueue: Promise<unknown> = Promise.resolve();

export function withWriteLock<T>(operation: () => T | Promise<T>): Promise<T> {
  const next = writeQueue.then(operation, operation);
  writeQueue = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

export function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

export function stripJsonComments(input: string): string {
  let output = "";
  let inString = false;
  let escaped = false;
  for (let index = 0; index < input.length; index++) {
    const char = input[index];
    if (inString) {
      output += char;
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      output += char;
      continue;
    }
    if (char === "/" && input[index + 1] === "/") {
      while (index < input.length && input[index] !== "\n") index++;
      output += "\n";
      continue;
    }
    if (char === "/" && input[index + 1] === "*") {
      index += 2;
      while (index < input.length && !(input[index] === "*" && input[index + 1] === "/")) index++;
      index++;
      continue;
    }
    output += char;
  }
  return output;
}

export function readJsonFile<T>(path: string, fallback: T): T {
  if (!existsSync(path)) return fallback;
  const raw = readFileSync(path, "utf8");
  const parsed = JSON.parse(stripJsonComments(stripBom(raw)));
  return parsed as T;
}

export function writeJsonFile(path: string, value: unknown, options: { backup?: boolean; mode?: number } = {}): void {
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true });
  const mode = options.mode ?? 0o600;
  if (options.backup && existsSync(path)) {
    copyFileSync(path, `${path}.bak`);
    try {
      chmodSync(`${path}.bak`, mode);
    } catch {}
  }
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode });
    chmodSync(temporary, mode);
    renameSync(temporary, path);
  } catch (error) {
    try {
      rmSync(temporary, { force: true });
    } catch {}
    throw error;
  }
}

export function formatTokens(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value)) return "-";
  if (value >= 1_000_000) {
    const millions = value / 1_000_000;
    return `${Number.isInteger(millions) ? millions : millions.toFixed(1)}M`;
  }
  if (value >= 1_000) {
    const thousands = value / 1_000;
    return `${Number.isInteger(thousands) ? thousands : thousands.toFixed(1)}k`;
  }
  return String(value);
}

export function formatTimestamp(value: string | undefined): string {
  if (!value) return "never";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString();
}

export function parseTokenCount(input: string): number | undefined {
  const cleaned = input.trim().replace(/_/g, "").toLowerCase();
  const match = /^(\d+(?:\.\d+)?)([km])?$/.exec(cleaned);
  if (!match) return undefined;
  const [whole, fraction = ""] = match[1].split(".");
  const multiplier = match[2] === "k" ? 1_000n : match[2] === "m" ? 1_000_000n : 1n;
  const denominator = 10n ** BigInt(fraction.length);
  const numerator = BigInt(whole + fraction) * multiplier;
  if (numerator % denominator !== 0n) return undefined;
  const value = numerator / denominator;
  if (value <= 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) return undefined;
  return Number(value);
}
