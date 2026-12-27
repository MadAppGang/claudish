// Relay to api.deepseek.com on loopback. Logs item types and status only. With /__swap?on=1 it puts reasoning before the assistant text.
export {};
let swap=false;
Bun.serve({hostname:"127.0.0.1",port:4792,idleTimeout:120,async fetch(req){
  const u=new URL(req.url); if(u.pathname==="/__swap"){swap=u.searchParams.get("on")==="1";return new Response("ok");}
  const raw=await req.text(); let body=raw; 
  try{const j=JSON.parse(raw); const inp=j.input as any[]; if(Array.isArray(inp)){
    if(swap) for(let i=0;i+1<inp.length;i++) if(inp[i].type==="message"&&inp[i].role==="assistant"&&inp[i+1].type==="reasoning"){const t=inp[i];inp[i]=inp[i+1];inp[i+1]=t;i++;}
    body=JSON.stringify(j); console.log(JSON.stringify({swap,path:u.pathname,items:inp.map(x=>x.type+(x.role?":"+x.role:""))}));}}catch{}
  const h=new Headers(req.headers); h.delete("host"); h.delete("content-length"); h.delete("accept-encoding");
  const r=await fetch("https://api.deepseek.com"+u.pathname+u.search,{method:req.method,headers:h,body:req.method==="GET"?undefined:body});
  console.log(JSON.stringify({status:r.status}));
  const rh=new Headers(r.headers); rh.delete("content-encoding"); rh.delete("content-length");
  return new Response(r.body,{status:r.status,headers:rh});
}});
