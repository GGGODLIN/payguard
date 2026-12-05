export interface FlagSchema {
  booleanFlags: readonly string[];
  valueFlags: readonly string[];
}

export interface ParsedArgs {
  booleans: Record<string, boolean>;
  values: Record<string, string | undefined>;
}

/**
 * Strictly parses CLI flags, rejecting unknown flags, missing values, and duplicate flags
 * so typos such as `--dryrun` never silently fall through to live execution.
 */
export function parseStrictArgs(argv: string[], schema: FlagSchema): ParsedArgs {
  const boolSet = new Set(schema.booleanFlags);
  const valSet = new Set(schema.valueFlags);
  const seen = new Set<string>();
  const booleans: Record<string, boolean> = {};
  const values: Record<string, string | undefined> = {};

  for (const b of schema.booleanFlags) booleans[b] = false;

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token || token === "--") continue;

    if (!token.startsWith("--")) {
      throw new Error(`Unexpected positional argument: ${token}`);
    }
    if (seen.has(token)) {
      throw new Error(`Duplicate flag: ${token}`);
    }

    if (boolSet.has(token)) {
      seen.add(token);
      booleans[token] = true;
      continue;
    }

    if (valSet.has(token)) {
      const next = argv[i + 1];
      if (!next || next.startsWith("--")) {
        throw new Error(`Missing value for flag: ${token}`);
      }
      seen.add(token);
      values[token] = next;
      i++;
      continue;
    }

    throw new Error(`Unknown flag: ${token}`);
  }

  return { booleans, values };
}
