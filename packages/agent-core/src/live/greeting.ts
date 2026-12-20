/**
 * The command that makes GPT-Live open the call with the business greeting.
 * GPT-Live waits for the caller by default. The call controller sends this as
 * commentary when the session starts. In earlier API tests, the shorter "Greet
 * the caller now in <language>" wording failed.
 */
export function greetingCommand(greeting: string): string {
  return `Start the conversation now: say exactly "${greeting}" in the language of that greeting, then stop and listen to the caller.`;
}

/**
 * Opens a call that bounced back from a transfer so the caller doesn't hear
 * the cold greeting again or get routed into another transfer attempt.
 */
export function returnedTransferCommand(language: string): string {
  return `Start the conversation now in ${language}: briefly apologize, say nobody was available to take the transfer right now, and offer to take a message, then stop and listen to the caller.`;
}
