// ONVIF PTZ preset recall: request bodies and reply readers.
// The readers are a form match, not an XML parser (the runtime has none). A
// reply is used only when all of it is the form an AXIS camera sends (read
// from an AXIS Q6325-LE, AXIS OS 12.11.147):
// - only characters XML 1.0 allows, less CR and U+FFFD, and no "]]>";
// - an opening that is, character for character, the one that camera sends
//   (OPENING: the XML declaration, a line feed, the SOAP-ENV:Envelope start tag
//   with its twelve namespace declarations, the SOAP-ENV:Body start tag);
// - then exactly the expected response, element by element, with no
//   whitespace, comment or other markup between elements, and the two end tags;
// - name text with only the character references XML allows;
// - positions in the generic spaces with numbers in range, and a real UTC time
//   with at most three digits of fraction.
// Anything else is unreadable. A reply that passes is trusted, as on VAPIX.
// Firmware or another model that opens its replies differently is unreadable
// until OPENING is replaced from a fresh capture.
// The GotoPreset reply form is from the ONVIF PTZ WSDL. One live recall on the
// Q6325-LE (AXIS OS 12.11.147, 2026-12-07) was acknowledged in that form; the
// reply text was not captured.

// ok: a reply arrived without an HTTP error status. The readers decide the rest.
type Reply = { ok: boolean; body: string };

const PTZ_NAMESPACE = "http://www.onvif.org/ver20/ptz/wsdl";
const PAN_TILT_SPACE = "http://www.onvif.org/ver10/tptz/PanTiltSpaces/PositionGenericSpace";
const ZOOM_SPACE = "http://www.onvif.org/ver10/tptz/ZoomSpaces/PositionGenericSpace";

const escapeXml = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const request = (operation: string, profile: string, rest = "") =>
  `<tptz:${operation} xmlns:tptz="${PTZ_NAMESPACE}"><tptz:ProfileToken>${escapeXml(profile)}</tptz:ProfileToken>${rest}</tptz:${operation}>`;

export const getPresetsBody = (profile: string) => request("GetPresets", profile);
export const gotoPresetBody = (profile: string, token: string) => request("GotoPreset", profile, `<tptz:PresetToken>${escapeXml(token)}</tptz:PresetToken>`);
export const getStatusBody = (profile: string) => request("GetStatus", profile);

// Every character XML 1.0 allows except CR and U+FFFD. An XML reader turns CR and CRLF into LF, so
// two replies written differently could be one text; bytes that are not UTF-8 decode to U+FFFD.
const LEGAL = /^[\t\n\x20-\ud7ff\ue000-\ufffc\u{10000}-\u{10ffff}]*$/u;
// How every reply read from the camera begins. Pinned whole, so nothing in the envelope is left to validate.
const OPENING = '<?xml version="1.0" encoding="UTF-8"?>\n<SOAP-ENV:Envelope'
  + ' xmlns:SOAP-ENV="http://www.w3.org/2003/05/soap-envelope" xmlns:SOAP-ENC="http://www.w3.org/2003/05/soap-encoding"'
  + ' xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema"'
  + ' xmlns:c14n="http://www.w3.org/2001/10/xml-exc-c14n#"'
  + ' xmlns:wsu="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-utility-1.0.xsd"'
  + ' xmlns:ds="http://www.w3.org/2000/09/xmldsig#"'
  + ' xmlns:wsse="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd"'
  + ' xmlns:wsa5="http://www.w3.org/2005/08/addressing" xmlns:tt="http://www.onvif.org/ver10/schema"'
  + ` xmlns:tptz="${PTZ_NAMESPACE}" xmlns:ter="http://www.onvif.org/ver10/error"><SOAP-ENV:Body>`;
const CLOSING = "</SOAP-ENV:Body></SOAP-ENV:Envelope>";

// Content of the reply's SOAP Body, or null when the reply is not that opening, a body and that closing.
function soapBody(r: Reply): string | null {
  if (!r.ok || !LEGAL.test(r.body) || r.body.includes("]]>")) return null;
  if (!r.body.startsWith(OPENING) || !r.body.endsWith(CLOSING)) return null;
  return r.body.slice(OPENING.length, r.body.length - CLOSING.length);
}

const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };
const REFERENCE = /&(?:(amp|lt|gt|quot|apos)|#(\d{1,7})|#x([0-9A-Fa-f]{1,6}));/g;

// Element text with each character reference decoded once; null when a reference is not one XML 1.0 allows, or is U+FFFD.
function decodeXml(text: string): string | null {
  if (text.replace(REFERENCE, "").includes("&")) return null;
  let valid = true;
  const decoded = text.replace(REFERENCE, (_, named?: string, decimal?: string, hex?: string) => {
    if (named !== undefined) return NAMED[named]!;
    const code = decimal !== undefined ? Number(decimal) : parseInt(hex!, 16);
    if (!(code === 0x9 || code === 0xa || code === 0xd || (code >= 0x20 && code <= 0xd7ff)
      || (code >= 0xe000 && code <= 0xfffc) || (code >= 0x10000 && code <= 0x10ffff))) {
      valid = false;
      return "";
    }
    return String.fromCodePoint(code);
  });
  return valid ? decoded : null;
}

// The named attributes and nothing else, each once, or null.
function attributes(text: string, names: string[]): Record<string, string> | null {
  const found: Record<string, string> = {};
  for (const [, name, value] of text.matchAll(/ ([a-z]+)="([^"<>&]*)"/g)) {
    if (!names.includes(name!) || name! in found) return null;
    found[name!] = value!;
  }
  return Object.keys(found).length === names.length ? found : null;
}

