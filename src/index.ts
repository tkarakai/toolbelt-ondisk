// The plugin's entry point: ToolBelt runs this file.
import { definePlugin } from "@toolbelt/sdk";
import { createPlugin } from "./plugin";

definePlugin(createPlugin());
