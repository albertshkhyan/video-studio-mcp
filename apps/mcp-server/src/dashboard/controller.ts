import type { Studio } from "../studio.js";
import type { ToolModule } from "../tools/shared.js";
import { type Dashboard, findStaticDir, startDashboard } from "./http.js";
import { ToolRegistry } from "./registry.js";

/** Starts the studio's web server the first time it is asked for, then reuses it. */
export class DashboardController {
  private running?: Promise<Dashboard>;
  private registry?: ToolRegistry;

  constructor(
    private readonly studio: Studio,
    private readonly modules: readonly ToolModule[]
  ) {}

  get built(): boolean {
    return Boolean(findStaticDir(this.studio.config.studio.staticDir));
  }

  tools(): ToolRegistry {
    this.registry ??= new ToolRegistry(this.studio, this.modules, this.studio.hub);
    return this.registry;
  }

  open(): Promise<Dashboard> {
    this.running ??= startDashboard(this.studio, this.studio.hub, this.tools(), {
      port: this.studio.config.studio.port,
      ...(this.studio.config.studio.staticDir ? { staticDir: this.studio.config.studio.staticDir } : {})
    }).catch((error: unknown) => {
      this.running = undefined;
      throw error;
    });
    return this.running;
  }

  async close(): Promise<void> {
    const running = this.running;
    this.running = undefined;
    if (running) await (await running).close();
  }
}
