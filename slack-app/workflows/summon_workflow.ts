import { DefineWorkflow, Schema } from "deno-slack-sdk/mod.ts";
import { SummonFunctionDefinition } from "../functions/summon_function.ts";

const SummonWorkflow = DefineWorkflow({
  callback_id: "summon_workflow",
  title: "Summon Cake Radar",
  description: "Cross-post a treat Cake Radar missed when someone tags it",
  input_parameters: {
    properties: {
      channel_id: { type: Schema.slack.types.channel_id },
      channel_type: { type: Schema.types.string },
      message_ts: { type: Schema.types.string },
      user_id: { type: Schema.slack.types.user_id },
    },
    required: ["channel_id", "channel_type", "message_ts"],
  },
});

SummonWorkflow.addStep(SummonFunctionDefinition, {
  channel_id: SummonWorkflow.inputs.channel_id,
  channel_type: SummonWorkflow.inputs.channel_type,
  message_ts: SummonWorkflow.inputs.message_ts,
  user_id: SummonWorkflow.inputs.user_id,
});

export default SummonWorkflow;
