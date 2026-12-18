import type { Trigger } from "deno-slack-sdk/types.ts";
import {
  TriggerContextData,
  TriggerEventTypes,
  TriggerTypes,
} from "deno-slack-api/mod.ts";
import SummonWorkflow from "../workflows/summon_workflow.ts";

const data = TriggerContextData.Event.AppMentioned;

const appMentionedTrigger: Trigger<typeof SummonWorkflow.definition> = {
  type: TriggerTypes.Event,
  name: "Cake Radar: tagged",
  description: "Look for a missed treat when someone tags Cake Radar",
  workflow: `#/workflows/${SummonWorkflow.definition.callback_id}`,
  event: {
    event_type: TriggerEventTypes.AppMentioned,
    all_resources: true,
  },
  inputs: {
    channel_id: { value: data.channel_id },
    channel_type: { value: data.channel_type },
    message_ts: { value: data.message_ts },
    user_id: { value: data.user_id },
  },
};

export default appMentionedTrigger;
