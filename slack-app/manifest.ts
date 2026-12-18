import { Manifest } from "deno-slack-sdk/mod.ts";
import { ProcessedMessagesDatastore } from "./datastores/processed_messages.ts";
import DetectTreatWorkflow from "./workflows/detect_treat_workflow.ts";
import SummonWorkflow from "./workflows/summon_workflow.ts";

export default Manifest({
  name: "Cake Radar",
  description: "Spots treat offerings in Slack and posts an alert",
  icon: "assets/icon.png",
  workflows: [DetectTreatWorkflow, SummonWorkflow],
  datastores: [ProcessedMessagesDatastore],
  outgoingDomains: ["api.openai.com", "files.slack.com"],
  botScopes: [
    "app_mentions:read",
    "channels:history",
    "chat:write",
    "chat:write.public",
    "files:read",
    "reactions:write",
    "datastore:read",
    "datastore:write",
  ],
});
