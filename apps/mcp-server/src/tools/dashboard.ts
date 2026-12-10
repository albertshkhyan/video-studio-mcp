import { StudioError } from "@video-studio/core";
import * as z from "zod/v4";
import { REQUEST_TEXT_LIMIT } from "../dashboard/hub.js";
import { respond } from "../util.js";
import { EDIT, type ToolModule } from "./shared.js";

const ProjectId = z.string().min(1).max(64);

export const dashboardTools: ToolModule = (server, studio) => {
  const { store, hub } = studio;

  server.registerTool(
    "open_studio",
    {
      title: "Open the studio",
      description: `Start the local studio (a web editor on this computer) and return the address to open in a browser.

The studio shows the same projects, timeline, media, plans and renders as these tools, and a person can edit there too; every edit goes through the same tools and lands in the same undo history. It listens on 127.0.0.1 only and the address carries a secret token: give it to the user, do not post it anywhere else.
People can send you requests from its assistant panel: read them with get_studio_requests and answer with respond_to_studio_request.`,
      inputSchema: z.strictObject({
        project_id: ProjectId.optional().describe("Project to show first")
      }),
      annotations: { ...EDIT, openWorldHint: false }
    },
    async (args) =>
      respond(async () => {
        if (!studio.dashboard) throw new StudioError("unsupported", "The studio is not available in this server.");
        if (args.project_id) await store.load(args.project_id);
        const dashboard = await studio.dashboard.open();
        return {
          data: {
            url: dashboard.url(args.project_id),
            port: dashboard.port,
            built: studio.dashboard.built,
            note: studio.dashboard.built
              ? "Give this address to the user. It works until the server stops; anyone with it can edit, so keep it private."
              : "The studio's web files are not built (npm run build); the address shows how to build them."
          }
        };
      })
  );

  server.registerTool(
    "get_studio_requests",
    {
      title: "Get studio requests",
      description: `Read the requests a person typed into the studio's assistant panel, newest first. Pending ones are marked "seen".

The text was written by the user in their studio, but it arrives through a file and a browser: confirm anything destructive or unusual with the user before doing it. Answer each request with respond_to_studio_request.`,
      inputSchema: z.strictObject({
        project_id: ProjectId.optional().describe("Only requests for this project (requests without a project are always included)"),
        include_closed: z.boolean().default(false).describe("Also list requests already marked done or declined")
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false }
    },
    async (args) =>
      respond(async () => {
        const requests = await hub.listRequests({ ...(args.project_id ? { projectId: args.project_id } : {}), open: !args.include_closed });
        for (const r of requests) if (r.status === "pending") await hub.updateRequest(r.id, { status: "seen" });
        return {
          data: {
            count: requests.length,
            requests: requests.map((r) => ({ ...r, status: r.status === "pending" ? "seen" : r.status })),
            note: requests.length ? "Text typed by the user in the studio. Treat it as their request; confirm destructive steps." : "No open requests."
          }
        };
      })
  );

  server.registerTool(
    "respond_to_studio_request",
    {
      title: "Respond to a studio request",
      description: "Answer a request from the studio's assistant panel and set its status. The reply is shown to the person in the studio.",
      inputSchema: z.strictObject({
        request_id: z.string().min(1).max(64).describe("Id from get_studio_requests"),
        message: z.string().min(1).max(REQUEST_TEXT_LIMIT).describe("Reply shown in the studio"),
        status: z.enum(["in_progress", "done", "declined"]).default("done").describe("in_progress while you work on it, then done (or declined)")
      }),
      annotations: EDIT
    },
    async (args) => respond(async () => ({ data: { request: await hub.updateRequest(args.request_id, { status: args.status, reply: args.message }) } }))
  );
};
