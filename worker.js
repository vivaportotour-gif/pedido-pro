import { ADMIN_UID, billingRequest, billingScheduled } from './billing.js';
import { firebaseUser } from './firebase-server.js';

export default {
  scheduled(_event, env, context) {
    if (env.PEDIDOPRO_ISOLATED_PREVIEW !== "true") context.waitUntil(billingScheduled(env));
  },
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/health" && request.method === "GET") {
      return Response.json({ok:true, service:"PedidoPro"}, {headers:{"Cache-Control":"no-store"}});
    }
    const isolatedPreview = env.PEDIDOPRO_ISOLATED_PREVIEW === "true";
    if (url.pathname === "/api/runtime" && request.method === "GET") {
      return Response.json({cloudEnabled: !isolatedPreview}, {headers:{"Cache-Control":"no-store"}});
    }
    if (isolatedPreview && (url.pathname.startsWith("/api/billing/")
      || url.pathname === "/api/admin/session" || url.pathname === "/api/payment-health")) {
      return Response.json({error:"Integrações indisponíveis na prévia isolada."},
        {status:503, headers:{"Cache-Control":"no-store"}});
    }
    if (url.pathname === "/api/admin/session" && request.method === "GET") {
      const reply=(body,status=200)=>Response.json(body,{status,headers:{"Cache-Control":"no-store"}});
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