// A decimal in [min, 1]. At most 15 significant digits and a two-digit exponent, so the
// number compared is the number written: nothing rounds onto a bound or down to zero.
const inRange = (text: string | undefined, min: number) =>
  text !== undefined && /^-?\d(?:\.\d{1,14})?(?:[eE][-+]?\d{1,2})?$/.test(text) && Number(text) >= min && Number(text) <= 1;

// A position's pan-tilt or zoom attributes: the generic space, pan and tilt in [-1, 1], zoom in [0, 1]. Null otherwise.
function panTiltOf(text: string): Record<string, string> | null {
  const found = attributes(text, ["space", "x", "y"]);
  return found?.space === PAN_TILT_SPACE && inRange(found.x, -1) && inRange(found.y, -1) ? found : null;
}
function zoomOf(text: string): Record<string, string> | null {
  const found = attributes(text, ["space", "x"]);
  return found?.space === ZOOM_SPACE && inRange(found.x, 0) ? found : null;
}

const ATTRIBUTES = '((?: [a-z]+="[^"<>&]*")*)';
const PRESET = new RegExp('<tptz:Preset token="([A-Za-z0-9_.-]{1,64})">(?:<tt:Name>([^<]*)</tt:Name>)?'
  + `(?:<tt:PTZPosition>(?:<tt:PanTilt${ATTRIBUTES}></tt:PanTilt>)?(?:<tt:Zoom${ATTRIBUTES}></tt:Zoom>)?</tt:PTZPosition>)?</tptz:Preset>`, "y");

// The token of the one preset whose name is exactly `name`, read from a GetPresets reply.
export function presetToken(r: Reply, name: string): { token: string } | { error: string } {
  const unreadable = { error: "preset list unreadable" };
  const body = soapBody(r);
  const open = "<tptz:GetPresetsResponse>", close = "</tptz:GetPresetsResponse>";
  if (body === null || !body.startsWith(open) || !body.endsWith(close)) return unreadable;
  const end = body.length - close.length;
  const seen = new Set<string>();
  const named: string[] = [];
  const entry = new RegExp(PRESET);
  entry.lastIndex = open.length;
  while (entry.lastIndex < end) {
    const match = entry.exec(body);
    // Two presets sharing a token: the name would not say which position the token recalls.
    if (!match || seen.has(match[1]!)) return unreadable;
    seen.add(match[1]!);
    // Every stored position is checked, the named preset's or not: one that is not in the generic space is not this form.
    if ((match[3] !== undefined && !panTiltOf(match[3])) || (match[4] !== undefined && !zoomOf(match[4]))) return unreadable;
    if (match[2] === undefined) continue;
    const presetName = decodeXml(match[2]);
    if (presetName === null) return unreadable;
    if (presetName === name) named.push(match[1]!);
  }
  if (named.length === 0) return { error: "no preset with that name" };
  if (named.length > 1) return { error: "more than one preset with that name" };
  return { token: named[0]! };
}

// A GotoPreset reply, ok only for the empty GotoPresetResponse. The body is kept for the record.
export function gotoPresetReply(r: Reply): Reply {
  const body = soapBody(r);
  return { ok: body === "<tptz:GotoPresetResponse></tptz:GotoPresetResponse>" || body === "<tptz:GotoPresetResponse/>", body: r.body };
}

const STATUS = new RegExp(`^<tptz:GetStatusResponse><tptz:PTZStatus><tt:Position><tt:PanTilt${ATTRIBUTES}></tt:PanTilt><tt:Zoom${ATTRIBUTES}></tt:Zoom></tt:Position>`
  + "<tt:MoveStatus><tt:PanTilt>(IDLE|MOVING|UNKNOWN)</tt:PanTilt><tt:Zoom>(IDLE|MOVING|UNKNOWN)</tt:Zoom></tt:MoveStatus>"
  + "<tt:UtcTime>(\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2})(?:\\.\\d{1,3})?Z</tt:UtcTime></tptz:PTZStatus></tptz:GetStatusResponse>$");

// A date and time that exist: what Date reads back is what was written.
function isUtc(text: string): boolean {
  const time = new Date(`${text}Z`);
  return !Number.isNaN(time.getTime()) && time.toISOString().startsWith(text);
}

// A GetStatus reply as one comparable line (the reply's UtcTime changes on every read), and whether the camera
// reports both axes idle; null when the reply is unreadable. Values are ONVIF generic units, not degrees.
export function ptzStatusLine(r: Reply): { line: string; idle: boolean } | null {
  const match = soapBody(r)?.match(STATUS);
  if (!match || !isUtc(match[5]!)) return null;
  const panTilt = panTiltOf(match[1]!), zoom = zoomOf(match[2]!);
  if (!panTilt || !zoom) return null;
  return { line: `onvif-generic x=${panTilt.x} y=${panTilt.y} zoom=${zoom.x} move=${match[3]}/${match[4]}`, idle: match[3] === "IDLE" && match[4] === "IDLE" };
}

// The status line as a reply for the preset settle: ok only when both axes are idle.
export function ptzStatus(r: Reply): Reply {
  const status = ptzStatusLine(r);
  if (!status) return { ok: false, body: "not settled: status unreadable" };
  return { ok: status.idle, body: status.idle ? status.line : `not settled: ${status.line}` };
}
