import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { tools } from "./engine.js";

export function createMCP(invoke) {
  const server = new Server(
    { name: "carton", version: "0.1.0" },
    {
      capabilities: { tools: {} },
      instructions:
        "Start with get_basic_info to inspect the active Carton document. To copy existing UI as editable layers, use import_url for a running route (states with steps capture several app states in one call), import_component for local React source or a Next.js page, and capture_element for an existing Chromium tab. Build several boards from a manifest of templates and a shared stylesheet with sync_boards, which also lints and exports them; build single layouts with create_artboard, passing html to fill it in one call, and write_html. Add local images with insert_image or file:// sources. Insert SVG as markup, then use update_vector_attributes on individual shape IDs. Check the rendered UI with sync_boards lint results or get_screenshot. Use explicit fileId and pageId when working outside the active page. Call finish_working_on_nodes when finished.",
    },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    try {
      const value = await invoke(params.name, params.arguments || {});
      return value?.content
        ? value
        : {
            ...(tools.find((tool) => tool.name === params.name)?.outputSchema
              ? { structuredContent: value }
              : {}),
            content: [
              {
                type: "text",
                text: typeof value === "string" ? value : JSON.stringify(value),
              },
            ],
          };
    } catch (e) {
      return { isError: true, content: [{ type: "text", text: e.message }] };
    }
  });
  return server;
}
