/**
 * Compiles regex strings authored for Python `re` (such as `pii_rules.yaml` or
 * ported Hindsight patterns) into safe JavaScript `RegExp` instances.
 *
 * Handles Python leading inline flags like `(?i)`, `(?m)`, `(?s)`, `(?im)` which
 * Node.js `new RegExp()` rejects unless hoisted to the RegExp flags argument.
 */
const LEADING_INLINE_FLAGS_RE = /^\(\?([ims]+)\)/;

export function compilePortableRegex(rawPattern: string, extraFlags = "g"): RegExp {
  let body = rawPattern;
  const flagSet = new Set(extraFlags.split("").filter(Boolean));

  const leading = LEADING_INLINE_FLAGS_RE.exec(body);
  if (leading && leading[1]) {
    for (const ch of leading[1]) {
      flagSet.add(ch);
    }
    body = body.slice(leading[0].length);
  }

  return new RegExp(body, [...flagSet].join(""));
}
