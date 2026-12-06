import { AgentKnowledgeSurface } from "@/components/knowledge/agent-knowledge-surface";
import { PageIntro } from "@/components/page-intros/page-intro";

export default async function AgentKnowledgePage({ params }: { params: Promise<{ agentId: string }> }) {
  return <><AgentKnowledgeSurface agentId={(await params).agentId} /><PageIntro page="agent_knowledge" /></>;
}
