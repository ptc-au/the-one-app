// The network's support page, `/support`, which anyone opens without signing in: an app store's listing links to it.
// It says how to get help and who keeps the network's data, so it needs nothing from the network's apps.
import template from "./page.html";

export default {
  async fetch(request: Request): Promise<Response> {
    if (new URL(request.url).pathname !== "/support") return new Response("Not found", { status: 404 });
    return new Response(template as string, { headers: { "content-type": "text/html; charset=utf-8" } });
  },
};
