/**
 * The agent a channel answers as. A channel without an agent, such as a
 * widget key made before keys named one, answers as the default agent.
 */
export function answersAs(channelAgentId: string | null | undefined, defaultAgentId: string | undefined): string | undefined {
  return channelAgentId ?? defaultAgentId;
}
