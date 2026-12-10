import { expect, test } from "bun:test";
import { getPresetsBody, getStatusBody, gotoPresetBody, gotoPresetReply, presetToken, ptzStatus, ptzStatusLine } from "./onvif-ptz";

// Reply forms read from an AXIS Q6325-LE (AXIS OS 12.11.147) on 2026-12-06: the envelope opening is
// verbatim, preset names and positions are stand-ins. No GotoPreset reply has been captured.
const DECLARATIONS = ' xmlns:SOAP-ENV="http://www.w3.org/2003/05/soap-envelope" xmlns:SOAP-ENC="http://www.w3.org/2003/05/soap-encoding" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:c14n="http://www.w3.org/2001/10/xml-exc-c14n#" xmlns:wsu="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-utility-1.0.xsd" xmlns:ds="http://www.w3.org/2000/09/xmldsig#" xmlns:wsse="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd" xmlns:wsa5="http://www.w3.org/2005/08/addressing" xmlns:tt="http://www.onvif.org/ver10/schema" xmlns:tptz="http://www.onvif.org/ver20/ptz/wsdl" xmlns:ter="http://www.onvif.org/ver10/error"';
const envelope = (body: string) =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<SOAP-ENV:Envelope${DECLARATIONS}><SOAP-ENV:Body>${body}</SOAP-ENV:Body></SOAP-ENV:Envelope>`;
const ok = (body: string) => ({ ok: true, body });
const PAN_TILT = 'space="http://www.onvif.org/ver10/tptz/PanTiltSpaces/PositionGenericSpace"';
const ZOOM = 'space="http://www.onvif.org/ver10/tptz/ZoomSpaces/PositionGenericSpace"';
const position = `<tt:PTZPosition><tt:PanTilt ${PAN_TILT} y="0.6" x="-0.4"></tt:PanTilt><tt:Zoom ${ZOOM} x="0.1"></tt:Zoom></tt:PTZPosition>`;
const preset = (token: string, name: string | null, rest = position) =>
  `<tptz:Preset token="${token}">${name === null ? "" : `<tt:Name>${name}</tt:Name>`}${rest}</tptz:Preset>`;
const presets = (...entries: string[]) => envelope(`<tptz:GetPresetsResponse>${entries.join("")}</tptz:GetPresetsResponse>`);
const unreadable = { error: "preset list unreadable" };

test("ONVIF preset lookup: the token of the one preset with exactly that name", () => {
  const reply = ok(presets(preset("1", "Gate – North"), preset("7", "Dock"), preset("home_2", "Gate - North")));
  expect(presetToken(reply, "Gate – North")).toEqual({ token: "1" });
  expect(presetToken(reply, "Gate - North")).toEqual({ token: "home_2" });
  expect(presetToken(reply, "Dock")).toEqual({ token: "7" });
});

test.each([
  ["another case", "dock"],
  ["a prefix", "Doc"],
  ["trailing space", "Dock "],
  ["the token instead of the name", "7"],
])("ONVIF preset lookup: %s is not that name", (_label, name) => {
  expect(presetToken(ok(presets(preset("1", "Gate – North"), preset("7", "Dock"))), name)).toEqual({ error: "no preset with that name" });
});

test("ONVIF preset lookup: an empty list, an unnamed preset and a preset without a stored position are readable", () => {
  expect(presetToken(ok(presets()), "Dock")).toEqual({ error: "no preset with that name" });
  expect(presetToken(ok(presets(preset("1", null))), "Dock")).toEqual({ error: "no preset with that name" });
  expect(presetToken(ok(presets(preset("1", "Dock", ""), preset("2", "Yard", "<tt:PTZPosition></tt:PTZPosition>"))), "Dock")).toEqual({ token: "1" });
});

test("ONVIF preset lookup: two presets with the name are refused", () => {
  expect(presetToken(ok(presets(preset("1", "Dock"), preset("2", "Dock"))), "Dock")).toEqual({ error: "more than one preset with that name" });
});

test("ONVIF preset lookup: a token shared by two presets makes the list unreadable", () => {
  expect(presetToken(ok(presets(preset("1", "Dock"), preset("1", "Yard"))), "Dock")).toEqual(unreadable);
  expect(presetToken(ok(presets(preset("1", "Dock"), preset("1", null))), "Dock")).toEqual(unreadable);
  expect(presetToken(ok(presets(preset("1", null), preset("1", "Dock"))), "Dock")).toEqual(unreadable);
});

const stored = (panTilt: string, zoom: string) => `<tt:PTZPosition><tt:PanTilt ${panTilt}></tt:PanTilt><tt:Zoom ${zoom}></tt:Zoom></tt:PTZPosition>`;
test.each([
  ["pan past the generic range", stored(`${PAN_TILT} y="0.6" x="2"`, `${ZOOM} x="0.1"`)],
  ["negative zoom", stored(`${PAN_TILT} y="0.6" x="-0.4"`, `${ZOOM} x="-0.1"`)],
  ["another pan-tilt space", stored('space="http://www.onvif.org/ver10/tptz/PanTiltSpaces/SphericalPositionSpaceDegrees" y="0.6" x="-0.4"', `${ZOOM} x="0.1"`)],
  ["a missing tilt", stored(`${PAN_TILT} x="-0.4"`, `${ZOOM} x="0.1"`)],
  ["an extra attribute", stored(`${PAN_TILT} y="0.6" x="-0.4"`, `${ZOOM} x="0.1" speed="1"`)],
  ["a pan-tilt without attributes", "<tt:PTZPosition><tt:PanTilt></tt:PanTilt></tt:PTZPosition>"],
])("ONVIF preset lookup: a stored position with %s, on any preset, makes the list unreadable", (_label, position) => {
  expect(presetToken(ok(presets(preset("1", "Dock"), preset("2", "Yard", position))), "Dock")).toEqual(unreadable);
  expect(presetToken(ok(presets(preset("1", "Dock"), preset("2", null, position))), "Dock")).toEqual(unreadable);
  expect(presetToken(ok(presets(preset("1", "Dock", position))), "Dock")).toEqual(unreadable);
});

test("ONVIF preset lookup: a stored position with only a pan-tilt or only a zoom is readable", () => {
  const panTiltOnly = `<tt:PTZPosition><tt:PanTilt ${PAN_TILT} y="1" x="-1"></tt:PanTilt></tt:PTZPosition>`;
  const zoomOnly = `<tt:PTZPosition><tt:Zoom ${ZOOM} x="1"></tt:Zoom></tt:PTZPosition>`;
  expect(presetToken(ok(presets(preset("1", "Dock", panTiltOnly), preset("2", "Yard", zoomOnly))), "Yard")).toEqual({ token: "2" });
});

test("ONVIF preset lookup: a line feed or a tab written in a name is that character, and a carriage return only as a reference", () => {
  const reply = ok(presets(preset("1", "Gate\nNorth"), preset("2", "Gate\tNorth"), preset("3", "Gate&#13;North")));
  expect(presetToken(reply, "Gate\nNorth")).toEqual({ token: "1" });
  expect(presetToken(reply, "Gate\tNorth")).toEqual({ token: "2" });
  expect(presetToken(reply, "Gate\rNorth")).toEqual({ token: "3" });
});

test.each([
  ["a carriage return", "Gate\rNorth"],
  ["a carriage return and line feed", "Gate\r\nNorth"],
  ["a NUL", "Gate\0North"],
  ["an escape character", "Gate\x1bNorth"],
  ["a noncharacter", "Gate\uffffNorth"],
])("ONVIF preset lookup: %s written in any name makes the list unreadable", (_label, text) => {
  expect(presetToken(ok(presets(preset("1", "Yard"), preset("2", text))), "Yard")).toEqual(unreadable);
});

test("ONVIF preset lookup: two names that differ only in how a line end is written are not told apart by guessing", () => {
  expect(presetToken(ok(presets(preset("1", "Gate\r\nNorth"), preset("2", "Gate\nNorth"))), "Gate\nNorth")).toEqual(unreadable);
});

test.each([
  ["Dock &amp; Yard", "Dock & Yard"],
  ["&lt;Dock&gt; &quot;A&quot; &apos;B&apos;", "<Dock> \"A\" 'B'"],
  ["Bob&#39;s gate", "Bob's gate"],
  ["Bob&#x27;s gate", "Bob's gate"],
  ["Gate &#8211; North", "Gate – North"],
  ["&#x1F3A5;", "🎥"],
])("ONVIF preset lookup: name text %s is decoded to %s", (text, name) => {
  expect(presetToken(ok(presets(preset("3", text))), name)).toEqual({ token: "3" });
});

test("ONVIF preset lookup: a reference is decoded once", () => {
  const reply = ok(presets(preset("3", "A &amp;lt; B")));
  expect(presetToken(reply, "A &lt; B")).toEqual({ token: "3" });
  expect(presetToken(reply, "A < B")).toEqual({ error: "no preset with that name" });
});

test.each([
  ["a bare ampersand", "Dock & Yard"],
  ["an unknown entity", "Dock &nbsp; Yard"],
  ["an unterminated reference", "Dock &amp Yard"],
  ["a NUL reference", "Dock&#0;"],
  ["a control character reference", "Dock&#x1;"],
  ["a surrogate reference", "Dock&#xD800;"],
  ["a reference past U+10FFFF", "Dock&#x110000;"],
  ["a noncharacter reference", "Dock&#xFFFF;"],
  ["a replacement character reference", "Dock&#xFFFD;"],
])("ONVIF preset lookup: %s in any name makes the list unreadable", (_label, text) => {
  expect(presetToken(ok(presets(preset("1", "Yard"), preset("2", text))), "Yard")).toEqual(unreadable);
});

test.each([
  ["a space", "1 2"],
  ["a quote entity", "1&quot;"],
  ["a slash", "a/b"],
  ["65 characters", "a".repeat(65)],
  ["nothing", ""],
])("ONVIF preset lookup: a token with %s makes the list unreadable", (_label, token) => {
  expect(presetToken(ok(presets(preset(token, "Dock"))), "Dock")).toEqual(unreadable);
});

test("ONVIF preset lookup: a 64-character token is used", () => {
  const token = "Aa0_.-".repeat(11).slice(0, 64);
  expect(presetToken(ok(presets(preset(token, "Dock"))), "Dock")).toEqual({ token });
});

const list = presets(preset("1", "Dock"));
test.each([
  ["a failed request", { ok: false, body: list }],
  ["bytes that were not UTF-8", ok(presets(preset("1", "Dock"), preset("2", "Ga�te")))],
  ["no XML declaration", ok(list.slice(list.indexOf("\n") + 1))],
  ["another declared encoding", ok(list.replace('encoding="UTF-8"', 'encoding="ISO-8859-1"'))],
  ["text before the declaration", ok(` ${list}`)],
  ["a line end after the envelope", ok(`${list}\n`)],
  ["text after the envelope", ok(`${list}<!-- x -->`)],
  ["a SOAP Header", ok(list.replace("<SOAP-ENV:Body>", "<SOAP-ENV:Header></SOAP-ENV:Header><SOAP-ENV:Body>"))],
  ["tptz bound to another namespace", ok(list.replace('xmlns:tptz="http://www.onvif.org/ver20/ptz/wsdl"', 'xmlns:tptz="http://example.invalid/ptz"'))],
  ["tt bound to another namespace", ok(list.replace('xmlns:tt="http://www.onvif.org/ver10/schema"', 'xmlns:tt="http://www.onvif.org/ver10/schema2"'))],
  ["a namespace this reader does not use bound to another name", ok(list.replace('xmlns:ter="http://www.onvif.org/ver10/error"', 'xmlns:ter="http://example.invalid/ter"'))],
  ["a namespace declaration left out", ok(list.replace(' xmlns:ter="http://www.onvif.org/ver10/error"', ""))],
  ["a namespace declaration added", ok(list.replace(' xmlns:ter=', ' xmlns:x="http://example.invalid/x" xmlns:ter='))],
  ["a namespace declared twice", ok(list.replace(' xmlns:ter=', ' xmlns:ter="http://www.onvif.org/ver10/error" xmlns:ter='))],
  ["the namespace declarations in another order", ok(list.replace(' xmlns:tt="http://www.onvif.org/ver10/schema" xmlns:tptz="http://www.onvif.org/ver20/ptz/wsdl"', ' xmlns:tptz="http://www.onvif.org/ver20/ptz/wsdl" xmlns:tt="http://www.onvif.org/ver10/schema"'))],
  ["two spaces between namespace declarations", ok(list.replace(' xmlns:ter=', '  xmlns:ter='))],
  ["a namespace declaration in single quotes", ok(list.replace('xmlns:ter="http://www.onvif.org/ver10/error"', "xmlns:ter='http://www.onvif.org/ver10/error'"))],
  ["another attribute on the envelope", ok(list.replace('><SOAP-ENV:Body>', ' a="b"><SOAP-ENV:Body>'))],
  ["an attribute on the body", ok(list.replace('<SOAP-ENV:Body>', '<SOAP-ENV:Body a="b">'))],
  ["a space before the end of the envelope start tag", ok(list.replace('><SOAP-ENV:Body>', ' ><SOAP-ENV:Body>'))],
  ["a second line feed after the declaration", ok(list.replace("?>\n", "?>\n\n"))],
  ["no line feed after the declaration", ok(list.replace("?>\n", "?>"))],
  ["another XML version", ok(list.replace('version="1.0"', 'version="1.1"'))],
  ["a carriage return after the declaration", ok(list.replace("?>\n", "?>\r\n"))],
  ["the end of a CDATA section in another preset's name", ok(presets(preset("1", "Dock"), preset("2", "a]]>b")))],
  ["the SOAP 1.1 envelope namespace", ok(list.replace("http://www.w3.org/2003/05/soap-envelope", "http://schemas.xmlsoap.org/soap/envelope/"))],
  ["a namespace declared on the response element", ok(list.replace("<tptz:GetPresetsResponse>", '<tptz:GetPresetsResponse xmlns:tptz="http://example.invalid/ptz">'))],
  ["a namespace declared on a preset", ok(list.replace('<tptz:Preset token="1">', '<tptz:Preset xmlns:tt="http://example.invalid/tt" token="1">'))],
  ["whitespace between elements", ok(list.replace("</tt:Name>", "</tt:Name>\n"))],
  ["another element in a preset", ok(list.replace("</tptz:Preset>", "<tt:Extra/></tptz:Preset>"))],
  ["an element inside a name", ok(presets(preset("1", "Do<b>c</b>k")))],
  ["a comment between presets", ok(presets(preset("1", "Dock"), "<!-- x -->", preset("2", "Yard")))],
  ["a second response element", ok(envelope("<tptz:GetPresetsResponse></tptz:GetPresetsResponse><tptz:GetPresetsResponse></tptz:GetPresetsResponse>"))],
  ["a self-closing response element", ok(envelope("<tptz:GetPresetsResponse/>"))],
  ["a response cut short", ok(list.slice(0, -40))],
  ["a SOAP Fault", ok(envelope("<SOAP-ENV:Fault><SOAP-ENV:Code><SOAP-ENV:Value>SOAP-ENV:Sender</SOAP-ENV:Value></SOAP-ENV:Code></SOAP-ENV:Fault>"))],
  ["another operation's reply", ok(envelope("<tptz:GotoPresetResponse></tptz:GotoPresetResponse>"))],
  ["an HTML page", ok("<html><body>login</body></html>")],
  ["nothing", ok("")],
])("ONVIF preset lookup: %s is unreadable", (_label, reply) => {
  expect(presetToken(reply, "Dock")).toEqual(unreadable);
});

test("ONVIF preset lookup: a very long reply is read in one pass", () => {
  const many = Array.from({ length: 20_000 }, (_, i) => preset(String(i), `P${i}`));
  expect(presetToken(ok(presets(...many, preset("last", "Dock"))), "Dock")).toEqual({ token: "last" });
  expect(presetToken(ok(presets(preset("1", "x".repeat(2_000_000)))), "Dock")).toEqual({ error: "no preset with that name" });
  expect(presetToken(ok(presets(preset("1", "Dock")) + " ".repeat(2_000_000)), "Dock")).toEqual(unreadable);
  expect(presetToken(ok(presets(preset("1", "Dock", `<tt:PTZPosition><tt:PanTilt${' a="b"'.repeat(300_000)}</tt:PTZPosition>`))), "Dock")).toEqual(unreadable);
});

test("ONVIF recall reply: only the empty GotoPresetResponse is an acknowledgement, and the body is kept", () => {
  for (const body of ["<tptz:GotoPresetResponse></tptz:GotoPresetResponse>", "<tptz:GotoPresetResponse/>"]) {
    expect(gotoPresetReply(ok(envelope(body)))).toEqual({ ok: true, body: envelope(body) });
  }
});

test.each([
  ["a failed request", { ok: false, body: envelope("<tptz:GotoPresetResponse></tptz:GotoPresetResponse>") }],
  ["a SOAP Fault", ok(envelope("<SOAP-ENV:Fault><SOAP-ENV:Reason><SOAP-ENV:Text>GotoPresetResponse</SOAP-ENV:Text></SOAP-ENV:Reason></SOAP-ENV:Fault>"))],
  ["a response with content", ok(envelope("<tptz:GotoPresetResponse>x</tptz:GotoPresetResponse>"))],
  ["a response with an attribute", ok(envelope('<tptz:GotoPresetResponse a="b"></tptz:GotoPresetResponse>'))],
  ["two responses", ok(envelope("<tptz:GotoPresetResponse/><tptz:GotoPresetResponse/>"))],
  ["another operation's reply", ok(envelope("<tptz:RelativeMoveResponse></tptz:RelativeMoveResponse>"))],
  ["the response without its envelope", ok("<tptz:GotoPresetResponse/>")],
  ["another prefix", ok(envelope("<ptz:GotoPresetResponse/>"))],
  ["nothing", ok("")],
])("ONVIF recall reply: %s is not an acknowledgement", (_label, reply) => {
  expect(gotoPresetReply(reply)).toEqual({ ok: false, body: reply.body });
});

const status = (panTilt: string, zoom: string, move = "<tt:PanTilt>IDLE</tt:PanTilt><tt:Zoom>IDLE</tt:Zoom>", time = "2026-12-07T05:04:18Z", extra = "") =>
  envelope(`<tptz:GetStatusResponse><tptz:PTZStatus><tt:Position><tt:PanTilt ${panTilt}></tt:PanTilt><tt:Zoom ${zoom}></tt:Zoom></tt:Position><tt:MoveStatus>${move}</tt:MoveStatus>${extra}<tt:UtcTime>${time}</tt:UtcTime></tptz:PTZStatus></tptz:GetStatusResponse>`);
const still = status(`${PAN_TILT} y="-0.19313854" x="-0.5056988"`, `${ZOOM} x="0"`);

test("ONVIF position read: an idle camera reads as one line that does not change with the reply's time", () => {
  const line = "onvif-generic x=-0.5056988 y=-0.19313854 zoom=0 move=IDLE/IDLE";
  expect(ptzStatus(ok(still))).toEqual({ ok: true, body: line });
  expect(ptzStatus(ok(still.replace("05:04:18Z", "05:04:19Z")))).toEqual({ ok: true, body: line });
  expect(ptzStatus(ok(still.replace("05:04:18Z", "05:04:18.250Z")))).toEqual({ ok: true, body: line });
  expect(ptzStatus(ok(still.replace("2026-12-07T05:04:18Z", "2028-02-29T23:59:59Z")))).toEqual({ ok: true, body: line });
  expect(ptzStatus(ok(status(`x="1" ${PAN_TILT} y="-1"`, `x="1e-05" ${ZOOM}`)))).toEqual({ ok: true, body: "onvif-generic x=1 y=-1 zoom=1e-05 move=IDLE/IDLE" });
  expect(ptzStatus(ok(status(`${PAN_TILT} y="9.76599976E-02" x="-9.99999999999999E-01"`, `${ZOOM} x="0.99999999999999"`))).ok).toBe(true);
});

test("ONVIF position read: the status line is given with whether both axes are idle, and null for a reply that is not the form", () => {
  expect(ptzStatusLine(ok(still))).toEqual({ line: "onvif-generic x=-0.5056988 y=-0.19313854 zoom=0 move=IDLE/IDLE", idle: true });
  expect(ptzStatusLine(ok(status(`${PAN_TILT} y="0.5" x="0.25"`, `${ZOOM} x="0.5"`, "<tt:PanTilt>MOVING</tt:PanTilt><tt:Zoom>IDLE</tt:Zoom>"))))
    .toEqual({ line: "onvif-generic x=0.25 y=0.5 zoom=0.5 move=MOVING/IDLE", idle: false });
  expect(ptzStatusLine({ ok: false, body: still })).toBeNull();
  expect(ptzStatusLine(ok(still.replace("<tt:UtcTime>", "<tt:Error>x</tt:Error><tt:UtcTime>")))).toBeNull();
});

test.each([
  ["MOVING", "IDLE"],
  ["IDLE", "MOVING"],
  ["UNKNOWN", "IDLE"],
  ["IDLE", "UNKNOWN"],
])("ONVIF position read: pan-tilt %s with zoom %s is not settled", (panTilt, zoom) => {
  const reply = status(`${PAN_TILT} y="0.5" x="0.25"`, `${ZOOM} x="0.5"`, `<tt:PanTilt>${panTilt}</tt:PanTilt><tt:Zoom>${zoom}</tt:Zoom>`);
  expect(ptzStatus(ok(reply))).toEqual({ ok: false, body: `not settled: onvif-generic x=0.25 y=0.5 zoom=0.5 move=${panTilt}/${zoom}` });
});

test.each([
  ["a failed request", { ok: false, body: still }],
  ["pan past the generic range", ok(status(`${PAN_TILT} y="0" x="1.5"`, `${ZOOM} x="0"`))],
  ["tilt past the generic range", ok(status(`${PAN_TILT} y="-1.0001" x="0"`, `${ZOOM} x="0"`))],
  ["negative zoom", ok(status(`${PAN_TILT} y="0" x="0"`, `${ZOOM} x="-0.1"`))],
  ["an overflowing number", ok(status(`${PAN_TILT} y="0" x="1e999"`, `${ZOOM} x="0"`))],
  ["a negative zoom too small to tell from zero", ok(status(`${PAN_TILT} y="0" x="0"`, `${ZOOM} x="-1e-400"`))],
  ["a negative zoom with a two-digit exponent", ok(status(`${PAN_TILT} y="0" x="0"`, `${ZOOM} x="-1e-99"`))],
  ["a pan a hair past 1", ok(status(`${PAN_TILT} y="0" x="1.00000000000001"`, `${ZOOM} x="0"`))],
  ["a pan with more digits than can be compared", ok(status(`${PAN_TILT} y="0" x="1.000000000000000000001"`, `${ZOOM} x="0"`))],
  ["a number with two integer digits", ok(status(`${PAN_TILT} y="0" x="00"`, `${ZOOM} x="0"`))],
  ["a non-number", ok(status(`${PAN_TILT} y="0" x="NaN"`, `${ZOOM} x="0"`))],
  ["a hex number", ok(status(`${PAN_TILT} y="0" x="0x1"`, `${ZOOM} x="0"`))],
  ["an empty number", ok(status(`${PAN_TILT} y="0" x=""`, `${ZOOM} x="0"`))],
  ["a missing tilt", ok(status(`${PAN_TILT} x="0"`, `${ZOOM} x="0"`))],
  ["a repeated attribute", ok(status(`${PAN_TILT} y="0" x="0" x="0.5"`, `${ZOOM} x="0"`))],
  ["an extra attribute", ok(status(`${PAN_TILT} y="0" x="0" z="0"`, `${ZOOM} x="0"`))],
  ["a tilt on the zoom", ok(status(`${PAN_TILT} y="0" x="0"`, `${ZOOM} x="0" y="0"`))],
  ["another pan-tilt space", ok(status('space="http://www.onvif.org/ver10/tptz/PanTiltSpaces/SphericalPositionSpaceDegrees" y="0" x="0"', `${ZOOM} x="0"`))],
  ["another zoom space", ok(status(`${PAN_TILT} y="0" x="0"`, 'space="http://www.onvif.org/ver10/tptz/ZoomSpaces/PositionSpaceMillimeter" x="0"'))],
  ["no space", ok(status('y="0" x="0"', `${ZOOM} x="0"`))],
  ["another move status", ok(status(`${PAN_TILT} y="0" x="0"`, `${ZOOM} x="0"`, "<tt:PanTilt>idle</tt:PanTilt><tt:Zoom>IDLE</tt:Zoom>"))],
  ["a missing zoom status", ok(status(`${PAN_TILT} y="0" x="0"`, `${ZOOM} x="0"`, "<tt:PanTilt>IDLE</tt:PanTilt>"))],
  ["an error element", ok(status(`${PAN_TILT} y="0" x="0"`, `${ZOOM} x="0"`, undefined, undefined, "<tt:Error>hardware</tt:Error>"))],
  ["text for the time", ok(status(`${PAN_TILT} y="0" x="0"`, `${ZOOM} x="0"`, undefined, "now"))],
  ["a time that is only a zone", ok(status(`${PAN_TILT} y="0" x="0"`, `${ZOOM} x="0"`, undefined, "Z"))],
  ["a day the month does not have", ok(status(`${PAN_TILT} y="0" x="0"`, `${ZOOM} x="0"`, undefined, "2026-02-30T05:04:18Z"))],
  ["a leap day in a year without one", ok(status(`${PAN_TILT} y="0" x="0"`, `${ZOOM} x="0"`, undefined, "2026-02-29T05:04:18Z"))],
  ["a clock time that does not exist", ok(status(`${PAN_TILT} y="0" x="0"`, `${ZOOM} x="0"`, undefined, "2026-12-07T25:61:61Z"))],
  ["hour 24", ok(status(`${PAN_TILT} y="0" x="0"`, `${ZOOM} x="0"`, undefined, "2026-12-07T24:00:00Z"))],
  ["second 60", ok(status(`${PAN_TILT} y="0" x="0"`, `${ZOOM} x="0"`, undefined, "2026-12-07T23:59:60Z"))],
  ["month 13", ok(status(`${PAN_TILT} y="0" x="0"`, `${ZOOM} x="0"`, undefined, "2026-13-07T05:04:18Z"))],
  ["a date without a time", ok(status(`${PAN_TILT} y="0" x="0"`, `${ZOOM} x="0"`, undefined, "2026-12-07"))],
  ["four digits of fraction", ok(status(`${PAN_TILT} y="0" x="0"`, `${ZOOM} x="0"`, undefined, "2026-12-07T05:04:18.1234Z"))],
  ["a time in another zone", ok(status(`${PAN_TILT} y="0" x="0"`, `${ZOOM} x="0"`, undefined, "2026-12-07T05:04:18+01:00"))],
  ["no position", ok(still.replace(/<tt:Position>.*<\/tt:Position>/, ""))],
  ["whitespace between elements", ok(still.replace("<tt:MoveStatus>", "\n<tt:MoveStatus>"))],
  ["a second status", ok(envelope(`${still.slice(still.indexOf("<tptz:GetStatusResponse>"), still.indexOf("</SOAP-ENV:Body>"))}`.repeat(2)))],
  ["the preset list", ok(list)],
  ["a SOAP Fault", ok(envelope("<SOAP-ENV:Fault></SOAP-ENV:Fault>"))],
  ["nothing", ok("")],
])("ONVIF position read: %s is unreadable", (_label, reply) => {
  expect(ptzStatus(reply)).toEqual({ ok: false, body: "not settled: status unreadable" });
});

test("ONVIF replies: a character XML forbids anywhere in the reply makes every reader refuse it", () => {
  const spoiled = (reply: string) => reply.replace(' xmlns:ter="', ' xmlns:ter="\x01');
  expect(presetToken(ok(spoiled(list)), "Dock")).toEqual(unreadable);
  expect(gotoPresetReply(ok(spoiled(envelope("<tptz:GotoPresetResponse></tptz:GotoPresetResponse>")))).ok).toBe(false);
  expect(ptzStatus(ok(spoiled(still)))).toEqual({ ok: false, body: "not settled: status unreadable" });
});

// Each line changes one thing in what the camera sends around the response; the first is a namespace name that is not a valid IRI.
test.each([
  ["another namespace for a prefix no reader uses", (reply: string) => reply.replace('xmlns:ter="http://www.onvif.org/ver10/error"', 'xmlns:ter="http://["')],
  ["one more namespace declaration", (reply: string) => reply.replace(' xmlns:ter=', ' xmlns:x="http://example.invalid/x" xmlns:ter=')],
  ["one namespace declaration fewer", (reply: string) => reply.replace(' xmlns:ter="http://www.onvif.org/ver10/error"', "")],
  ["a SOAP Header before the body", (reply: string) => reply.replace("<SOAP-ENV:Body>", "<SOAP-ENV:Header></SOAP-ENV:Header><SOAP-ENV:Body>")],
  ["a line feed after the envelope", (reply: string) => `${reply}\n`],
  ["another name in the envelope's end tag", (reply: string) => reply.replace(/Envelope>$/, "Envelopf>")],
])("ONVIF replies: %s makes every reader refuse the reply", (_label, changed) => {
  const acknowledged = envelope("<tptz:GotoPresetResponse></tptz:GotoPresetResponse>");
  for (const reply of [list, acknowledged, still]) expect(changed(reply)).not.toBe(reply);
  expect(presetToken(ok(changed(list)), "Dock")).toEqual(unreadable);
  expect(gotoPresetReply(ok(changed(acknowledged)))).toEqual({ ok: false, body: changed(acknowledged) });
  expect(ptzStatus(ok(changed(still)))).toEqual({ ok: false, body: "not settled: status unreadable" });
});

test("ONVIF requests: the profile and the token are sent as text, never as markup", () => {
  expect(getPresetsBody("profile_1_jpeg")).toBe('<tptz:GetPresets xmlns:tptz="http://www.onvif.org/ver20/ptz/wsdl"><tptz:ProfileToken>profile_1_jpeg</tptz:ProfileToken></tptz:GetPresets>');
  expect(getStatusBody("a<b>&c")).toBe('<tptz:GetStatus xmlns:tptz="http://www.onvif.org/ver20/ptz/wsdl"><tptz:ProfileToken>a&lt;b&gt;&amp;c</tptz:ProfileToken></tptz:GetStatus>');
  expect(gotoPresetBody("p</tptz:ProfileToken>", "1<2")).toBe('<tptz:GotoPreset xmlns:tptz="http://www.onvif.org/ver20/ptz/wsdl"><tptz:ProfileToken>p&lt;/tptz:ProfileToken&gt;</tptz:ProfileToken><tptz:PresetToken>1&lt;2</tptz:PresetToken></tptz:GotoPreset>');
});

test("ONVIF readers second pass: control characters, surrogates and an uppercase X in references, a misspelled response end tag, loose attribute and token forms and loose numbers or times are unreadable, and a name with an astral character or a tab reference is read", () => {
  const yard = (name: string) => ok(presets(preset("1", "Yard"), preset("2", name)));
  const stale = { ok: false, body: "not settled: status unreadable" };
  expect(presetToken(yard(`Gate${String.fromCharCode(0x1f)}North`), "Yard")).toEqual(unreadable);
  expect(["Dock&#31;", "Dock&#xDFFF;", "Dock&#X41;"].map((name) => presetToken(yard(name), "Yard"))).toEqual([unreadable, unreadable, unreadable]);
  expect([
    presetToken(ok(presets(preset("1", "Yard"), preset("2", `Gate ${String.fromCodePoint(0x1f3a5)}`))), `Gate ${String.fromCodePoint(0x1f3a5)}`),
    presetToken(ok(presets(preset("1", "Yard"), preset("3", "Gate&#9;North"))), `Gate${String.fromCharCode(9)}North`),
  ]).toEqual([{ token: "2" }, { token: "3" }]);
  expect(presetToken(ok(envelope(`<tptz:GetPresetsResponse>${preset("1", "Dock")}</tptz:GetPresetsResponsX>`)), "Dock")).toEqual(unreadable);
  expect([
    presetToken(ok(presets(preset("1", "Dock", position.replace(`<tt:PanTilt ${PAN_TILT}`, `<tt:PanTilt  ${PAN_TILT}`)))), "Dock"),
    presetToken(ok(presets(preset("1", "Dock", position.replace(' x="-0.4"', ' x="-0.4" a="&amp;"')))), "Dock"),
    presetToken(ok(presets(preset("a:b", "Dock"))), "Dock"),
  ]).toEqual([unreadable, unreadable, unreadable]);
  expect([
    ptzStatus(ok(status(`${PAN_TILT} y="0" x="1."`, `${ZOOM} x="0"`))),
    ptzStatus(ok(status(`${PAN_TILT} y="0" x="+0.5"`, `${ZOOM} x="0"`))),
    ptzStatus(ok(status(`${PAN_TILT} y="0" x="0"`, `${ZOOM} x="0"`, undefined, "2026-12-07T05:04:18"))),
    ptzStatus(ok(status(`${PAN_TILT} y="0" x="0"`, `${ZOOM} x="0"`, "<tt:PanTilt>IDLE</tt:PanTilt><tt:Zoom></tt:Zoom>"))),
  ]).toEqual([stale, stale, stale, stale]);
  expect(ptzStatus(ok(status(`${PAN_TILT} y="0" x="1E+00"`, `${ZOOM} x="0"`)))).toEqual({ ok: true, body: "onvif-generic x=1E+00 y=0 zoom=0 move=IDLE/IDLE" });
}, 30000);
