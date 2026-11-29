const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const PORT = process.env.PORT || 10000;
const ROOT = __dirname;
const MIME = {".html":"text/html; charset=utf-8",".js":"text/javascript; charset=utf-8",".css":"text/css; charset=utf-8",".json":"application/json; charset=utf-8",".svg":"image/svg+xml"};
const server = http.createServer((req,res) => {
  if (req.url === "/api/health") {
    res.writeHead(200, {"content-type":"application/json"});
    return res.end(JSON.stringify({ok:true,app:"Wholesale2Amazon Pro",version:"0.1.0"}));
  }
  const pathname = decodeURIComponent((req.url || "/").split("?")[0]);
  const requested = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const file = path.resolve(ROOT, requested);
  if (!file.startsWith(ROOT + path.sep) && file !== path.join(ROOT,"index.html")) {
    res.writeHead(403); return res.end("Forbidden");
  }
  fs.readFile(file,(err,data) => {
    if (err) { res.writeHead(404,{"content-type":"text/plain; charset=utf-8"}); return res.end("Not found"); }
    res.writeHead(200,{"content-type":MIME[path.extname(file)] || "application/octet-stream","x-content-type-options":"nosniff","cache-control":"no-store"});
    res.end(data);
  });
});
server.listen(PORT,"0.0.0.0",()=>console.log("Wholesale2Amazon Pro listening on "+PORT));
