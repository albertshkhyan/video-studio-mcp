import { aiTools } from "./ai.js";
import { analysisTools } from "./analysis.js";
import { audioTools } from "./audio.js";
import { colorTools } from "./color.js";
import { dashboardTools } from "./dashboard.js";
import { integrationTools } from "./integrations.js";
import { interchangeTools } from "./interchange.js";
import { mediaTools } from "./media.js";
import { motionTools } from "./motion.js";
import { planningTools } from "./planning.js";
import { projectTools } from "./project.js";
import { qaTools } from "./qa.js";
import { reframeTools } from "./reframe.js";
import { renderTools } from "./render.js";
import type { ToolModule } from "./shared.js";
import { speakerTools } from "./speakers.js";
import { detectionTools } from "./detection.js";
import { systemTools } from "./system.js";
import { timelineTools } from "./timeline.js";
import { voiceTools } from "./voice.js";
import { wordTools } from "./words.js";

/** Every tool module, in listing order. The MCP server and the studio both register exactly these. */
export const TOOL_MODULES: readonly ToolModule[] = [
  projectTools,
  mediaTools,
  timelineTools,
  analysisTools,
  audioTools,
  colorTools,
  wordTools,
  speakerTools,
  detectionTools,
  voiceTools,
  planningTools,
  motionTools,
  reframeTools,
  aiTools,
  renderTools,
  interchangeTools,
  integrationTools,
  qaTools,
  dashboardTools,
  systemTools
];
