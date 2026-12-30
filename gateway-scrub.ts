import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";

// Used by cli.ts and gate-probe.ts before they print: replaces the exact gateway URL, as typed and as new URL() writes
// it (href), with [gateway] and the exact token with [token]. When fetch refuses a redirect, its message holds the URL
// as href writes it (Bun 1.3.5), not as typed. Matches are looked for in the text as it came, never in a placeholder,
// and matches that overlap are replaced as one. Both callers stop before this on an empty URL or an empty token.
export function gatewayScrub(href: string, typed: string, token: string): (text: string) => string {
  const hidden = [[href, "[gateway]"], [typed, "[gateway]"], [token, "[token]"]] as const;
  return (text) => {
    let out = "";
    for (let at = 0, end = 0; at < text.length; at = end) {
      let label = "";
      end = at + 1;
      // Each match moves the end, so one that starts before it joins the same stretch.
      for (let i = at; i < end; i++) for (const [value, name] of hidden) {
        if (!text.startsWith(value, i)) continue;
        end = Math.max(end, i + value.length);
        if (label !== "[gateway]") label = name;
      }
      out += label || text[at];
    }
    return out;
  };
}

// The SDK's own validator, so tool schemas are checked as before; only where its schema library (ajv) logs changes: to
// stderr through scrub, not to the console as it is. The SDK keeps the ajv instance in a private field (1.30.0).
export function scrubbedValidator(scrub: (text: string) => string): AjvJsonSchemaValidator {
  const validator = new AjvJsonSchemaValidator();
  const say = (...parts: unknown[]) => console.error(scrub(parts.map(String).join(" ")));
  validator["_ajv"].logger = { log: say, warn: say, error: say };
  return validator;
}
