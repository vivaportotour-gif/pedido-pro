export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/health" && request.method === "GET") {
      return Response.json({ok:true, service:"PedidoPro"}, {headers:{"Cache-Control":"no-store"}});
    }
    if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
      return Response.json({error:"Endpoint indisponível"}, {status:404});
    }
    return env.ASSETS.fetch(request);
  }
};