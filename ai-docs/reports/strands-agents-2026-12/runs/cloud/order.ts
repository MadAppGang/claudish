export {};
const U="http://127.0.0.1:4791/v1/messages", T=process.env.CLAUDISH_SERVE_TOKEN!, M=process.argv[2];
const tools=[{name:"get_weather",description:"Get the current temperature of a city in degrees Celsius.",input_schema:{type:"object",properties:{city:{type:"string"}},required:["city"]}}];
const post=async(messages:any[])=>{const r=await fetch(U,{method:"POST",headers:{"content-type":"application/json","x-api-key":T,"anthropic-version":"2023-06-01"},body:JSON.stringify({model:M,max_tokens:2048,stream:false,tools,messages})});return{s:r.status,j:await r.json().catch(()=>null) as any}};
const ask=(t:string)=>({role:"user",content:t});
const withText=ask("Think about which tool you need. First write one short sentence that says what you will do, then call get_weather for Sydney.");
const noText=ask("Call get_weather for Sydney. Write no text before the call.");
for(let i=1;i<=3;i++) for(const [name,q] of [["text before the call",withText],["no text before the call",noText]] as const){
  await fetch("http://127.0.0.1:4792/__swap?on=0"); const a=await post([q]); const c=a.j?.content??[]; const tu=c.find((b:any)=>b.type==="tool_use");
  if(!tu){console.log(JSON.stringify({trial:i,name,turn1:a.s,note:"no tool call"}));continue;}
  const m=[q,{role:"assistant",content:c},{role:"user",content:[{type:"tool_result",tool_use_id:tu.id,content:"21 C"}]}];
  const asIs=await post(m); await fetch("http://127.0.0.1:4792/__swap?on=1"); const fixed=await post(m);
  console.log(JSON.stringify({trial:i,name,blocks:c.map((b:any)=>b.type),asClaudishSends:asIs.s,reasoningFirst:fixed.s}));
}
