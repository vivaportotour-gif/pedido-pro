import { ADMIN_UID, billingRequest, billingScheduled } from './billing.js';
import { firebaseUser } from './firebase-server.js';
import { backfillMenuAddresses, resolvePublicMenu } from './menu-addresses.js';
import { sendDueNotifications } from './payment-notifications.js';

export default {
  scheduled(event, env, context) {
    if (env.PEDIDOPRO_ISOLATED_PREVIEW === "true") return;
    if (event.cron === "1-59/5 * * * *") context.waitUntil(sendDueNotifications(env));
    else if (event.cron === "2-59/5 * * * *") context.waitUntil(backfillMenuAddresses(env));
    else context.waitUntil(billingScheduled(env));
  },
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/" && ["GET", "HEAD"].includes(request.method)) {
      url.pathname = "/landing";
      return env.ASSETS.fetch(new Request(url, request));
    }
    if (["/superadmin", "/superadmin/", "/superadmin-app.js"].includes(url.pathname)
      && ["GET", "HEAD"].includes(request.method)) {
      url.pathname = url.pathname === "/superadmin-app.js" ? "/billing-ui.js" : "/";
      const asset = await env.ASSETS.fetch(new Request(url, { method: request.method }));
      const headers = new Headers(asset.headers);
      headers.set("Cache-Control", "no-store");
      headers.set("CDN-Cache-Control", "no-store");
      return new Response(asset.body, { status: asset.status, headers });
    }
    if (url.pathname === "/api/health" && request.method === "GET") {
      return Response.json({ok:true, service:"PedidoPro"}, {headers:{"Cache-Control":"no-store"}});
    }
    const isolatedPreview = env.PEDIDOPRO_ISOLATED_PREVIEW === "true";
    if (url.pathname === "/api/runtime" && request.method === "GET") {
      return Response.json({cloudEnabled: !isolatedPreview}, {headers:{"Cache-Control":"no-store"}});
    }
    const menuRoute = url.pathname.match(/^\/(loja|cardapio)\/([a-z0-9-]{1,80})\/?$/);
    const noStore = { "Cache-Control": "no-store" };
    if (request.method === "GET" && url.pathname === "/api/menu-address/resolve") {
      if (isolatedPreview) return Response.json({ error: "Cardápio indisponível." }, { status: 503, headers: noStore });
      const address = url.searchParams.get("address") || "";
      if (!/^[a-z0-9-]{1,60}$/.test(address)) {
        return Response.json({ error: "Endereço inválido." }, { status: 400, headers: noStore });
      }
      try {
        const menu = await resolvePublicMenu(env, "cardapio", address);
        if (menu) return Response.json(menu, { headers: noStore });
        return Response.json({ error: "Cardápio não encontrado." }, { status: 404, headers: noStore });
      } catch {
        return Response.json({ error: "Cardápio temporariamente indisponível." }, { status: 503, headers: noStore });
      }
    }
    if (!isolatedPreview && menuRoute && ["GET", "HEAD"].includes(request.method)) {
      const [, path, address] = menuRoute;
      try {
        const menu = await resolvePublicMenu(env, path, address);
        if (menu && (path === "loja" || menu.address !== address)) {
          url.pathname = "/cardapio/" + menu.address;
          return new Response(null, { status: 302, headers: { ...noStore, Location: url.toString() } });
        }
      } catch {
        // The original Firestore URL stays available if the alias table is temporarily unavailable.
        if (path === "cardapio") return new Response("Cardápio temporariamente indisponível.", { status: 503, headers: noStore });
      }
    }
    if (isolatedPreview && (url.pathname.startsWith("/api/billing/")
      || url.pathname === "/api/admin/session" || url.pathname === "/api/payment-health")) {
      return Response.json({error:"Integrações indisponíveis na prévia isolada."},
        {status:503, headers:{"Cache-Control":"no-store"}});
    }
    if (url.pathname === "/api/admin/session" && request.method === "GET") {
      const id = crypto.randomUUID();
      const reply = (body, status = 200) => {
        console.info("Superadmin: verificação da sessão", { id, status });
        return Response.json(body, { status, headers: {
          "Cache-Control": "no-store", "X-PedidoPro-Session-Check": id
        } });
      };
      try {
        const user = await firebaseUser(request);
        if (!user) return reply({ok:false},401);
        if (user.localId !== ADMIN_UID) return reply({ok:false},403);
        return reply({ok:true,role:"superadmin"});
      } catch {
        return reply({ok:false},503);
      }
    }
    if (url.pathname === "/api/payment-health" && request.method === "GET") {
      const reply = (body, status=200) => Response.json(body,{status,headers:{"Cache-Control":"no-store"}});
      if (!env.MP_ACCESS_TOKEN) return reply({ok:false,status:"missing_configuration"},503);
      // Read-only connectivity check; token prefix does not determine payment mode.
      try {
        const result = await fetch("https://api.mercadopago.com/users/me",{headers:{Authorization:"Bearer "+env.MP_ACCESS_TOKEN},signal:AbortSignal.timeout(8000)});
        await result.body?.cancel();
        return reply({ok:result.ok,status:result.ok?"connected":"provider_rejected"},result.ok?200:502);
      } catch { return reply({ok:false,status:"provider_unavailable"},502); }
    }
    if (url.pathname.startsWith("/api/billing/")) return billingRequest(request, env, url);
    if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
      return Response.json({error:"Endpoint indisponível"}, {status:404});
    }
    return env.ASSETS.fetch(request);
  }
};