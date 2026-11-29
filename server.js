const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const PORT = process.env.PORT || 10000;
const ROOT = __dirname;
const MIME = {".html":"text/html; charset=utf-8",".js":"text/javascript; charset=utf-8",".css":"text/css; charset=utf-8",".json":"application/json; charset=utf-8",".svg":"image/svg+xml"};
const jobs = new Map();
const MAX_PRODUCTS = 500;
function send(res,status,data){res.writeHead(status,{"content-type":"application/json; charset=utf-8","cache-control":"no-store"});res.end(JSON.stringify(data));}
function readBody(req,limit=8*1024*1024){return new Promise((resolve,reject)=>{let body="",size=0;req.on("data",chunk=>{size+=chunk.length;if(size>limit){reject(new Error("Request body too large"));req.destroy();return;}body+=chunk;});req.on("end",()=>{try{resolve(JSON.parse(body||"{}"));}catch{reject(new Error("Invalid JSON body"));}});req.on("error",reject);});}
function latestRank(p){const ranks=p.salesRanks||{};let best=null;for(const [category,history] of Object.entries(ranks)){if(!Array.isArray(history)||history.length<2)continue;const rank=Number(history[history.length-1]);if(rank>0&&(!best||rank<best.rank))best={rank,category};}return best;}
function currentStat(p,index){const v=p.stats?.current?.[index];return Number.isFinite(v)&&v>=0?v:null;}
function price(v){return Number.isFinite(v)&&v>0?v/100:null;}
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
 if(req.method==="GET"&&pathname==="/api/health")return send(res,200,{ok:true,app:"Wholesale2Amazon Pro",version:"0.3.0",mode:"hybrid",connectors:{keepa:!!process.env.KEEPA_API_KEY,frontier:"CSV, manual product entry or supplier data import",sellerCentral:"User-exported reports supported",amazonSellerApi:!!(process.env.SP_API_REFRESH_TOKEN&&process.env.SP_API_CLIENT_ID&&process.env.SP_API_CLIENT_SECRET),manualResearch:true},limits:{maxProducts:MAX_PRODUCTS}});
 if(req.method==="POST"&&pathname==="/api/research/run"){
  try{const body=await readBody(req);if(!Array.isArray(body.products)||!body.products.length)return send(res,400,{error:"Upload a non-empty product list first"});if(body.products.length>MAX_PRODUCTS)return send(res,400,{error:"Maximum "+MAX_PRODUCTS+" products per research run"});
   const id=randomUUID(),job={id,status:"queued",total:body.products.length,completed:0,errors:0,products:body.products,results:[],createdAt:new Date().toISOString()};jobs.set(id,job);runResearch(job).catch(e=>{job.status="failed";job.error=String(e.message||e);});return send(res,202,{jobId:id,status:job.status,total:job.total});
  }catch(e){return send(res,400,{error:e.message});}
 }
 if(req.method==="GET"&&pathname.startsWith("/api/research/status/")){
  const id=pathname.split("/").pop(),job=jobs.get(id);if(!job)return send(res,404,{error:"Research job not found; in-memory jobs reset on server restart"});return send(res,200,{jobId:id,status:job.status,total:job.total,completed:job.completed,errors:job.errors,results:job.status==="completed"?job.results:undefined,error:job.error});
 }
 const requested=pathname==="/"?"index.html":pathname.replace(/^\/+/, "");
 const file=path.resolve(ROOT,requested);if(!file.startsWith(ROOT+path.sep)&&file!==path.join(ROOT,"index.html")){res.writeHead(403);return res.end("Forbidden");}
 fs.readFile(file,(err,data)=>{if(err){res.writeHead(404,{"content-type":"text/plain; charset=utf-8"});return res.end("Not found");}res.writeHead(200,{"content-type":MIME[path.extname(file)]||"application/octet-stream","x-content-type-options":"nosniff","cache-control":"no-store"});res.end(data);});
});
server.listen(PORT,"0.0.0.0",()=>console.log("Wholesale2Amazon Pro listening on "+PORT));
