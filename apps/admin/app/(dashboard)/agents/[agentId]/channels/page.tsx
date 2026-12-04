import { AgentChannelsPage } from "@/components/agent-pages";
import { PageIntro } from "@/components/page-intros/page-intro";

export default async function AgentChannelsRoute({ params }: { params: Promise<{ agentId: string }> }) {
  return <><AgentChannelsPage agentId={(await params).agentId} /><PageIntro page="channels" /></>;
}
