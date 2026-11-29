const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

const FRONTIER_SOURCES = [
 {name:"Frontier December Monthly Price List",url:process.env.FRONTIER_MONTHLY_CATALOG_URL||"https://frontiercoop.widen.net/content/gidx3tdpj8/original/FrontierCurrentPrices_2612.xlsx",kind:"monthly"},
 {name:"Frontier Annual Wholesale Catalog",url:process.env.FRONTIER_ANNUAL_CATALOG_URL||"https://frontiercoop.widen.net/content/ucjkk8rpql/original/Annual_Catalog_2611.xlsx",kind:"annual"}
];
const PORT = process.env.PORT || 10000;
const ROOT = __dirname;
const MIME = {".html":"text/html; charset=utf-8",".js":"text/javascript; charset=utf-8",".css":"text/css; charset=utf-8",".json":"application/json; charset=utf-8",".svg":"image/svg+xml"};
const jobs = new Map();
const MAX_PRODUCTS = 500;
const requestWindows = new Map();

const amazonOAuthStates = new Map();
function pruneOAuthStates(){const now=Date.now();for(const [k,v] of amazonOAuthStates)if(now-v>600000)amazonOAuthStates.delete(k);}
function safeHtml(v){return String(v??"").replace(/[&<>"]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));}
function amazonResultPage(title,body){return "<!doctype html><html><head><meta charset='utf-8'><meta name='viewport' content='width=device-width,initial-scale=1'><meta name='referrer' content='no-referrer'><title>"+title+"</title><style>body{font:16px system-ui;background:#0b1020;color:#edf3ff;max-width:760px;margin:8vh auto;padding:24px}main{background:#131b2e;border:1px solid #26334d;border-radius:16px;padding:24px}textarea{width:100%;min-height:130px;background:#0d1628;color:#edf3ff;padding:12px;box-sizing:border-box}p{color:#b8c6dc;line-height:1.6}.warn{color:#f2bd62}</style></head><body><main><h2>"+title+"</h2>"+body+"</main></body></html>";}

const RATE_WINDOW_MS = 60_000;
function rateLimit(req,res,limit){
 const key=(req.socket.remoteAddress||"unknown")+":"+req.url.split("?")[0],now=Date.now();
 let entry=requestWindows.get(key);
 if(!entry||now-entry.started>=RATE_WINDOW_MS){entry={started:now,count:0};requestWindows.set(key,entry);}
 entry.count++;
 if(entry.count>limit){res.setHeader("retry-after",String(Math.ceil((RATE_WINDOW_MS-(now-entry.started))/1000)));send(res,429,{error:"Too many requests. Please wait one minute and retry."});return false;}
 if(requestWindows.size>5000){for(const [k,v] of requestWindows)if(now-v.started>RATE_WINDOW_MS)requestWindows.delete(k);}
 return true;
}
function pruneJobs(){
 const cutoff=Date.now()-2*60*60*1000;
 for(const [id,job] of jobs)if(new Date(job.updatedAt||job.createdAt||0).getTime()<cutoff)jobs.delete(id);
 while(jobs.size>50)jobs.delete(jobs.keys().next().value);
}
function send(res,status,data){res.writeHead(status,{"content-type":"application/json; charset=utf-8","cache-control":"no-store"});res.end(JSON.stringify(data));}
function readBody(req,limit=8*1024*1024){return new Promise((resolve,reject)=>{let body="",size=0;req.on("data",chunk=>{size+=chunk.length;if(size>limit){reject(new Error("Request body too large"));req.destroy();return;}body+=chunk;});req.on("end",()=>{try{resolve(JSON.parse(body||"{}"));}catch{reject(new Error("Invalid JSON body"));}});req.on("error",reject);});}
function latestRank(p){const ranks=p.salesRanks||{};let best=null;for(const [category,history] of Object.entries(ranks)){if(!Array.isArray(history)||history.length<2)continue;const rank=Number(history[history.length-1]);if(rank>0&&(!best||rank<best.rank))best={rank,category};}return best;}
function currentStat(p,index){const v=p.stats?.current?.[index];return Number.isFinite(v)&&v>=0?v:null;}
function price(v){return Number.isFinite(v)&&v>0?v/100:null;}

function normHeader(v){return String(v??"").toLowerCase().trim().replace(/[^a-z0-9]+/g,"_").replace(/^_|_$/g,"");}
function cellText(v){if(v==null)return "";if(v instanceof Date)return v.toISOString().slice(0,10);return String(v).trim();}
const FRONTIER_FIELDS={
 sku:["sku","item_number","item_no","item_#","product_number","item"],
 upc:["upc","upc_code","gtin","barcode","ean"],
 title:["product_name","item_description","description","product_description","item_name","name","product"],
 brand:["brand","brand_name","manufacturer"],
 wholesale_price:["wholesale_price","your_price","unit_price","price","case_price","net_price","current_price","each_price"],
 case_pack:["case_pack","pack","pack_size","units_per_case","case_quantity"],
 map_price:["map","map_price","minimum_advertised_price"],
 category:["category","product_category","department","class"],
 weight_lb:["weight","weight_lb","ship_weight"],
 };
async function mapFrontierSheet(buffer,source){
 const readExcelFile=(await import("read-excel-file/node")).default;
 const sheets=await readExcelFile(buffer);
 const products=[];
 for(const sheet of sheets){
  const sheetName=sheet.sheet||"Sheet";
  const rows=sheet.data||[];
  let headerAt=-1,headers=[],best=0;
  for(let i=0;i<Math.min(rows.length,25);i++){
   const h=rows[i].map(normHeader);let score=0;
   for(const aliases of Object.values(FRONTIER_FIELDS))if(aliases.some(a=>h.includes(normHeader(a))))score++;
   if(score>best){best=score;headerAt=i;headers=h;}
  }
  if(headerAt<0||best<2)continue;
  for(const row of rows.slice(headerAt+1)){
   if(!row||!row.some(v=>String(v??"").trim()))continue;
   const raw=Object.fromEntries(headers.map((h,i)=>[h,cellText(row[i])]));
   const p={};
   for(const [field,aliases] of Object.entries(FRONTIER_FIELDS)){
    const key=aliases.map(normHeader).find(a=>raw[a]!==undefined&&raw[a]!=="");
    if(key)p[field]=raw[key];
   }
   if(!p.title&&!p.sku&&!p.upc)continue;
   p.wholesale_price=Number(String(p.wholesale_price||"").replace(/[$,]/g,""))||"";
   p.data_sources=["Frontier Co-op "+source.kind+" catalog"];
   p.supplier_source=source.name;
   p.supplier_sheet=sheetName;
   p.data_as_of=source.kind==="monthly"?"December 2026 price list":"Annual catalog as of November 2026";
   p.research_status="PENDING";
   if(!p.upc&&!p.sku)continue;
   products.push(p);
  }
 }
 return products;
}
async function discoverFrontier(){
 const all=[],sourceResults=[];
 for(const source of FRONTIER_SOURCES){
  try{
   const response=await fetch(source.url,{headers:{accept:"application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/octet-stream,*/*","user-agent":"Wholesale2Amazon-Pro/1.0"},signal:AbortSignal.timeout(30000)});
   if(!response.ok)throw new Error("HTTP "+response.status);
   const buffer=Buffer.from(await response.arrayBuffer());
   if(buffer.length<1000)throw new Error("Downloaded file is too small to be a catalog");
   const rows=await mapFrontierSheet(buffer,source);
   sourceResults.push({source:source.name,status:"ok",bytes:buffer.length,products:rows.length});
   all.push(...rows);
  }catch(e){sourceResults.push({source:source.name,status:"unavailable",error:String(e.message||e)});}
 }
 const seen=new Set(),unique=[];
 for(const p of all){const key=String(p.upc||p.sku||p.title).toLowerCase();if(!seen.has(key)){seen.add(key);unique.push(p);}}
 return {products:unique,sources:sourceResults};
}

async function keepaLookup(product){
 const key=process.env.KEEPA_API_KEY;if(!key){const bsr=Number(product.bsr)||null;return {research_status:"MANUAL_DATA",research_note:"No API used. Analyzed supplied supplier / Seller Central / manually verified data; missing fields remain REVIEW.",data_sources:product.data_sources||["User-provided data"],bsr_filter:bsr==null?"REVIEW":bsr<=200000?"PASS":"REJECT"};}
 const code=String(product.asin||product.upc||product.ean||"").trim();if(!code)return {research_status:"REVIEW",research_note:"ASIN, UPC or EAN required for Amazon lookup",bsr_filter:"REVIEW"};
 const params=new URLSearchParams({key,domain:"1",stats:"90",offers:"20",rating:"1",buybox:"1",history:"1"});
 params.set(/^[A-Z0-9]{10}$/i.test(code)?"asin":"code",code);
 const response=await fetch("https://api.keepa.com/product?"+params.toString(),{headers:{accept:"application/json","accept-encoding":"gzip"}});
 if(!response.ok)throw new Error("Keepa HTTP "+response.status);
 const data=await response.json();if(data.error)throw new Error(data.error.message||"Keepa API error");
 const found=data.products||[];if(!found.length)return {research_status:"REVIEW",research_note:"No Amazon product found for supplied identifier",bsr_filter:"REVIEW"};
 let p=found[0];
 if(found.length>1&&!/^[A-Z0-9]{10}$/i.test(code)){
  const exact=found.filter(x=>(x.upcList||[]).includes(code)||(x.eanList||[]).includes(code));
  if(exact.length!==1)return {research_status:"REVIEW",research_note:"Multiple possible Amazon matches; manual identity check required",candidate_asins:found.map(x=>x.asin),bsr_filter:"REVIEW"};
  p=exact[0];
 }
 const rank=latestRank(p),rating=currentStat(p,16),reviews=currentStat(p,17),buyBox=price(currentStat(p,18)),avg90=price(p.stats?.avg?.[18]);
 const category=(p.categoryTree||[]).map(x=>x.name).filter(Boolean).join(" > ")||"";
 const upcExact=!!(product.upc&&(p.upcList||[]).includes(String(product.upc)));
 const eanExact=!!(product.ean&&(p.eanList||[]).includes(String(product.ean)));
 const asinExact=!!(product.asin&&p.asin===String(product.asin));
 const exact=asinExact||upcExact||eanExact;
 const bsr=rank?.rank||null;
 return {asin:p.asin||"",amazon_title:p.title||"",amazon_brand:p.brand||"",rating:rating==null?product.rating:rating/10,review_count:reviews==null?product.review_count:reviews,bsr,bsr_category:category||product.bsr_category||"",buy_box_price:buyBox??product.buy_box_price,price_90d_avg:avg90??product.price_90d_avg,match_confidence:exact?100:(product.match_confidence||0),match_status:exact?"Exact identifier confirmed":"Likely match — manual check",research_status:"ENRICHED",research_note:"Amazon data returned by Keepa; sales estimate, new-seller count and resale eligibility still require separate verification",bsr_filter:bsr==null?"REVIEW":bsr<=200000?"PASS":"REJECT",keepa_updated_at:new Date().toISOString()};
}
async function runResearch(job){
 job.status="running";job.startedAt=new Date().toISOString();
 for(let i=0;i<job.products.length;i++){
  const p=job.products[i];
  try{const result=await keepaLookup(p);job.results[i]={...p,...result,data_sources:[...new Set([...(p.data_sources||[]),...(result.data_sources||[]),result.research_status==="ENRICHED"?"Keepa": "Hybrid analysis"])],last_researched_at:new Date().toISOString()};}
  catch(e){job.results[i]={...p,research_status:"ERROR",research_note:String(e.message||e),bsr_filter:"REVIEW"};job.errors++;}
  job.completed=i+1;job.updatedAt=new Date().toISOString();
 }
 job.status="completed";job.finishedAt=new Date().toISOString();
}
const server=http.createServer(async(req,res)=>{
 const pathname=decodeURIComponent((req.url||"/").split("?")[0]);

 if(req.method==="GET"&&pathname==="/api/amazon/connect"){
  if(!rateLimit(req,res,5))return;
  const {SP_API_APP_ID,SP_API_REDIRECT_URI,SP_API_CLIENT_ID,SP_API_CLIENT_SECRET}=process.env;
  if(!SP_API_APP_ID||!SP_API_REDIRECT_URI||!SP_API_CLIENT_ID||!SP_API_CLIENT_SECRET){
   res.writeHead(503,{"content-type":"text/html; charset=utf-8","cache-control":"no-store","referrer-policy":"no-referrer"});
   return res.end(amazonResultPage("Amazon connection setup needed","<p>Add SP_API_APP_ID, SP_API_CLIENT_ID, SP_API_CLIENT_SECRET and SP_API_REDIRECT_URI in Render Environment. Do not enter your Amazon password in this app.</p>"));
  }
  pruneOAuthStates();const state=randomUUID();amazonOAuthStates.set(state,Date.now());
  const url=new URL("https://sellercentral.amazon.com/apps/authorize/consent");
  url.searchParams.set("application_id",SP_API_APP_ID);url.searchParams.set("state",state);url.searchParams.set("redirect_uri",SP_API_REDIRECT_URI);
  if(process.env.SP_API_DRAFT==="true")url.searchParams.set("version","beta");
  res.writeHead(302,{"location":url.toString(),"cache-control":"no-store","referrer-policy":"no-referrer"});return res.end();
 }
 if(req.method==="GET"&&pathname==="/api/amazon/oauth/callback"){
  const q=new URL(req.url,"http://localhost").searchParams,state=q.get("state"),code=q.get("spapi_oauth_code"),sellerId=q.get("selling_partner_id");
  pruneOAuthStates();
  if(!state||!amazonOAuthStates.has(state)||!code){res.writeHead(400,{"content-type":"text/html; charset=utf-8","cache-control":"no-store","referrer-policy":"no-referrer"});return res.end(amazonResultPage("Amazon authorization not verified","<p>Authorization state is invalid or expired. Return to the app and connect again.</p>"));}
  amazonOAuthStates.delete(state);
  try{
   const form=new URLSearchParams({grant_type:"authorization_code",code,redirect_uri:process.env.SP_API_REDIRECT_URI,client_id:process.env.SP_API_CLIENT_ID,client_secret:process.env.SP_API_CLIENT_SECRET});
   const tokenResponse=await fetch("https://api.amazon.com/auth/o2/token",{method:"POST",headers:{"content-type":"application/x-www-form-urlencoded;charset=UTF-8",accept:"application/json"},body:form.toString(),signal:AbortSignal.timeout(20000)});
   const tokenData=await tokenResponse.json();
   if(!tokenResponse.ok||!tokenData.refresh_token)throw new Error("Amazon token exchange failed (HTTP "+tokenResponse.status+"). Check app credentials and redirect URI.");
   const body="<p>Amazon approved seller ID: <b>"+safeHtml(sellerId||"not returned")+"</b>.</p><p class='warn'>Copy this refresh token now. It is shown once and is not stored by the app.</p><textarea readonly>"+safeHtml(tokenData.refresh_token)+"</textarea><p>In Render → your service → Environment, add SP_API_REFRESH_TOKEN with this value, then save and deploy. Never share this token in chat.</p>";
   res.writeHead(200,{"content-type":"text/html; charset=utf-8","cache-control":"no-store, no-cache, must-revalidate","referrer-policy":"no-referrer","x-content-type-options":"nosniff","content-security-policy":"default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'"});return res.end(amazonResultPage("Amazon Seller Central authorization complete",body));
  }catch(e){res.writeHead(502,{"content-type":"text/html; charset=utf-8","cache-control":"no-store","referrer-policy":"no-referrer"});return res.end(amazonResultPage("Amazon token exchange failed","<p>"+safeHtml(e.message||"Unknown error")+"</p><p>Check app credentials and registered redirect URI, then retry.</p>"));}
 }

 if(req.method==="GET"&&pathname==="/api/health")return send(res,200,{ok:true,app:"Wholesale2Amazon Pro",version:"0.4.0",mode:"hybrid",connectors:{keepa:!!process.env.KEEPA_API_KEY,frontier:"Frontier public Widen catalog discovery + CSV/manual fallback",sellerCentral:"OAuth connection setup + report import",amazonSellerApi:!!(process.env.SP_API_REFRESH_TOKEN&&process.env.SP_API_CLIENT_ID&&process.env.SP_API_CLIENT_SECRET),amazonOAuthConfigured:!!(process.env.SP_API_APP_ID&&process.env.SP_API_CLIENT_ID&&process.env.SP_API_CLIENT_SECRET&&process.env.SP_API_REDIRECT_URI),manualResearch:true},limits:{maxProducts:MAX_PRODUCTS}});
 if(req.method==="POST"&&pathname==="/api/supplier/frontier/discover"){
  if(!rateLimit(req,res,5))return;
  try{const found=await discoverFrontier();if(!found.products.length)return send(res,502,{error:"Frontier catalog files could not be read or contained no recognizable product rows.",sources:found.sources});return send(res,200,{supplier:"Frontier Co-op",count:found.products.length,sources:found.sources,products:found.products.slice(0,MAX_PRODUCTS),truncated:found.products.length>MAX_PRODUCTS});}catch(e){return send(res,502,{error:"Frontier discovery failed: "+String(e.message||e)});}
 }
 if(req.method==="POST"&&pathname==="/api/research/run"){
  if(!rateLimit(req,res,10))return;
  pruneJobs();
  try{const body=await readBody(req);if(!Array.isArray(body.products)||!body.products.length)return send(res,400,{error:"Upload a non-empty product list first"});if(body.products.length>MAX_PRODUCTS)return send(res,400,{error:"Maximum "+MAX_PRODUCTS+" products per research run"});
   const id=randomUUID(),job={id,status:"queued",total:body.products.length,completed:0,errors:0,products:body.products,results:[],createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()};jobs.set(id,job);runResearch(job).catch(e=>{job.status="failed";job.error=String(e.message||e);});return send(res,202,{jobId:id,status:job.status,total:job.total});
  }catch(e){return send(res,400,{error:e.message});}
 }
 if(req.method==="GET"&&pathname.startsWith("/api/research/status/")){
  pruneJobs();
  const id=pathname.split("/").pop(),job=jobs.get(id);if(!job)return send(res,404,{error:"Research job expired or server restarted; run the research again"});return send(res,200,{jobId:id,status:job.status,total:job.total,completed:job.completed,errors:job.errors,results:job.status==="completed"?job.results:undefined,error:job.error});
 }
 const requested=pathname==="/"?"index.html":pathname.replace(/^\/+/, "");
 const file=path.resolve(ROOT,requested);if(!file.startsWith(ROOT+path.sep)&&file!==path.join(ROOT,"index.html")){res.writeHead(403);return res.end("Forbidden");}
 fs.readFile(file,(err,data)=>{if(err){res.writeHead(404,{"content-type":"text/plain; charset=utf-8"});return res.end("Not found");}res.writeHead(200,{"content-type":MIME[path.extname(file)]||"application/octet-stream","x-content-type-options":"nosniff","cache-control":"no-store"});res.end(data);});
});
server.listen(PORT,"0.0.0.0",()=>console.log("Wholesale2Amazon Pro listening on "+PORT));
