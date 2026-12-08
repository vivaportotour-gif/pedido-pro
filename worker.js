export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/health" && request.method === "GET") {
      return Response.json({ok:true, service:"PedidoPro"}, {headers:{"Cache-Control":"no-store"}});
    }
    if (url.pathname === "/api/payment-health" && request.method === "GET") {
      const reply = (body, status=200) => Response.json(body,{status,headers:{"Cache-Control":"no-store"}});
      if (!env.MP_ACCESS_TOKEN) return reply({ok:false,status:"missing_configuration"},503);
      if (!env.MP_ACCESS_TOKEN.startsWith("TEST-")) return reply({ok:false,status:"test_token_required"},503);
      try {
        const result = await fetch("https://api.mercadopago.com/users/me",{headers:{Authorization:"Bearer "+env.MP_ACCESS_TOKEN},signal:AbortSignal.timeout(8000)});
        await result.body?.cancel();
        return reply({ok:result.ok,status:result.ok?"connected":"provider_rejected"},result.ok?200:502);
      } catch { return reply({ok:false,status:"provider_unavailable"},502); }
    }
    if (url.pathname === "/api" || url.pathname.startsWith("/api/")) {
      return Response.json({error:"Endpoint indisponível"}, {status:404});
    }
    return env.ASSETS.fetch(request);
  }
};