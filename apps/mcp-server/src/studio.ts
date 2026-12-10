import path from "node:path";
import { JobManager, Logger, PathGuard, ProjectStore, type StudioConfig, ensureDir, loadConfig } from "@video-studio/core";
import { Ffmpeg, RenderCache } from "@video-studio/media-engine";
import type { DashboardController } from "./dashboard/controller.js";
import { StudioHub } from "./dashboard/hub.js";

export const SERVER_NAME = "video-studio-mcp";
export const SERVER_VERSION = "0.6.0";

/**
 * Long-lived services shared by every MCP connection in this process.
 * Created once at start-up; the per-connection McpServer only closes over it.
 */
export interface Studio {
  config: StudioConfig;
  logger: Logger;
  guard: PathGuard;
  ffmpeg: Ffmpeg;
  store: ProjectStore;
  jobs: JobManager;
  startedAt: string;
  recoveredJobs: number;
  /** Activity log and studio-to-agent requests, shared by every connection and the studio. */
  hub: StudioHub;
  /** Rendered frames and preview chunks by content; undefined when preview.cacheMb is 0. */
  renderCache?: RenderCache;
  /** The local web studio; set up with the MCP server (createServerFactory). */
  dashboard?: DashboardController;
}

export async function createStudio(options: { env?: NodeJS.ProcessEnv; cwd?: string } = {}): Promise<Studio> {
  const config = loadConfig(options);
  const logger = new Logger(config.logLevel);
  await ensureDir(config.dataDir);
  const projectsDir = await ensureDir(path.join(config.dataDir, "projects"));
  const jobs = new JobManager(path.join(config.dataDir, "jobs"), {
    render: config.limits.maxConcurrentRenders,
    analysis: config.limits.maxConcurrentAnalyses,
    media: config.limits.maxConcurrentMediaJobs
  });
  const { recovered } = await jobs.init();
  for (const warning of config.warnings) logger.warn(warning);
  if (recovered > 0) logger.warn(`${recovered} job(s) were interrupted by the last shutdown and are marked "interrupted".`);
  return {
    config,
    logger,
    guard: new PathGuard(config.allowedRoots, [config.dataDir]),
    ffmpeg: new Ffmpeg(config),
    store: new ProjectStore(projectsDir, config.history.limit),
    jobs,
    startedAt: new Date().toISOString(),
    recoveredJobs: recovered,
    hub: new StudioHub(config.dataDir),
    ...(config.preview.cacheMb > 0 ? { renderCache: new RenderCache(path.join(config.dataDir, "cache", "render"), config.preview.cacheMb * 1024 * 1024) } : {})
  };
}
