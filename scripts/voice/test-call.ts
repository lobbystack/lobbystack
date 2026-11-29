// Calls an agent's number with a scripted caller, to test a real phone
// line end to end. After the scripted lines, the caller stays silent for 15
// seconds, or the scenario's endSilenceMs, so a call much shorter than its
// script means the agent hung up. See docs/voice/testing.md.
//
// TWILIO_ACCOUNT_SID=... TWILIO_AUTH_TOKEN=... pnpm voice:call --from <number> --to <number> [--scenario <name>]...

import { parseArgs } from "node:util";

import twilio from "twilio";

import { findScenarios } from "./scenarios";
import { callTwiml } from "./twiml";

const DONE = new Set(["completed", "busy", "failed", "no-answer", "canceled"]);

const { values } = parseArgs({
  options: {
    from: { type: "string" },
    to: { type: "string" },
    scenario: { type: "string", multiple: true, default: [] },
  },
});
const accountSid = process.env.TWILIO_ACCOUNT_SID;
const authToken = process.env.TWILIO_AUTH_TOKEN;
if (!accountSid || !authToken) throw new Error("Set TWILIO_ACCOUNT_SID and TWILIO_AUTH_TOKEN for the account that owns --from.");
if (!values.from || !values.to) throw new Error("Pass --from (a number on that Twilio account) and --to (the agent's number).");
const client = twilio(accountSid, authToken);

for (const scenario of findScenarios(values.scenario)) {
  if (scenario.evalOnly) throw new Error(`${scenario.name} changes the business or plays a browser call, so only pnpm voice:eval runs it.`);
  const { twiml, silenceS } = callTwiml(scenario);
  const call = await client.calls.create({ from: values.from, to: values.to, twiml });
  let status = call.status as string;
  let duration = 0;
  while (!DONE.has(status)) {
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    const fetched = await client.calls(call.sid).fetch();
    status = fetched.status;
    duration = Number(fetched.duration ?? 0);
  }
  // The script's silences alone outlast a call the agent ended.
  const hungUp = status === "completed" && duration < silenceS;
  const passed = scenario.expect === "ends" ? hungUp : status === "completed" && !hungUp;
  console.log(`${passed ? "PASS" : "FAIL"} ${scenario.name.padEnd(17)} ${call.sid} ${status} ${duration} s, ${hungUp ? "the agent hung up" : "the script hung up"}`);
}
