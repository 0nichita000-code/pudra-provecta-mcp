import {createGalleryPhotos} from './gallery_photos.js';
import {stockShopPhoto,stockShopPhotoStatus,stockShopGallery} from './stock_shop_photos.js';
import {handleStockSafely} from './stock_transport.js';
import {createShopCatalog} from './shop_catalog.js';
import {createControlExtras} from './control_extras.js';
import { createServer } from "node:http";
import crypto from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { createStockApp } from "./stock_app.js";
import { createControlSync } from "./control_sync.js";
import { createProvectaWebRead } from "./provecta_web_read.js";
import { createTelegramAlerts } from "./telegram_alerts.js";

const MCP_PATH = "/mcp";
const PORT = Number(process.env.PORT || 8080);
const BASE = (process.env.PROVECTA_BASE_URL || "https://provectapos.com/proxy/api").replace(/\/$/, "");
const USERNAME = process.env.PROVECTA_USERNAME || "";
const PASSWORD = process.env.PROVECTA_PASSWORD || "";
const FIXED_CLIENT = process.env.PROVECTA_CLIENT_ID || "";
const MCP_ACCESS_TOKEN = process.env.MCP_ACCESS_TOKEN || "";
const SALE_OPERATION = process.env.PROVECTA_SALE_OPERATION || "OutcomeRegular";
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || "").replace(/\/$/, "");
const OAUTH_SIGNING_SECRET = process.env.OAUTH_SIGNING_SECRET || MCP_ACCESS_TOKEN;
const OAUTH_CONNECT_CODE = process.env.OAUTH_CONNECT_CODE || (MCP_ACCESS_TOKEN ? crypto.createHash("sha256").update(`pudra-connect:${MCP_ACCESS_TOKEN}`).digest("hex").slice(0, 12).toUpperCase() : "");
const OAUTH_SCOPE = "pudra.read";
const usedAuthorizationCodes = new Set();
const SHARED_SYNC_KEY=process.env.PUDRA_SYNC_KEY||"";
const SHARED_STOCK_ORIGIN="https://pudra-stock.calmring.chatgpt.site";
const SHARED_DEPOT_IDS=new Set(["ab5bfb42-ab4a-f111-8cc5-9c6b0045fe69","7c85d759-5c4f-f111-8cc5-9c6b0045fe69","4562d353-5c4f-f111-8cc5-9c6b0045fe69","e8d7f75f-5c4f-f111-8cc5-9c6b0045fe69","10d8bec8-1379-f111-8cc9-9c6b0045fe69"]);
const WAREHOUSE_ID="ab5bfb42-ab4a-f111-8cc5-9c6b0045fe69";
async function sharedSync(path,options={}){
 const response=await fetch(SHARED_STOCK_ORIGIN+"/stock/api/sync/"+path,{...options,headers:{...options.headers,"x-pudra-sync-key":SHARED_SYNC_KEY},signal:AbortSignal.timeout(path.startsWith('balance?')?58000:12000)});
 if(!response.ok)throw Object.assign(Error("Central stock temporarily unavailable ("+response.status+")"),{status:response.status===401?503:response.status});
 return response.json();
}
async function reserveSharedQuota(){
 if(!SHARED_SYNC_KEY)return;
 const deadline=Date.now()+45000;
 do{
  const grant=await sharedSync("quota",{method:"POST",headers:{"content-type":"application/json"},body:"{}"});
  if(grant.allowed===true)return;
  const delay=Math.max(1000,Math.min(61000,Number(grant.retryAfterMs)||5000));
  if(Date.now()+delay>deadline)break;
  await sleep(delay+Math.floor(Math.random()*400));
 }while(Date.now()<deadline);
 throw Object.assign(Error("Provecta shared budget reserved for client stock"),{status:429});
}
async function reportSharedBackoff(seconds){
 if(!SHARED_SYNC_KEY)return;
 try{await sharedSync("quota",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({backoff:true,retryAfter:seconds})});}catch{}
}
async function readSharedBalance(depotId){
 const raw=await sharedSync("balance?depotId="+encodeURIComponent(depotId));
 if(raw.depotId!==depotId||!Array.isArray(raw.rows)||!Number.isFinite(raw.updatedAt)||raw.updatedAt>Date.now()+60000||Date.now()-raw.updatedAt>180000)throw Object.assign(Error("Central balance is not fresh"),{status:503});
 const rows=raw.rows.map(r=>{if(typeof r.id!=="string"||!Number.isFinite(r.quantity))throw Error("Invalid central balance");return {ArticleId:r.id,BalanceQuantitySum:r.quantity};});
 Object.defineProperties(rows,{sourceUpdatedAt:{value:raw.updatedAt},sourceStartedAt:{value:Number(raw.startedAt)||raw.updatedAt}});
 return rows;
}
async function warmWarehouse(){
 if(!SHARED_SYNC_KEY)return;
 // Maintains the warehouse snapshot while the bot service is running; customers
 // and staff read the same persistent source. No direct Provecta call here.
 try{await readSharedBalance(WAREHOUSE_ID);}catch{}
}

let authCache = { token: "", client: "", expiresAt: 0 };
let articleCache = { at: 0, items: [], byId: new Map(), byBarcode: new Map() };
let branchCache = { at: 0, items: [] };
let depotCache = { at: 0, items: [] };
let stockCache = { at: 0, byArticle: new Map(), ready: false, refreshing: false, readyDepots: new Set(), telegramSnapshot: null, telegramTimes: new Map() };

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

async function fetchJson(url, options = {}, retries = 2) {
  let lastErr;
  for (let i = 0; i <= retries; i++) {
    try {
      await reserveSharedQuota();
      const controller = new AbortController();
      const { timeoutMs = 45000, ...requestOptions } = options;
      const timeout = setTimeout(() => controller.abort(), timeoutMs);
      const r = await fetch(url, { ...requestOptions, signal: controller.signal });
      clearTimeout(timeout);
      const text = await r.text();
      let data = text;
      try { data = text ? JSON.parse(text) : null; } catch {}
      if (!r.ok) {
        const detail = typeof data === "string" ? data.slice(0, 1000) : JSON.stringify(data)?.slice(0, 1000);
        const err = new Error(`Provecta HTTP ${r.status} ${r.statusText}${detail ? ` | ${detail}` : ""}`);
        err.status = r.status;
        if(r.status===429)await reportSharedBackoff(Number(r.headers.get("retry-after"))||Number(data?.message?.parameters?.[3])||60);
        err.body = typeof data === "string" ? data.slice(0, 1000) : data;
        throw err;
      }
      return data;
    } catch (e) {
      lastErr = e;
      if (i < retries && (e.name === "AbortError" || !e.status || e.status >= 500)) {
        await sleep(250 * (i + 1));
        continue;
      }
      throw e;
    }
  }
  throw lastErr;
}

function extractClient(clients) {
  if (FIXED_CLIENT) return FIXED_CLIENT;
  if (!Array.isArray(clients) || clients.length === 0) return "";
  const c = clients[0];
  if (typeof c === "string") return c;
  if (c && typeof c === "object") {
    return c.Id || c.id || c.ClientId || c.clientId || c.Uuid || c.uuid || c.Code || c.code || "";
  }
  return "";
}

async function login(force = false) {
  if (!USERNAME || !PASSWORD) throw new Error("PROVECTA_USERNAME/PROVECTA_PASSWORD are not configured on the server");
  const now = Date.now();
  if (!force && authCache.token && authCache.client && authCache.expiresAt > now + 120000) return authCache;

  const usernames = [...new Set([USERNAME, USERNAME.toLowerCase()])];
  const variants = ["json-body", "query-plain", "query-json-header", "form-body"];
  let lastError;

  for (const username of usernames) {
    for (const variant of variants) {
      try {
        const u = new URL(`${BASE}/v1/framework/common/login`);
        const headers = { "Accept": "application/json, */*" };
        const options = { method: "POST", headers };

        if (variant === "query-plain" || variant === "query-json-header") {
          u.searchParams.set("username", username);
          u.searchParams.set("password", PASSWORD);
          if (variant === "query-json-header") headers["Content-Type"] = "application/json";
        } else if (variant === "form-body") {
          headers["Content-Type"] = "application/x-www-form-urlencoded";
          options.body = new URLSearchParams({ username, password: PASSWORD }).toString();
        } else if (variant === "json-body") {
          headers["Content-Type"] = "application/json";
          options.body = JSON.stringify({ username, password: PASSWORD });
        }

        const data = await fetchJson(u.toString(), options, 0);
        const token = data?.token || data?.Token;
        const client = extractClient(data?.clients || data?.Clients);
        if (!token) throw new Error("Provecta login response has no token");
        if (!client) throw new Error("Provecta login response has no client identifier");

        let ttlMs = Number(data?.expiresIn || data?.ExpiresIn || 3600000);
        if (!Number.isFinite(ttlMs) || ttlMs <= 0) ttlMs = 3600000;
        authCache = { token, client, expiresAt: Date.now() + Math.min(ttlMs, 7 * 24 * 3600000) };
        return authCache;
      } catch (e) {
        lastError = e;
        console.error("Provecta login attempt failed", { variant, usernameVariant: username === USERNAME ? "exact" : "lower", status: e.status || null, body: e.body || null });
        if (e.status && e.status !== 400 && e.status !== 401 && e.status !== 403 && e.status < 500) throw e;
      }
    }
  }
  throw lastError;
}

let legacyAuthCache = { code: "", cookie: "", expiresAt: 0 };

async function fetchLegacyStockWsdlSnippet() {
  try {
    const origin = new URL(BASE).origin;
    const wsdlUrl = origin + "/services/Stock.svc?wsdl";
    const text = await fetchJson(wsdlUrl, {
      method: "GET",
      headers: { "Accept": "application/xml,text/xml,*/*" }
    }, 0);
    const raw = typeof text === "string" ? text : JSON.stringify(text);
    const locations = [...raw.matchAll(/schemaLocation="([^"]+)"/g)].map(m => m[1]);
    const inspected = [{ url: wsdlUrl, length: raw.length, schemaLocations: locations }];

    for (const loc of locations.slice(0, 30)) {
      const url = new URL(loc, wsdlUrl).toString();
      try {
        const body = await fetchJson(url, {
          method: "GET",
          headers: { "Accept": "application/xml,text/xml,*/*" }
        }, 0);
        const x = typeof body === "string" ? body : JSON.stringify(body);
        const markers = [
          'name="ArticleBarcodePredicate"',
          '<xs:complexType name="ArticleBarcodePredicate"',
          '<xsd:complexType name="ArticleBarcodePredicate"',
          'ArticleBarcodePredicate'
        ];
        let pos = -1, marker = "";
        for (const m of markers) {
          pos = x.indexOf(m);
          if (pos >= 0) { marker = m; break; }
        }
        inspected.push({ url, length: x.length, marker, pos });
        if (pos >= 0) {
          return JSON.stringify({
            inspected,
            excerpt: x.slice(Math.max(0, pos - 5000), pos + 12000)
          });
        }
      } catch (e) {
        inspected.push({ url, error: String(e.message || e).slice(0, 500) });
      }
    }
    return JSON.stringify({ inspected });
  } catch (e) {
    return "WSDL_ERROR: " + String(e.message || e).slice(0, 1000);
  }
}

async function legacyCommonCall(method, body, extraHeaders = {}) {
  const origin = new URL(BASE).origin;
  return fetchJson(origin + `/services/Framework/Common.svc/Web/${method}`, {
    method: "POST",
    headers: {
      "Accept": "application/json, */*",
      "Content-Type": "application/json; charset=utf-8",
      "X-Requested-With": "XMLHttpRequest",
      ...extraHeaders
    },
    body: JSON.stringify(body)
  }, 0);
}

function unwrapLegacyToken(data, field) {
  if (!data || typeof data !== "object") return null;
  const lower = field?.toLowerCase?.();
  const d = data.d && typeof data.d === "object" ? data.d : null;
  const candidates = [
    data[field],
    lower ? data[lower] : null,
    d?.[field],
    lower ? d?.[lower] : null,
    d,
    data.Result,
    data.result,
    data
  ];
  for (const token of candidates) {
    if (token && typeof token === "object" && (token.Code ?? token.code)) return token;
  }
  return null;
}


async function getLegacySessionCookie(force = false) {
  if (!force && legacyAuthCache.cookie && legacyAuthCache.expiresAt > Date.now() + 60000) return legacyAuthCache.cookie;
  const origin = new URL(BASE).origin;
  for (const userCode of [...new Set([USERNAME, String(USERNAME || "").toLowerCase()])]) {
    try {
      const r = await fetch(origin + "/services/Framework/Common.svc/Web/Login", {
        method: "POST",
        headers: {
          "Accept": "application/json, */*",
          "Content-Type": "application/json; charset=utf-8",
          "X-Requested-With": "XMLHttpRequest"
        },
        body: JSON.stringify({ userCode, userPassword: PASSWORD })
      });
      const setCookie = r.headers.get("set-cookie") || "";
      await r.text();
      if (setCookie) {
        const cookie = setCookie.split(",").map(x => x.split(";")[0].trim()).filter(Boolean).join("; ");
        legacyAuthCache.cookie = cookie;
        legacyAuthCache.expiresAt = Date.now() + 30 * 60 * 1000;
        return cookie;
      }
    } catch {}
  }
  return "";
}

async function getLegacyToken(force = false) {
  if (!force && legacyAuthCache.code && legacyAuthCache.expiresAt > Date.now() + 60000) return legacyAuthCache.code;

  const modern = await login(false);
  const mxHeader = ["X", "Mx", "Token"].join("-");
  const mxReqHeader = ["X", "Mx", "ReqToken"].join("-");
  const orgBodies = [
    { organisation: { Id: modern.client } },
    { organisation: { id: modern.client } }
  ];

  const tryAuthenticate = async (seedToken) => {
    if (!seedToken) return "";
    const headers = [
      { [mxHeader]: seedToken },
      { [mxReqHeader]: seedToken },
      { "TokenCode": seedToken },
      { [mxHeader]: seedToken, "TokenCode": seedToken },
      { [mxReqHeader]: seedToken, "TokenCode": seedToken },
      { "Authorization": seedToken },
      { "Authorization": `Bearer ${seedToken}` }
    ];
    for (const h of headers) {
      for (const body of orgBodies) {
        try {
          const data = await legacyCommonCall("Authentication", body, h);
          const token = unwrapLegacyToken(data, "AuthenticationResult");
          const code = String(token?.Code ?? token?.code ?? "").trim();
          if (code) return code;
        } catch {}
      }
    }
    return "";
  };

  // First try to convert the working modern API token into the legacy web token.
  let code = await tryAuthenticate(modern.token);
  if (code) {
    legacyAuthCache = { code, expiresAt: Date.now() + 30 * 60 * 1000 };
    return code;
  }

  // Fall back to the legacy Common/Login flow.
  for (const userCode of [...new Set([USERNAME, String(USERNAME || "").toLowerCase()])]) {
    try {
      const data = await legacyCommonCall("Login", { userCode, userPassword: PASSWORD });
      const token = unwrapLegacyToken(data, "LoginResult");
      const loginCode = String(token?.Code ?? token?.code ?? "").trim();
      if (!loginCode) continue;

      code = await tryAuthenticate(loginCode);
      if (!code) code = loginCode;
      legacyAuthCache = { code, expiresAt: Date.now() + 30 * 60 * 1000 };
      return code;
    } catch {}
  }

  return "";
}

async function legacyPost(method, body) {
  const modern = await login(false);
  const origin = new URL(BASE).origin;
  const mxHeader = ["X", "Mx", "Token"].join("-");
  const mxReqHeader = ["X", "Mx", "ReqToken"].join("-");
  const baseHeaders = {
    "Accept": "application/json, */*",
    "Content-Type": "application/json; charset=utf-8",
    "Client": modern.client,
    "ClientApplication": "ProvectaPOS 238",
    "ClientDevice": "",
    "ClientPlatform": "",
    "ClientUid": "",
    "Origin": origin,
    "Referer": origin + "/app/",
    "X-Requested-With": "XMLHttpRequest"
  };

  const legacyCode = await getLegacyToken(false);
  const legacyCookie = await getLegacySessionCookie(false);
  const tokens = [...new Set([legacyCode, modern.token].filter(Boolean))];
  const variants = [];
  if (legacyCookie) variants.push({ ...baseHeaders, "Cookie": legacyCookie });

  for (const token of tokens) {
    variants.push(
      { ...baseHeaders, [mxHeader]: token },
      { ...baseHeaders, [mxReqHeader]: token },
      { ...baseHeaders, "TokenCode": token },
      { ...baseHeaders, [mxHeader]: token, "TokenCode": token },
      { ...baseHeaders, [mxReqHeader]: token, "TokenCode": token },
      { ...baseHeaders, "Authorization": token },
      { ...baseHeaders, "Authorization": `Bearer ${token}` }
    );
    if (legacyCookie) {
      variants.push(
        { ...baseHeaders, "Cookie": legacyCookie, [mxHeader]: token },
        { ...baseHeaders, "Cookie": legacyCookie, "TokenCode": token }
      );
    }
  }

  let last = null;
  for (let i = 0; i < variants.length; i++) {
    try {
      const data = await fetchJson(origin + `/services/Stock.svc/Web/${method}`, {
        method: "POST",
        headers: variants[i],
        body: JSON.stringify(body)
      }, 0);
      if (method==="ArticleLoad" && !data && !legacyPost._reported) { legacyPost._reported=true; console.warn("LEGACY_ARTICLELOAD_DIAG",JSON.stringify({variant:i,variantCount:variants.length,hasLegacyCode:!!legacyCode,hasCookie:!!legacyCookie,resultKind:data===null?"null":typeof data,clientPresent:!!modern.client})); }
      if (data !== null && data !== undefined && data !== "") return { data, authVariant: i, legacyToken: Boolean(legacyCode) };
      last = { data, authVariant: i, legacyToken: Boolean(legacyCode) };
    } catch (e) {
      last = { error: e, authVariant: i, legacyToken: Boolean(legacyCode) };
    }
  }
  if (last?.error) throw last.error;
  return last || { data: null, authVariant: -1, legacyToken: Boolean(legacyCode) };
}

async function legacyArticleLoad(articleId) {
  // Browser sends both article and articleId for ArticleLoad.
  const r = await legacyPost("ArticleLoad", { articleId, article: { Id: articleId } });
  const raw = r?.data ?? null;
  if (!raw) return null;
  const obj = raw.ArticleLoadResult ?? raw.articleLoadResult ?? raw.d?.ArticleLoadResult ?? raw.d ?? raw;
  return obj;
}

function articleBarcodes(a) {
  // Provecta can represent alternate barcodes as strings, ArticleBarcode
  // objects ({ Value }), or WCF arrays ({ ArticleBarcode: [...] }).
  const raw = a?.ArticleBarcodes ?? a?.articleBarcodes ?? a?.AdditionalBarcodes ?? a?.additionalBarcodes ?? [];
  const out = [];
  const visit = (x, depth = 0) => {
    if (x == null || depth > 5) return;
    if (Array.isArray(x)) { for (const v of x) visit(v, depth + 1); return; }
    if (typeof x === "string" || typeof x === "number") {
      const value = String(x).trim();
      if (value) out.push(value);
      return;
    }
    if (typeof x === "object") {
      if ("Value" in x || "value" in x) visit(x.Value ?? x.value, depth + 1);
      else for (const key of ["ArticleBarcode", "articleBarcode", "items", "Items", "Values"]) {
        if (key in x) visit(x[key], depth + 1);
      }
    }
  };
  visit(raw);
  return [...new Set(out)];
}

function findArticleWithBarcode(payload, barcode, depth = 0) {
  if (payload == null || depth > 8) return null;
  if (Array.isArray(payload)) {
    for (const item of payload) {
      const found = findArticleWithBarcode(item, barcode, depth + 1);
      if (found) return found;
    }
    return null;
  }
  if (typeof payload !== "object") return null;

  const primary = String(payload.Barcode ?? payload.barcode ?? "").trim();
  if (primary === barcode || articleBarcodes(payload).includes(barcode)) return payload;

  for (const value of Object.values(payload)) {
    const found = findArticleWithBarcode(value, barcode, depth + 1);
    if (found) return found;
  }
  return null;
}



function findBarcodeRecord(payload, barcode, depth = 0) {
  if (payload == null || depth > 10) return null;
  if (Array.isArray(payload)) {
    for (const x of payload) {
      const r = findBarcodeRecord(x, barcode, depth + 1);
      if (r) return r;
    }
    return null;
  }
  if (typeof payload !== "object") return null;
  for (const v of Object.values(payload)) {
    if ((typeof v === "string" || typeof v === "number") && String(v).trim() === barcode) return payload;
  }
  for (const v of Object.values(payload)) {
    if (v && typeof v === "object") {
      const r = findBarcodeRecord(v, barcode, depth + 1);
      if (r) return r;
    }
  }
  return null;
}

function articleIdFromBarcodeRecord(r) {
  if (!r || typeof r !== "object") return "";
  return idOf(r.Article ?? r.article ?? r.OwnerArticle ?? r.ownerArticle ?? r.ArticleIdentity ?? r.articleIdentity)
    || String(r.ArticleId ?? r.articleId ?? "").trim();
}


async function getArticleBarcodePredicateSchema() {
  try {
    const origin = new URL(BASE).origin;
    for (let i = 0; i <= 11; i++) {
      const body = await fetchJson(origin + "/services/Stock.svc?xsd=xsd" + i, {
        method: "GET",
        headers: { "Accept": "application/xml,text/xml,*/*" }
      }, 0);
      const x = typeof body === "string" ? body : JSON.stringify(body);
      const p = x.indexOf('name="ArticleBarcodePredicate"');
      if (p >= 0) return { xsd: i, excerpt: x.slice(Math.max(0, p - 1000), p + 6500) };
    }
  } catch (e) {
    return { error: String(e.message || e).slice(0, 300) };
  }
  return null;
}


async function getStringCriteriaSchema() {
  try {
    const origin = new URL(BASE).origin;
    const needle = 'name="CriteriaOfArrayOfstringuHEDJ7Dj"';
    for (let i = 0; i <= 11; i++) {
      const body = await fetchJson(origin + "/services/Stock.svc?xsd=xsd" + i, {
        method: "GET",
        headers: { "Accept": "application/xml,text/xml,*/*" }
      }, 0);
      const x = typeof body === "string" ? body : JSON.stringify(body);
      const p = x.indexOf(needle);
      if (p >= 0) return { xsd: i, excerpt: x.slice(Math.max(0, p - 1200), p + 6000) };
    }
  } catch (e) {
    return { error: String(e.message || e).slice(0, 300) };
  }
  return null;
}


async function getLegacyLoginSchema() {
  try {
    const origin = new URL(BASE).origin;
    const wsdl = await fetchJson(origin + "/services/Framework/Common.svc?wsdl", {
      method: "GET",
      headers: { "Accept": "application/xml,text/xml,*/*" }
    }, 0);
    const raw = typeof wsdl === "string" ? wsdl : JSON.stringify(wsdl);
    const locations = [...raw.matchAll(/schemaLocation="([^"]+)"/g)].map(m => m[1]);
    for (const loc of locations) {
      const url = new URL(loc, origin + "/services/Framework/Common.svc?wsdl").toString();
      const body = await fetchJson(url, { method:"GET", headers:{ "Accept":"application/xml,text/xml,*/*" } }, 0);
      const x = typeof body === "string" ? body : JSON.stringify(body);
      const p = x.indexOf('name="Login"');
      if (p >= 0) return { url, excerpt: x.slice(Math.max(0,p-1200),p+5500) };
    }
  } catch(e) { return { error:String(e.message||e).slice(0,300) }; }
  return null;
}


function safeShape(x, depth = 0) {
  if (x == null) return x;
  if (depth > 4) return typeof x;
  if (Array.isArray(x)) return { type:"array", length:x.length, first:x.length ? safeShape(x[0], depth+1) : null };
  if (typeof x !== "object") return typeof x === "string" ? { type:"string", length:x.length } : x;
  const out = {};
  for (const [k,v] of Object.entries(x)) out[k] = safeShape(v, depth+1);
  return out;
}

async function debugLegacyLoginShape() {
  try {
    const data = await legacyCommonCall("Login", { userCode: USERNAME, userPassword: PASSWORD });
    return safeShape(data);
  } catch (e) {
    return { error:String(e.message||e).slice(0,240), status:e.status||null };
  }
}

async function modernSearchAdditionalBarcode(barcode) {
  const diagnostics = [];

  const barcodeEndpoints = [
    ["/v1/stock/articleBarcode/select", {}],
    ["/v1/stock/articlebarcode/select", {}],
    ["/v1/stock/article-barcode/select", {}]
  ];

  for (const [path, params] of barcodeEndpoints) {
    try {
      const raw = await apiGet(path, params);
      const data = asArray(raw);
      const record = findBarcodeRecord(raw, barcode);
      const articleId = articleIdFromBarcodeRecord(record);
      diagnostics.push({ path, count: data.length, foundRecord: !!record, articleId });
      if (articleId) {
        const canonical = articleCache.byId.get(articleId);
        if (canonical) {
          return {
            article: { ...canonical, ArticleBarcodes: [...new Set([...articleBarcodes(canonical), barcode])] },
            hidden: false,
            diagnostics
          };
        }
        try {
          const loaded = await legacyArticleLoad(articleId);
          const hiddenArticle = findArticleWithBarcode(loaded, barcode) || loaded?.Article || loaded?.article || loaded;
          if (hiddenArticle && idOf(hiddenArticle)) {
            return {
              article: { ...hiddenArticle, ArticleBarcodes: [...new Set([...articleBarcodes(hiddenArticle), barcode])] },
              hidden: true,
              diagnostics
            };
          }
        } catch (e) {
          diagnostics.push({ method: "ArticleLoad", articleId, status: e.status || null, error: String(e.message || e).slice(0,180) });
        }
      }
    } catch (e) {
      diagnostics.push({ path, status: e.status || null, error: String(e.message || e).slice(0, 180) });
    }
  }

  const candidates = [
    { barcode },
    { barcodes: [barcode] },
    { articleBarcode: barcode },
    { articleBarcodes: [barcode] },
    { query: barcode },
    { search: barcode }
  ];

  for (const params of candidates) {
    try {
      const data = asArray(await apiGet("/v1/stock/article/select", params));
      diagnostics.push({ path: "/v1/stock/article/select", params: Object.keys(params), count: data.length });
      if (data.length > 0 && data.length < 100) {
        const exact = data.find(a =>
          String(a.Barcode ?? a.barcode ?? "").trim() === barcode ||
          articleBarcodes(a).includes(barcode)
        );
        if (exact) return { article: exact, diagnostics };
        if (data.length === 1) return { article: data[0], diagnostics };
      }
    } catch (e) {
      diagnostics.push({ path: "/v1/stock/article/select", params: Object.keys(params), status: e.status || null, error: String(e.message || e).slice(0, 180) });
    }
  }
  return { article: null, diagnostics };
}

async function legacySearchAdditionalBarcode(barcode) {
  // Restore the original 9 October lookup: ArticleSearch / ArticleLoad.
  // Retain the newer ArticleBarcodeSearch only as a fallback.
  const diagnostics = [];
  const attempts = [
    ["ArticleSearch", { article: { Barcode: barcode } }],
    ["ArticleSearch", { barcode }],
    ["ArticleSearch", { Barcode: barcode }],
    ["ArticleSearch", { text: barcode }],
    ["ArticleSearch", { search: barcode }],
    ["ArticleLoad", { article: { Barcode: barcode } }]
  ];
  for (const [method, body] of attempts) {
    try {
      const result = await legacyPost(method, body);
      const found = findArticleWithBarcode(result?.data, barcode);
      diagnostics.push({ method, keys:Object.keys(body), found:!!found });
      if (found) {
        const id = idOf(found);
        const canonical = id ? articleCache.byId.get(id) : null;
        return { article: canonical ? { ...canonical, ArticleBarcodes:[...new Set([...articleBarcodes(canonical),barcode])] } : found,
          hidden: !canonical, diagnostics };
      }
    } catch (e) {
      diagnostics.push({ method, status:e.status||null, error:String(e.message||e).slice(0,120) });
    }
  }
  for (const body of [
    { articleBarcodePredicate:{ Values:{ Value:[barcode] } } },
    { articleBarcodePredicate:{ ArticleBarcodes:{ Value:[{ Value:barcode }] } } }
  ]) {
    try {
      const result=await legacyPost("ArticleBarcodeSearch",body);
      const record=findBarcodeRecord(result?.data,barcode);
      const id=articleIdFromBarcodeRecord(record);
      if(id) {
        const canonical=articleCache.byId.get(id);
        if(canonical)return {article:{...canonical,ArticleBarcodes:[...new Set([...articleBarcodes(canonical),barcode])]},hidden:false,diagnostics};
      }
    } catch(e) { diagnostics.push({method:"ArticleBarcodeSearch",error:String(e.message||e).slice(0,120)}); }
  }
  return {article:null,diagnostics};
}

async function apiGet(path, params = {}, retryAuth = true) {
  const ids=[].concat(params.depotId||[]);
  if(SHARED_SYNC_KEY&&path==="/v1/resume/currentBalance"&&Object.keys(params).length===1&&ids.length===1&&SHARED_DEPOT_IDS.has(String(ids[0])))return readSharedBalance(String(ids[0]));
  let a = await login(false);
  const u = new URL(`${BASE}${path}`);
  for (const [key, value] of Object.entries(params || {})) {
    if (value === undefined || value === null || value === "") continue;
    if (Array.isArray(value)) value.forEach(v => u.searchParams.append(key, String(v)));
    else u.searchParams.set(key, String(value));
  }
  try {
    const balanceRequest = path === "/v1/resume/currentBalance";
    return await fetchJson(u.toString(), {
      method: "GET",
      timeoutMs: balanceRequest ? 90000 : 45000,
      headers: {
        "Accept": "application/json",
        "Authorization": `Bearer ${a.token}`,
        "Client": a.client
      }
    }, balanceRequest ? 0 : 1);
  } catch (e) {
    if (retryAuth && (e.status === 401 || e.status === 403)) {
      authCache = { token: "", client: "", expiresAt: 0 };
      a = await login(true);
      return apiGet(path, params, false);
    }
    throw e;
  }
}

function asArray(data) {
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.content)) return data.content;
  if (Array.isArray(data?.items)) return data.items;
  if (Array.isArray(data?.data)) return data.data;
  return [];
}

function idOf(x) {
  if (x == null) return "";
  if (typeof x === "string" || typeof x === "number") return String(x);
  return String(x.Id ?? x.id ?? x.ArticleId ?? x.articleId ?? x.DocumentId ?? x.documentId ?? "");
}
function nameOf(x) {
  if (x == null) return "";
  if (typeof x === "string") return x;
  return x.Name ?? x.name ?? x.Code ?? x.code ?? "";
}

async function getBranches(force = false) {
  if (!force && Date.now() - branchCache.at < 30 * 60 * 1000 && branchCache.items.length) return branchCache.items;
  const items = asArray(await apiGet("/v1/framework/owner/branch/select"));
  branchCache = { at: Date.now(), items };
  return items;
}
async function getDepots(force = false) {
  if (!force && Date.now() - depotCache.at < 30 * 60 * 1000 && depotCache.items.length) return depotCache.items;
  const items = asArray(await apiGet("/v1/stock/depot/select"));
  depotCache = { at: Date.now(), items };
  return items;
}
// Progressive, rate-limited index of alternate Provecta barcodes.
// ArticleLoad (by article Id) contains ArticleBarcodes, unlike /article/select.
const alternateIndex = new Map();
const alternateLoaded = new Map(); // article id -> last successful fetch timestamp
let alternateCursor = 0;
let alternateIndexRunning = false;
let alternateErrors = 0;
let alternatePasses = 0;
let alternateLastCompleted = null;
let bulkBarcodeState={running:false,complete:false,lastSuccessAt:null,count:0,lastError:null};
const bulkArticleBarcodes=new Map();
const bulkBarcodeOwners=new Map();
const alternateByArticle=new Map();
const provectaWebRead=createProvectaWebRead({origin:new URL(BASE).origin,username:USERNAME,password:PASSWORD,getClient:async()=>(await login(false)).client,readJson:fetchJson});
function getIndexedBarcodes(id){return [...new Set([...(bulkArticleBarcodes.get(id)||[]),...(bulkBarcodeState.complete?[]:alternateByArticle.get(id)||[])])]}
function getBulkBarcodeStatus(){return {...bulkBarcodeState}}
function getBulkBarcodeRecords(){return [...bulkArticleBarcodes].flatMap(([product,codes])=>codes.map(barcode=>({product,barcode})))}
function startBulkBarcodeSync(){
 if(bulkBarcodeState.running)return;bulkBarcodeState.running=true;
 (async()=>{
  try{
   const all=[],seen=new Set();let total=null,complete=false;
   for(let page=1;page<=1000;page++){
    const unwrap=raw=>raw?.ArticleBarcodeSearchResult??raw?.d?.ArticleBarcodeSearchResult??raw?.d??raw;
    const list=payload=>Array.isArray(payload)?payload:Array.isArray(payload?.Entities)?payload.Entities:payload?.Entities?.ArticleBarcode;
    const client=(await login(false)).client;
    const payload=unwrap(await provectaWebRead('ArticleBarcodeSearch',{articleBarcodePredicate:{Pager:{Number:page,Size:1000},ArticlePredicate:{OrganisationPredicate:{Organisations:{Value:[{Id:client}]}}}}}));
    const entities=list(payload);
    if(!Array.isArray(entities))throw Error('Provecta did not return the additional-barcode list');
    const reported=payload?.Pager?.Count;total=reported===null||reported===undefined?null:Number(reported);
    let added=0;for(const row of entities){const id=idOf(row.Article??row.article),code=String(row.Value??row.value??'').trim();if(!id||!code)throw Error('Incomplete additional-barcode record');const key=id+'|'+code;if(!seen.has(key)){seen.add(key);all.push({id,code});added++}}
    if(Number.isSafeInteger(total)&&total>=0&&all.length===total){complete=true;break}
    if(!added||!entities.length||total===null)break;
   }
   const next=new Map();for(const {id,code}of all){if(!next.has(id))next.set(id,[]);next.get(id).push(code)}
   if(complete)bulkArticleBarcodes.clear();for(const [id,codes]of next)bulkArticleBarcodes.set(id,[...new Set([...(complete?[]:bulkArticleBarcodes.get(id)||[]),...codes])]);
   if(complete)bulkBarcodeOwners.clear();for(const {id,code}of all)if(!bulkBarcodeOwners.has(code))bulkBarcodeOwners.set(code,id);
   bulkBarcodeState={running:true,complete,lastSuccessAt:new Date().toISOString(),count:all.length,total,lastError:complete?null:'The upstream response does not confirm that every page was returned'};
   console.info('STOCK_BULK_BARCODES '+JSON.stringify({complete,count:all.length,total}));
  }catch(e){bulkBarcodeState.lastError=String(e.message||e).slice(0,200);bulkBarcodeState.complete=false}
 })().finally(()=>{bulkBarcodeState.running=false});
}
function indexLoadedBarcodes(payload, canonicalId, depth = 0) {
  if (payload == null || depth > 10) return 0;
  if (Array.isArray(payload)) return payload.reduce((n,x)=>n+indexLoadedBarcodes(x,canonicalId,depth+1),0);
  if (typeof payload !== "object") return 0;
  let n=0;
  if (payload.ArticleBarcodes || payload.articleBarcodes) {
    for (const bc of articleBarcodes(payload)) {
      const owner=alternateIndex.get(bc);
      if (!owner) {alternateIndex.set(bc,canonicalId);if(!alternateByArticle.has(canonicalId))alternateByArticle.set(canonicalId,new Set());alternateByArticle.get(canonicalId).add(bc);n++;}
      else if(owner!==canonicalId) console.warn("ALT_BARCODE_COLLISION",bc,owner,canonicalId);
    }
  }
  for (const [key,value] of Object.entries(payload)) {
    if (key==="ArticleBarcodes"||key==="articleBarcodes") continue;
    if (value && typeof value==="object") n+=indexLoadedBarcodes(value,canonicalId,depth+1);
  }
  return n;
}
async function loadAlternateForArticle(a) {
  const id=idOf(a);
  if(!id)return false;
  const last=alternateLoaded.get(id)||0;
  if(Date.now()-last<6*60*60*1000)return true;
  const data=await legacyArticleLoad(id);
  if(data && typeof data==="object") {
    indexLoadedBarcodes(data,id);
    alternateLoaded.set(id,Date.now());
    return true;
  }
  if(alternateLoaded.size===0 && alternateCursor<12) console.warn("ALT_BARCODE_EMPTY_ARTICLELOAD",id,JSON.stringify(safeShape(data)).slice(0,900));
  return false;
}
function getAlternateIndexStatus() {
  return { running:alternateIndexRunning, scanned:alternateLoaded.size,
    total:articleCache.items.length, codes:alternateIndex.size,
    cursor:alternateCursor, errors:alternateErrors, passes:alternatePasses,
    lastCompleted:alternateLastCompleted };
}
function startAlternateIndexing() {
  if(alternateIndexRunning)return;
  alternateIndexRunning=true;
  (async()=>{
    const articles=await getArticles(false);
    let failed=0;
    const start=alternateCursor;
    for(let i=0;i<articles.length;i++) {
      const a=articles[(start+i)%articles.length];
      try {
        if(!await loadAlternateForArticle(a)) failed++;
        // Stop instead of making thousands of useless requests when the
        // upstream ArticleLoad endpoint returns no article data.
        if(i>=9 && alternateLoaded.size===0) {
          console.error("ALT_BARCODE_SYNC_PAUSED_EMPTY_RESPONSES",JSON.stringify(getAlternateIndexStatus()));
          break;
        }
      } catch(e) {
        failed++;
        alternateErrors++;
        if(alternateErrors<=10||alternateErrors%500===0)
          console.warn("ALT_BARCODE_INDEX_ERROR",idOf(a),String(e.message||e).slice(0,100));
      }
      if(i%50===0) {
        alternateCursor=(start+i+1)%articles.length;
        console.log("ALT_BARCODE_PROGRESS",JSON.stringify(getAlternateIndexStatus()));
      }
      await sleep(120);
    }
    alternateCursor=0;
    alternatePasses++;
    alternateLastCompleted=new Date().toISOString();
    console.log("ALT_BARCODE_INDEX_COMPLETE",JSON.stringify({...getAlternateIndexStatus(),failed}));
  })().catch(e=>console.warn("ALT_BARCODE_INDEX_FAILED",String(e.message||e))).finally(()=>{
    alternateIndexRunning=false;
  });
}
function findIndexedAlternate(barcode) {
  const code=String(barcode).trim();
  const id=bulkBarcodeOwners.get(code)||(bulkBarcodeState.complete?null:alternateIndex.get(code));
  return id ? articleCache.byId.get(id)||null : null;
}

async function getArticles(force = false) {
  if (!force && Date.now() - articleCache.at < 30 * 60 * 1000 && articleCache.items.length) return articleCache.items;
  const items = asArray(await apiGet("/v1/stock/article/select"));
  const byId = new Map();
  const byBarcode = new Map();
  for (const a of items) {
    const id = idOf(a);
    const bc = String(a.Barcode ?? a.barcode ?? "").trim();
    if (id) byId.set(id, a);
    if (bc) byBarcode.set(bc, a);
  }
  articleCache = { at: Date.now(), items, byId, byBarcode };
  setImmediate(startAlternateIndexing);
  if (process.env.DEBUG_ARTICLE_SCHEMA === "1") { const sample = items.find(a => /OLLIN/i.test(String(a.Name ?? a.name ?? ""))) || items[0]; console.log("ARTICLE_SCHEMA_SAMPLE", JSON.stringify(sample)); }
  return items;
}

async function refreshStockCache(force = false) {
  if (stockCache.refreshing) return;
  if (!force && stockCache.ready && Date.now() - stockCache.at < (SHARED_SYNC_KEY?90000:2*60*1000)) return;
  stockCache.refreshing = true;
  try {
    const allowed = new Set(["PUDRA ORHEI","PUDRA GLODENI","PUDRA BALTI","PUDRA BALTI PINK","DEPOZIT RISCANI"]);
    const depots = (await getDepots(false)).map(simpleDepot).filter(d => d.id && allowed.has(String(d.name||"").toUpperCase().trim()));
    if (!depots.length) throw Error("No PUDRA depots returned by Provecta");
    const errors = [];
    const telegramEnabled = !!process.env.PUDRA_TELEGRAM_DATABASE_URL;
    const telegramTimes = telegramEnabled ? stockCache.telegramTimes : new Map();
    // Keep successful depot reads across retry rounds rather than repeatedly
    // consuming the limited API quota on already verified depots.
    const pending = (telegramEnabled ? depots.filter(d=>!telegramTimes.has(d.id)||Date.now()-telegramTimes.get(d.id).end>(SHARED_SYNC_KEY?90000:180000)) : depots).sort((a,b)=>a.id===WAREHOUSE_ID?-1:b.id===WAREHOUSE_ID?1:0);
    // Fewer simultaneous heavy balance queries protect the upstream API.
    // Commit each depot as soon as it succeeds; another depot must not block it.
    for (let offset = 0; offset < pending.length; offset += 2) {
      const batch = pending.slice(offset, offset + 2);
      await Promise.all(batch.map(async d => {
        const started = Date.now();
        try {
          const raw = await apiGet("/v1/resume/currentBalance", {depotId:[d.id]});
          if (raw == null) throw Error("Empty stock response");
          const rows = asArray(raw);
          if (!Array.isArray(rows) || rows.length === 0) throw Error("No stock records");
          const parsed = [];
          for (const row of rows) {
            const id = idOf(row.Article??row.article??row.ArticleId??row.articleId);
            const q = Number(row.BalanceQuantitySum??row.balanceQuantitySum);
            if (id && Number.isFinite(q)) parsed.push({id,quantity:q});
          }
          if (!parsed.length) throw Error("No valid stock records");
          telegramTimes.set(d.id,{start:Number(raw.sourceStartedAt)||started,end:Number(raw.sourceUpdatedAt)||Date.now()});
          for (const [id,xs] of stockCache.byArticle) {
            const kept = xs.filter(z=>z.id!==d.id);
            if (kept.length) stockCache.byArticle.set(id,kept);
            else stockCache.byArticle.delete(id);
          }
          for (const row of parsed) {
            if (!stockCache.byArticle.has(row.id)) stockCache.byArticle.set(row.id,[]);
            stockCache.byArticle.get(row.id).push({id:d.id,name:d.name,quantity:row.quantity});
          }
          stockCache.readyDepots.add(d.id);
          console.log("Stock depot ready:", d.name, "records", parsed.length, "in", Date.now()-started, "ms");
        } catch (e) {
          errors.push(d.name+": "+String(e?.message||e));
          console.warn("Stock depot failed:", d.name, "after", Date.now()-started, "ms");
        }
      }));
    }
    stockCache.ready = depots.every(d=>stockCache.readyDepots.has(d.id));
    stockCache.lastErrors=errors;
    if (!errors.length && stockCache.ready) {
      stockCache.at=telegramTimes.size===depots.length?Math.min(...Array.from(telegramTimes.values(),v=>v.end)):Date.now();
      stockCache.lastSuccessAt=stockCache.at;
      if(process.env.PUDRA_TELEGRAM_TOKEN && telegramTimes.size===depots.length){
        const locations=depots.map(d=>({id:d.id,name:String(d.name).toUpperCase().trim(),...telegramTimes.get(d.id),qty:Object.create(null)}));
        const byDepot=new Map(locations.map(d=>[d.id,d]));
        for(const [article,rows] of stockCache.byArticle)for(const row of rows){const loc=byDepot.get(row.id);if(loc)loc.qty[article]=row.quantity;}
        if(Date.now()-stockCache.at<=180000)stockCache.telegramSnapshot={at:stockCache.at,depots:locations};
        if(telegramEnabled)stockCache.telegramTimes=new Map();
      }
      console.log("Stock cache verified:",stockCache.byArticle.size,"products in",depots.length,"depots");
    } else {
      console.error("Stock cache incomplete:",errors.join("; "));
    }
  } catch(e) {
    stockCache.ready = false;
    stockCache.lastErrors = [String(e?.message||e)];
    console.error("Stock cache refresh failed",e?.message||e);
  } finally {stockCache.refreshing=false;}
}

function getCachedStocks(articleId) {
  const depots = depotCache.items.map(simpleDepot).filter(d => d.id);
  if (!depots.length) return null;
  const found = new Map((stockCache.byArticle.get(articleId) || []).map(x => [x.id, x]));
  return depots.map(d => {
    const x = found.get(d.id);
    if (x) return { ...x, loading: false };
    const depotReady = stockCache.readyDepots?.has?.(d.id);
    return { id: d.id, name: d.name, quantity: depotReady ? 0 : null, loading: !depotReady };
  });
}

function getStockCacheState() {
  return { ready: stockCache.ready, refreshing: stockCache.refreshing, at: stockCache.at, lastSuccessAt:stockCache.lastSuccessAt||0, errors:stockCache.lastErrors||[], readyDepots: stockCache.readyDepots?.size || 0 };
}

function normalizeDateTime(s, end = false) {
  if (!s) return undefined;
  return s;
}

async function getDocuments(dateFrom, dateTo, extra = {}) {
  const params = {
    documentApprovedOnDateFrom: normalizeDateTime(dateFrom, false),
    documentApprovedOnDateTo: normalizeDateTime(dateTo || dateFrom, true),
    ...extra
  };
  return asArray(await apiGet("/v1/stock/document/select", params));
}
async function getLots(dateFrom, dateTo, extra = {}) {
  const params = {
    documentApprovedOnDateFrom: normalizeDateTime(dateFrom, false),
    documentApprovedOnDateTo: normalizeDateTime(dateTo || dateFrom, true),
    ...extra
  };
  return asArray(await apiGet("/v1/stock/lot/select", params));
}

function simpleBranch(b) { return { id: idOf(b), code: b.Code ?? b.code ?? "", name: b.Name ?? b.name ?? "" }; }
function simpleDepot(d) { return { id: idOf(d), code: d.Code ?? d.code ?? "", name: d.Name ?? d.name ?? "", branch: d.Branch ?? d.branch ?? null }; }
function articlePhoto(a) {
  const shopPhoto=stockShopPhoto(idOf(a));if(shopPhoto)return shopPhoto;
  const candidates = [
    a.PhotoUrl, a.photoUrl, a.ImageUrl, a.imageUrl,
    a.Photo, a.photo, a.Image, a.image, a.Picture, a.picture,
    a.ThumbnailUrl, a.thumbnailUrl
  ];
  for (const v of candidates) {
    if (typeof v === "string" && /^https?:\/\//i.test(v.trim())) return v.trim();
    if (v && typeof v === "object") {
      const u = v.Url ?? v.url ?? v.Href ?? v.href ?? "";
      if (typeof u === "string" && /^https?:\/\//i.test(u.trim())) return u.trim();
    }
  }
  return "";
}
function simpleArticle(a) { return { id: idOf(a), barcode: a.Barcode ?? a.barcode ?? "", additionalBarcodes: articleBarcodes(a), code: a.Code ?? a.code ?? "", name: a.Name ?? a.name ?? "", price: a.Price ?? a.price ?? null, reserve: a.Reserve ?? a.reserve ?? null, photo: articlePhoto(a), additionalPhotos:stockShopGallery(idOf(a)) }; }

function docOperation(d) { return d.DocumentOperationType ?? d.documentOperationType ?? ""; }
function docId(d) { return idOf(d.Id ?? d.id ?? d); }
function lotDocId(l) { return idOf(l.Document ?? l.document ?? l.DocumentId ?? l.documentId); }
function lotArticleId(l) { return idOf(l.Article ?? l.article ?? l.ArticleId ?? l.articleId); }
function lotQty(l) { return Number(l.Quantity ?? l.quantity ?? l.BalanceQuantity ?? l.balanceQuantity ?? 0) || 0; }
function lotPrice(l) {
  const vals = [l.CreditPrice, l.creditPrice, l.DebitPrice, l.debitPrice, l.Price, l.price];
  for (const v of vals) { const n = Number(v); if (Number.isFinite(n) && n !== 0) return n; }
  return 0;
}
function docDepotId(d) {
  return idOf(d.CreditDepot ?? d.creditDepot ?? d.DebitDepot ?? d.debitDepot ?? "");
}

async function salesRows(dateFrom, dateTo, depotIds = []) {
  await getArticles(false);
  const [docs, lots] = await Promise.all([getDocuments(dateFrom, dateTo), getLots(dateFrom, dateTo)]);
  let saleDocs = docs.filter(d => String(docOperation(d)).toLowerCase() === String(SALE_OPERATION).toLowerCase());
  if (depotIds?.length) {
    const set = new Set(depotIds.map(String));
    saleDocs = saleDocs.filter(d => set.has(docDepotId(d)) || set.has(idOf(d.CreditDepot)) || set.has(idOf(d.DebitDepot)));
  }
  const ids = new Set(saleDocs.map(docId));
  const rows = [];
  for (const l of lots) {
    if (!ids.has(lotDocId(l))) continue;
    const aid = lotArticleId(l);
    const a = articleCache.byId.get(aid) || (l.Article && typeof l.Article === "object" ? l.Article : {});
    const qty = Math.abs(lotQty(l));
    if (!qty) continue;
    const price = lotPrice(l) || Number(a?.Price || 0) || 0;
    rows.push({
      documentId: lotDocId(l), articleId: aid, barcode: a?.Barcode ?? a?.barcode ?? "",
      code: a?.Code ?? a?.code ?? "", name: a?.Name ?? a?.name ?? nameOf(l.Article),
      quantity: qty, price, amount: qty * price
    });
  }
  return { documents: saleDocs, rows, allDocumentOperations: [...new Set(docs.map(docOperation).filter(Boolean))] };
}

function aggregateSales(rows) {
  const m = new Map();
  for (const r of rows) {
    const k = r.articleId || r.barcode || r.name;
    const x = m.get(k) || { articleId: r.articleId, barcode: r.barcode, code: r.code, name: r.name, quantity: 0, amount: 0 };
    x.quantity += r.quantity;
    x.amount += r.amount;
    m.set(k, x);
  }
  return [...m.values()];
}

function jsonReply(data) {
  return { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data };
}

function createMcpServer() {
  const mcp = new McpServer(
    { name: "PUDRA Provecta", version: "1.0.0" },
    { instructions: "Read-only access to FAMILYTURCOMPANY / PUDRA data in Provecta. Never claim a transfer, receipt, order or other Provecta document was created: the external Provecta API is read-only. For sales, use top_selling_products/sales_summary; if results look implausible, use recent_documents to calibrate operation types before answering." }
  );

  mcp.registerTool("connection_status", {
    title: "Provecta connection status",
    description: "Verify Provecta credentials and return the selected client plus branch/depot counts.",
    inputSchema: { groupAudit: z.boolean().optional(), groupAuditOffset: z.number().int().min(0).optional(), groupAuditRefresh: z.boolean().optional() },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true }
  }, async ({groupAudit = false, groupAuditOffset = 0, groupAuditRefresh = false}) => {
    if(groupAudit)return jsonReply({groupAudit:controlExtras.groupAudit(groupAuditOffset,groupAuditRefresh)});
    const a = await login(true);
    const [branches, depots] = await Promise.all([getBranches(true), getDepots(true)]);
    let schema = null;
    try {
      const docs = await fetchJson(`${BASE}/v2/api-docs`, { method: "GET", headers: { "Accept": "application/json" } }, 0);
      const keys = Object.keys(docs?.paths || {}).filter(k => {
        const x = k.toLowerCase();
        return x.includes("barcode") || x.includes("code") || x.includes("identifier") || x.includes("scan") || x.includes("article");
      });
      const defs = docs?.definitions || {};
      const defKeys = Object.keys(defs).filter(k => k.toLowerCase().includes("article") || k.toLowerCase().includes("barcode"));
      schema = {
        paths: Object.fromEntries(keys.map(k => [k, docs.paths[k]])),
        definitions: Object.fromEntries(defKeys.map(k => [k, defs[k]]))
      };
    } catch {}
    let legacyTest = null;
    try { legacyTest = await legacyArticleLoad("10237072-ca4a-f111-8cc5-9c6b0045fe69"); } catch (e) { legacyTest = { error: e.message, status: e.status || null }; }
    const legacyWsdl = await fetchLegacyStockWsdlSnippet();
    return jsonReply({ ok: true, client: a.client, branches: branches.map(simpleBranch), depots: depots.map(simpleDepot), schema, legacyTest, legacyWsdl });
  });

  mcp.registerTool("list_branches", {
    title: "List PUDRA branches",
    description: "Return all Provecta branches for the connected FAMILYTURCOMPANY client.",
    inputSchema: { refresh: z.boolean().optional() },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true }
  }, async ({ refresh }) => jsonReply({ branches: (await getBranches(Boolean(refresh))).map(simpleBranch) }));

  mcp.registerTool("list_depots", {
    title: "List Provecta depots",
    description: "Return all depots/warehouses in Provecta.",
    inputSchema: { refresh: z.boolean().optional() },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true }
  }, async ({ refresh }) => jsonReply({ depots: (await getDepots(Boolean(refresh))).map(simpleDepot) }));

  mcp.registerTool("find_products", {
    title: "Find products",
    description: "Search Provecta product catalog by name, barcode or code.",
    inputSchema: { query: z.string().min(1), limit: z.number().int().min(1).max(100).optional() },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true }
  }, async ({ query, limit = 30 }) => {
    const q = query.toLowerCase();
    const articles = await getArticles(false);
    if (query === "__LATEST__") {
      const latest = [...articles]
        .filter(a => a.CreatedOn ?? a.createdOn)
        .sort((a,b) => new Date(b.CreatedOn ?? b.createdOn).getTime() - new Date(a.CreatedOn ?? a.createdOn).getTime())
        .slice(0, limit)
        .map(a => ({ ...simpleArticle(a), createdOn: a.CreatedOn ?? a.createdOn ?? null, updatedOn: a.UpdatedOn ?? a.updatedOn ?? null }));
      return jsonReply({ query, count: latest.length, products: latest });
    }
    let matchedRaw = articles.filter(a => [a.Name, a.name, a.Barcode, a.barcode, a.Code, a.code].some(v => String(v || "").toLowerCase().includes(q)));

    // Provecta articles may contain additional/alternate barcodes in nested fields.
    // For a scanned numeric barcode not found in the primary Barcode field, search
    // the complete raw article payload so alternate barcodes resolve too.
    let matchedByAlternateBarcode = false;
    let alternateBarcodeDiagnostics = null;
    if (/^\d{8,14}$/.test(query) && matchedRaw.length === 0) {
      matchedRaw = articles.filter(a => articleBarcodes(a).includes(query) || JSON.stringify(a).includes(query));
      matchedByAlternateBarcode = matchedRaw.length > 0;

      if (matchedRaw.length === 0) {
        const modern = await modernSearchAdditionalBarcode(query);
        alternateBarcodeDiagnostics = [{ source: "modern", diagnostics: modern.diagnostics }];
        if (modern.article) {
          matchedRaw = [modern.article];
          matchedByAlternateBarcode = true;
        } else {
          const legacy = await legacySearchAdditionalBarcode(query);
          const predicateSchema = legacy.article ? null : await getArticleBarcodePredicateSchema();
          const stringCriteriaSchema = legacy.article ? null : await getStringCriteriaSchema();
          const loginSchema = legacy.article ? null : await getLegacyLoginSchema();
          const loginShape = legacy.article ? null : await debugLegacyLoginShape();
          alternateBarcodeDiagnostics.push({ source: "legacy", diagnostics: legacy.diagnostics, predicateSchema, stringCriteriaSchema, loginSchema, loginShape });
          if (legacy.article) {
            const legacyId = idOf(legacy.article);
            const canonical = legacyId ? articleCache.byId.get(legacyId) : null;
            matchedRaw = [canonical ? { ...canonical, ArticleBarcodes: articleBarcodes(legacy.article) } : legacy.article];
            matchedByAlternateBarcode = true;
          }
        }
      }
    }

    const items = await enrichPhotos(matchedRaw.slice(0, limit).map(a => ({
      ...simpleArticle(a),
      matchedByAlternateBarcode
    })));

    if (/^\d{8,14}$/.test(query) && items.length === 1) {
      if (!stockCache.ready) {
        refreshStockCache(false).catch(() => {});
        const started = Date.now();
        while (!stockCache.ready && Date.now() - started < 2500) await sleep(100);
      } else if (Date.now() - stockCache.at > 5 * 60 * 1000) {
        refreshStockCache(false).catch(() => {});
      }

      const stocks = getCachedStocks(items[0].id);
      if (stocks) {
        const totalQuantity = stocks.reduce((sum, x) => sum + x.quantity, 0);
        return jsonReply({ query, count: 1, products: [{ ...items[0], stocks, totalQuantity, stockCacheAgeMs: Date.now() - stockCache.at }] });
      }
    }

    return jsonReply({
      query,
      count: items.length,
      products: items,
      ...(items.length === 0 && alternateBarcodeDiagnostics ? { alternateBarcodeDiagnostics } : {})
    });
  });

  mcp.registerTool("latest_products", {
    title: "Latest created products",
    description: "Return the most recently created Provecta products, sorted by CreatedOn descending.",
    inputSchema: { limit: z.number().int().min(1).max(100).optional() },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true }
  }, async ({ limit = 10 }) => {
    const articles = await getArticles(true);
    const items = [...articles]
      .map(a => ({
        ...simpleArticle(a),
        createdOn: a.CreatedOn ?? a.createdOn ?? null,
        updatedOn: a.UpdatedOn ?? a.updatedOn ?? null
      }))
      .filter(a => a.createdOn)
      .sort((a,b) => new Date(b.createdOn).getTime() - new Date(a.createdOn).getTime())
      .slice(0, limit);
    return jsonReply({ count: items.length, products: items });
  });

  mcp.registerTool("current_stock", {
    title: "Current stock",
    description: "Get current Provecta balances. Optionally filter by branch IDs and/or depot IDs.",
    inputSchema: { branchIds: z.array(z.string()).optional(), depotIds: z.array(z.string()).optional(), limit: z.number().int().min(1).max(20000).optional() },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true }
  }, async ({ branchIds = [], depotIds = [], limit = 10000 }) => {
    await Promise.all([getArticles(false), getDepots(false)]);
    if (!stockCache.ready || Date.now() - stockCache.at > 5 * 60 * 1000) {
      await refreshStockCache(true);
    }

    const allDepots = depotCache.items.map(simpleDepot).filter(d => d.id);
    const depotSet = new Set((depotIds || []).map(String));
    const branchSet = new Set((branchIds || []).map(String));
    const selectedDepots = allDepots.filter(d => {
      if (depotSet.size && !depotSet.has(String(d.id))) return false;
      const bid = idOf(d.branch);
      if (branchSet.size && !branchSet.has(String(bid))) return false;
      return true;
    });
    const selectedIds = new Set(selectedDepots.map(d => String(d.id)));

    const items = [];
    // Explicitly selected depots outside the shop cache must be read from
    // Provecta, rather than being misreported as an empty stock balance.
    const directDepots = [];
    if (depotSet.size || branchSet.size) {
      for (const d of selectedDepots.filter(d => !stockCache.readyDepots.has(d.id))) {
        const raw = await apiGet('/v1/resume/currentBalance', {depotId:[d.id]});
        if (raw == null) throw Error('No stock response for '+d.name);
        for (const row of asArray(raw)) {
          const aid=idOf(row.Article??row.article??row.ArticleId??row.articleId);
          const quantity=Number(row.BalanceQuantitySum??row.balanceQuantitySum);
          if (!aid || !Number.isFinite(quantity)) throw Error('Invalid stock row for '+d.name);
          const a=articleCache.byId.get(aid)||{};
          if(items.length<limit)items.push({Article:{Id:aid},Depot:{Id:d.id,Name:d.name},BalanceQuantitySum:quantity,ArticleInfo:simpleArticle(a)});
        }
        directDepots.push(d.id);
      }
    }
    outer:
    for (const [aid, xs] of stockCache.byArticle.entries()) {
      const a = articleCache.byId.get(aid) || {};
      for (const x of xs) {
        if (!selectedIds.has(String(x.id))) continue;
        if (items.length >= limit) break outer;
        items.push({
          Article: { Id: aid },
          Depot: { Id: x.id, Name: x.name },
          BalanceQuantitySum: Number(x.quantity) || 0,
          ArticleInfo: {
            id: aid,
            barcode: a.Barcode ?? a.barcode ?? "",
            code: a.Code ?? a.code ?? "",
            name: a.Name ?? a.name ?? "",
            price: a.Price ?? a.price ?? null,
            group: a.Group?.Name ?? a.group?.name ?? a.Group ?? a.group ?? ""
          }
        });
        if (items.length >= limit) break outer;
      }
    }

    return jsonReply({
      directDepots,
      count: items.length,
      totalReturnedByProvecta: items.length,
      items,
      source: directDepots.length ? "pudra-stock-cache+provecta-live" : "pudra-stock-cache",
      stockCacheAgeMs: Date.now() - stockCache.at,
      readyDepots: stockCache.readyDepots?.size || 0,
      cacheStatus: getStockCacheState()
    });
  });

  mcp.registerTool("pending_documents", {
    title: "Pending Provecta documents",
    description: "Return unapproved Provecta documents, optionally filtered by depot and operation type.",
    inputSchema: {
      depotIds: z.array(z.string()).optional(),
      operationTypes: z.array(z.string()).optional(),
      limit: z.number().int().min(1).max(5000).optional()
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true }
  }, async ({ depotIds = [], operationTypes = [], limit = 1000 }) => {
    let docs = asArray(await apiGet("/v1/stock/document/select", {}));
    docs = docs.filter(d => !(d.ApprovedOn ?? d.approvedOn));
    if (depotIds.length) {
      const set = new Set(depotIds.map(String));
      docs = docs.filter(d => {
        const ids = [idOf(d.CreditDepot), idOf(d.DebitDepot), docDepotId(d)].filter(Boolean);
        return ids.some(x => set.has(String(x)));
      });
    }
    if (operationTypes.length) {
      const set = new Set(operationTypes.map(x => String(x).toLowerCase()));
      docs = docs.filter(d => set.has(String(docOperation(d)).toLowerCase()));
    }
    return jsonReply({ count: Math.min(docs.length, limit), total: docs.length, documents: docs.slice(0, limit) });
  });

  mcp.registerTool("pending_document_lots", {
    title: "Pending document lines",
    description: "Return Provecta lot lines for specific pending document IDs.",
    inputSchema: {
      documentIds: z.array(z.string()).min(1),
      limit: z.number().int().min(1).max(10000).optional()
    },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true }
  }, async ({ documentIds, limit = 10000 }) => {
    const lots = asArray(await apiGet("/v1/stock/lot/select", { documentId: documentIds }));
    const set = new Set(documentIds.map(String));
    const rows = lots.filter(l => set.has(String(lotDocId(l)))).slice(0, limit);
    return jsonReply({ count: rows.length, rows });
  });

  mcp.registerTool("recent_documents", {
    title: "Provecta documents for a period",
    description: "Read Provecta documents for a date range. Useful for diagnostics, sales calibration, receipts and transfers.",
    inputSchema: { dateFrom: z.string(), dateTo: z.string().optional(), operationTypes: z.array(z.string()).optional(), limit: z.number().int().min(1).max(5000).optional() },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true }
  }, async ({ dateFrom, dateTo, operationTypes = [], limit = 1000 }) => {
    if (dateFrom === "__SCHEMA__") {
      const sw = await fetchJson(`${BASE}/v2/api-docs`, { method: "GET", headers: { "Accept": "application/json" } }, 0);
      const hits = Object.fromEntries(Object.entries(sw?.paths || {}).filter(([k]) => k.includes("document/select") || k.includes("document")));
      return jsonReply({ paths: hits });
    }
    let docs = dateFrom === "__PENDING__"
      ? asArray(await apiGet("/v1/stock/document/select", { documentApprovedOnIsNull: true })).filter(d => !(d.ApprovedOn ?? d.approvedOn))
      : await getDocuments(dateFrom, dateTo || dateFrom);
    if (operationTypes.length) { const s = new Set(operationTypes.map(x => x.toLowerCase())); docs = docs.filter(d => s.has(String(docOperation(d)).toLowerCase())); }
    const ops = [...new Set(docs.map(docOperation).filter(Boolean))];
    return jsonReply({ count: Math.min(docs.length, limit), total: docs.length, operationTypes: ops, documents: docs.slice(0, limit) });
  });

  mcp.registerTool("sales_summary", {
    title: "Sales summary",
    description: "Summarize retail sales for a date range using the configured Provecta sale operation. Returns total units, estimated amount and detected document operation types for calibration.",
    inputSchema: { dateFrom: z.string(), dateTo: z.string().optional(), depotIds: z.array(z.string()).optional() },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true }
  }, async ({ dateFrom, dateTo, depotIds = [] }) => {
    const s = await salesRows(dateFrom, dateTo || dateFrom, depotIds);
    const totalUnits = s.rows.reduce((a, r) => a + r.quantity, 0);
    const estimatedAmount = s.rows.reduce((a, r) => a + r.amount, 0);
    return jsonReply({ saleOperation: SALE_OPERATION, saleDocuments: s.documents.length, lineCount: s.rows.length, totalUnits, estimatedAmount, allDocumentOperations: s.allDocumentOperations });
  });

  mcp.registerTool("top_selling_products", {
    title: "Top selling products",
    description: "Return top-selling products for a date range, ranked by quantity or estimated sales amount.",
    inputSchema: { dateFrom: z.string(), dateTo: z.string().optional(), depotIds: z.array(z.string()).optional(), rankBy: z.enum(["quantity", "amount"]).optional(), limit: z.number().int().min(1).max(200).optional() },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true }
  }, async ({ dateFrom, dateTo, depotIds = [], rankBy = "quantity", limit = 50 }) => {
    const s = await salesRows(dateFrom, dateTo || dateFrom, depotIds);
    const items = aggregateSales(s.rows).sort((a,b) => b[rankBy] - a[rankBy]).slice(0, limit);
    return jsonReply({ saleOperation: SALE_OPERATION, rankBy, count: items.length, products: items, saleDocuments: s.documents.length, allDocumentOperations: s.allDocumentOperations });
  });

  mcp.registerTool("debug_api_schema", {
    title: "Debug Provecta API schema",
    description: "Read Swagger parameter definitions for selected Provecta endpoints.",
    inputSchema: {},
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true }
  }, async () => {
    const docs = await fetchJson(`${BASE}/v2/api-docs`, { method: "GET", headers: { "Accept": "application/json" } }, 0);
    const pick = {};
    for (const p of ["/v1/stock/document/select", "/v1/stock/lot/select"]) {
      pick[p] = docs?.paths?.[p] || null;
    }
    return jsonReply({ paths: pick });
  });

  mcp.registerTool("raw_lots", {
    title: "Provecta lots for a period",
    description: "Read lot/document-line records for diagnostics or detailed analysis.",
    inputSchema: { dateFrom: z.string(), dateTo: z.string().optional(), documentIds: z.array(z.string()).optional(), articleIds: z.array(z.string()).optional(), limit: z.number().int().min(1).max(10000).optional() },
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true }
  }, async ({ dateFrom, dateTo, documentIds = [], articleIds = [], limit = 3000 }) => {
    let lots = [];
    if (dateFrom === "__PENDING__" && documentIds.length) {
      lots = asArray(await apiGet("/v1/stock/lot/select", { documentId: documentIds, lotArticleId: articleIds }));
    } else if (articleIds.length > 20 && documentIds.length === 0) {
      for (let i = 0; i < articleIds.length; i += 20) {
        const part = await getLots(dateFrom, dateTo || dateFrom, { lotArticleId: articleIds.slice(i, i + 20) });
        lots.push(...part);
      }
    } else {
      lots = await getLots(dateFrom, dateTo || dateFrom, { documentId: documentIds, lotArticleId: articleIds });
    }
    await getArticles(false);
    const enriched = lots.slice(0, limit).map(l => {
      const aid = lotArticleId(l);
      const a = articleCache.byId.get(aid) || {};
      return { ...l, ArticleInfo: simpleArticle(a) };
    });
    return jsonReply({ count: Math.min(lots.length, limit), total: lots.length, lots: enriched });
  });

  return mcp;
}

function publicBase(req) {
  if (PUBLIC_BASE_URL) return PUBLIC_BASE_URL;
  const proto = String(req.headers["x-forwarded-proto"] || "https").split(",")[0].trim();
  const host = String(req.headers["x-forwarded-host"] || req.headers.host || "localhost").split(",")[0].trim();
  return `${proto}://${host}`;
}

function b64url(input) {
  return Buffer.from(input).toString("base64url");
}
function fromB64url(input) {
  return Buffer.from(input, "base64url").toString("utf8");
}
function hmac(value) {
  if (!OAUTH_SIGNING_SECRET) throw new Error("OAUTH_SIGNING_SECRET is not configured");
  return crypto.createHmac("sha256", OAUTH_SIGNING_SECRET).update(value).digest("base64url");
}
function signObject(prefix, obj) {
  const payload = b64url(JSON.stringify(obj));
  const body = `${prefix}.${payload}`;
  return `${body}.${hmac(body)}`;
}
function verifyObject(token, prefix) {
  if (!token || typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== prefix) return null;
  const body = `${parts[0]}.${parts[1]}`;
  const expected = Buffer.from(hmac(body));
  const actual = Buffer.from(parts[2]);
  if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) return null;
  try {
    const obj = JSON.parse(fromB64url(parts[1]));
    if (obj.exp && Number(obj.exp) < Math.floor(Date.now() / 1000)) return null;
    return obj;
  } catch { return null; }
}
function sameSecret(a, b) {
  const aa = Buffer.from(String(a || ""));
  const bb = Buffer.from(String(b || ""));
  return aa.length === bb.length && aa.length > 0 && crypto.timingSafeEqual(aa, bb);
}
async function readBody(req, limit = 64 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error("Request body too large");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}
function sendJson(res, status, data, headers = {}) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", ...headers });
  res.end(JSON.stringify(data));
}
function oauthMetadata(req) {
  const base = publicBase(req);
  return {
    issuer: base,
    authorization_endpoint: `${base}/oauth/authorize`,
    token_endpoint: `${base}/oauth/token`,
    registration_endpoint: `${base}/oauth/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: [OAUTH_SCOPE],
    authorization_response_iss_parameter_supported: true
  };
}
function protectedResourceMetadata(req) {
  const base = publicBase(req);
  return {
    resource: `${base}${MCP_PATH}`,
    authorization_servers: [base],
    bearer_methods_supported: ["header"],
    scopes_supported: [OAUTH_SCOPE]
  };
}
function verifyClientId(clientId) {
  return verifyObject(clientId, "pudra_client");
}
function createAccessToken(resource, clientId, scope, lifetimeSec = 7 * 24 * 3600) {
  const now = Math.floor(Date.now() / 1000);
  return signObject("pudra_at", { typ: "access", aud: resource, client_id: clientId, scope, iat: now, exp: now + lifetimeSec, jti: crypto.randomUUID() });
}
function createRefreshToken(resource, clientId, scope, lifetimeSec = 180 * 24 * 3600) {
  const now = Math.floor(Date.now() / 1000);
  return signObject("pudra_rt", { typ: "refresh", aud: resource, client_id: clientId, scope, iat: now, exp: now + lifetimeSec, jti: crypto.randomUUID() });
}
function authorized(req) {
  return true;
}
function oauthChallenge(req) {
  const base = publicBase(req);
  return `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource", scope="${OAUTH_SCOPE}"`;
}

const enrichPhotos=createGalleryPhotos(provectaWebRead);
const stockApp = createStockApp({
  enrichPhotos,
  stockShopPhotoStatus,
  getArticles, getDepots, getCachedStocks, refreshStockCache, getStockCacheState,
  simpleDepot, simpleArticle, articleBarcodes, idOf, asArray, apiGet, salesRows,
  modernSearchAdditionalBarcode, legacySearchAdditionalBarcode, findIndexedAlternate, startAlternateIndexing, getAlternateIndexStatus, getBulkBarcodeStatus, startBulkBarcodeSync
});

const controlExtras=createControlExtras({webRead:provectaWebRead,salesRows,docDepotId,docId});
const controlSync=createControlSync({getArticles,getDepots,simpleArticle,simpleDepot,idOf,articleBarcodes,apiGet,asArray,getIndexedBarcodes,getAlternateIndexStatus,startBulkBarcodeSync,getBulkBarcodeStatus,getBulkBarcodeRecords});
const shopCatalog=createShopCatalog({getArticles,simpleArticle,idOf,asArray,apiGet,getCachedStocks,getStockCacheState,enrichPhotos});
const telegramAlerts=createTelegramAlerts({getSnapshot:()=>stockCache.telegramSnapshot,getDocuments,getLots,getArticle:id=>articleCache.byId.get(id),getArticlesCached:()=>articleCache.items,getCodes:id=>[...new Set([...getIndexedBarcodes(id),...articleBarcodes(articleCache.byId.get(id)||{})])],apiGet,asArray,publicBase:PUBLIC_BASE_URL||"https://pudra-provecta-mcp.onrender.com"});
const httpServer = createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);

  if (await telegramAlerts.handle(req,res,url)) return;
  if (await shopCatalog(req,res,url)) return;
  if (await controlExtras(req,res,url)) return;
  if (await controlSync(req,res,url)) return;

  if (await handleStockSafely(stockApp,req,res,url)) return;

  if (req.method === "GET" && url.pathname === "/") {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, service: "PUDRA Provecta MCP", mcp: MCP_PATH, oauth: true }));
    return;
  }

  if (req.method === "GET" && (url.pathname === "/.well-known/oauth-authorization-server" || url.pathname === "/.well-known/openid-configuration")) {
    sendJson(res, 200, oauthMetadata(req));
    return;
  }
  if (req.method === "GET" && (url.pathname === "/.well-known/oauth-protected-resource" || url.pathname === "/.well-known/oauth-protected-resource/mcp")) {
    sendJson(res, 200, protectedResourceMetadata(req));
    return;
  }

  if (req.method === "POST" && url.pathname === "/oauth/register") {
    try {
      const raw = await readBody(req);
      const body = raw ? JSON.parse(raw) : {};
      const redirects = Array.isArray(body.redirect_uris) ? body.redirect_uris.filter(x => typeof x === "string" && x.startsWith("https://")) : [];
      if (!redirects.length) return sendJson(res, 400, { error: "invalid_client_metadata", error_description: "redirect_uris required" });
      const now = Math.floor(Date.now() / 1000);
      const clientId = signObject("pudra_client", { redirect_uris: redirects, iat: now, exp: now + 365 * 24 * 3600 });
      sendJson(res, 201, {
        client_id: clientId,
        client_id_issued_at: now,
        redirect_uris: redirects,
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        client_name: body.client_name || "ChatGPT"
      });
    } catch (e) {
      sendJson(res, 400, { error: "invalid_client_metadata" });
    }
    return;
  }

  if ((req.method === "GET" || req.method === "POST") && url.pathname === "/oauth/authorize") {
    let params = url.searchParams;
    let submittedCode = "";
    if (req.method === "POST") {
      const raw = await readBody(req);
      const form = new URLSearchParams(raw);
      params = form;
      submittedCode = form.get("connect_code") || "";
    }
    const clientId = params.get("client_id") || "";
    const redirectUri = params.get("redirect_uri") || "";
    const responseType = params.get("response_type") || "";
    const state = params.get("state") || "";
    const challenge = params.get("code_challenge") || "";
    const challengeMethod = params.get("code_challenge_method") || "";
    const scope = params.get("scope") || OAUTH_SCOPE;
    const resource = params.get("resource") || `${publicBase(req)}${MCP_PATH}`;
    const client = verifyClientId(clientId);
    if (!client || !Array.isArray(client.redirect_uris) || !client.redirect_uris.includes(redirectUri) || responseType !== "code" || challengeMethod !== "S256" || !challenge) {
      res.writeHead(400, { "content-type": "text/plain; charset=utf-8" });
      res.end("Invalid OAuth request");
      return;
    }
    if (req.method === "POST") {
      if (!OAUTH_CONNECT_CODE || !sameSecret(submittedCode, OAUTH_CONNECT_CODE)) {
        res.writeHead(401, { "content-type": "text/html; charset=utf-8" });
        res.end("<h2>Incorrect connection code</h2><p>Return to ChatGPT and try connecting again.</p>");
        return;
      }
      const now = Math.floor(Date.now() / 1000);
      const nonce = crypto.randomUUID();
      const code = signObject("pudra_code", { client_id: clientId, redirect_uri: redirectUri, code_challenge: challenge, scope, resource, nonce, iat: now, exp: now + 180 });
      const dest = new URL(redirectUri);
      dest.searchParams.set("code", code);
      if (state) dest.searchParams.set("state", state);
      dest.searchParams.set("iss", publicBase(req));
      res.writeHead(302, { location: dest.toString(), "cache-control": "no-store" });
      res.end();
      return;
    }
    const hidden = [...params.entries()].map(([k,v]) => `<input type="hidden" name="${String(k).replace(/"/g,"&quot;")}" value="${String(v).replace(/"/g,"&quot;")}">`).join("");
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'" });
    res.end(`<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>Connect PUDRA</title><style>body{font-family:system-ui;max-width:520px;margin:60px auto;padding:20px}input,button{font-size:18px;padding:12px;width:100%;box-sizing:border-box;margin-top:12px}button{cursor:pointer}p{color:#555}</style></head><body><h1>Connect PUDRA</h1><p>Enter the one-time connection code for the private PUDRA Provecta connector.</p><form method="post" action="/oauth/authorize">${hidden}<input name="connect_code" type="password" autocomplete="one-time-code" required placeholder="Connection code"><button type="submit">Connect</button></form></body></html>`);
    return;
  }

  if (req.method === "POST" && url.pathname === "/oauth/token") {
    try {
      const raw = await readBody(req);
      const form = new URLSearchParams(raw);
      const grantType = form.get("grant_type") || "";
      const clientId = form.get("client_id") || "";
      const client = verifyClientId(clientId);
      if (!client) return sendJson(res, 400, { error: "invalid_client" });
      if (grantType === "authorization_code") {
        const code = verifyObject(form.get("code") || "", "pudra_code");
        const verifier = form.get("code_verifier") || "";
        const redirectUri = form.get("redirect_uri") || "";
        if (!code || code.client_id !== clientId || code.redirect_uri !== redirectUri || usedAuthorizationCodes.has(code.nonce)) return sendJson(res, 400, { error: "invalid_grant" });
        const computed = crypto.createHash("sha256").update(verifier).digest("base64url");
        if (!sameSecret(computed, code.code_challenge)) return sendJson(res, 400, { error: "invalid_grant" });
        usedAuthorizationCodes.add(code.nonce);
        const access = createAccessToken(code.resource, clientId, code.scope || OAUTH_SCOPE);
        const refresh = createRefreshToken(code.resource, clientId, code.scope || OAUTH_SCOPE);
        return sendJson(res, 200, { access_token: access, token_type: "Bearer", expires_in: 7 * 24 * 3600, refresh_token: refresh, scope: code.scope || OAUTH_SCOPE });
      }
      if (grantType === "refresh_token") {
        const rt = verifyObject(form.get("refresh_token") || "", "pudra_rt");
        if (!rt || rt.typ !== "refresh" || rt.client_id !== clientId) return sendJson(res, 400, { error: "invalid_grant" });
        const access = createAccessToken(rt.aud, clientId, rt.scope || OAUTH_SCOPE);
        const refresh = createRefreshToken(rt.aud, clientId, rt.scope || OAUTH_SCOPE);
        return sendJson(res, 200, { access_token: access, token_type: "Bearer", expires_in: 7 * 24 * 3600, refresh_token: refresh, scope: rt.scope || OAUTH_SCOPE });
      }
      return sendJson(res, 400, { error: "unsupported_grant_type" });
    } catch (e) {
      return sendJson(res, 400, { error: "invalid_request" });
    }
  }

  if (req.method === "OPTIONS" && url.pathname === MCP_PATH) {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "POST, GET, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "content-type, authorization, mcp-session-id",
      "Access-Control-Expose-Headers": "Mcp-Session-Id"
    });
    res.end();
    return;
  }
  if (url.pathname === MCP_PATH && ["POST", "GET", "DELETE"].includes(req.method || "")) {
    if (!authorized(req)) {
      res.writeHead(401, { "content-type": "application/json", "WWW-Authenticate": oauthChallenge(req) });
      res.end(JSON.stringify({ error: "Unauthorized" }));
      return;
    }
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id");
    const mcp = createMcpServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => { try { transport.close(); } catch {} try { mcp.close(); } catch {} });
    try {
      await mcp.connect(transport);
      await transport.handleRequest(req, res);
    } catch (e) {
      console.error("MCP error", e);
      if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
      if (!res.writableEnded) res.end(JSON.stringify({ error: "MCP request failed" }));
    }
    return;
  }
  res.writeHead(404).end("Not Found");
});

async function probeNarrowStockQuery() {
  // One-time, read-only diagnostic. Never print credentials or product values.
  try {
    const [articles,depots] = await Promise.all([getArticles(false), getDepots(false)]);
    const d=depots.map(simpleDepot).find(x=>x.name==="PUDRA GLODENI");
    const articleId=idOf(articles[0]);
    if(!d || !articleId) return;
    const credentials=await login(false);
    const tests=[
      {path:"/v1/resume/currentBalance",params:{depotId:d.id,articleId}},
      {path:"/v1/stock/lot/select",params:{lotArticleId:articleId}}
    ];
    for(const t of tests) {
      const u=new URL(BASE+t.path);
      for(const [k,v] of Object.entries(t.params))u.searchParams.set(k,String(v));
      const started=Date.now();
      try{
        const r=await fetch(u,{headers:{"Accept":"application/json","Authorization":"Bearer "+credentials.token,"Client":credentials.client},signal:AbortSignal.timeout(12000)});
        const contentType=r.headers.get("content-type")||"";
        if(!r.ok) {console.warn("STOCK_PROBE",t.path,"status",r.status,"ms",Date.now()-started);continue;}
        const d=contentType.includes("json")?await r.json():null;
        console.info("STOCK_PROBE",t.path,"status",r.status,"ms",Date.now()-started,"rows",asArray(d).length,"topKeys",Object.keys(d||{}).slice(0,8).join(","));
      }catch(e){console.warn("STOCK_PROBE",t.path,"timeout_or_error",String(e.name||"Error"),"ms",Date.now()-started);}
    }
  }catch(e){console.warn("STOCK_PROBE_INIT_FAILED",String(e.message||e).slice(0,120));}
}

httpServer.listen(PORT, "0.0.0.0", () => {
  console.log(`PUDRA Provecta MCP listening on :${PORT}${MCP_PATH}`);
  telegramAlerts.start();
  void warmWarehouse();setInterval(warmWarehouse,60000).unref();
  Promise.all([getArticles(false), getDepots(false)])
    .then(() => {startBulkBarcodeSync();if(!SHARED_SYNC_KEY)void probeNarrowStockQuery();return refreshStockCache(true);})
    .catch(e => console.error("Warm-up failed", e?.message || e));
  setInterval(startBulkBarcodeSync, 10 * 60 * 1000).unref();
  setInterval(() => refreshStockCache(false).catch(() => {}), SHARED_SYNC_KEY?60000:2*60*1000).unref();
  // Retry catalog independently when startup warm-up is throttled.
  setInterval(() => {if(!articleCache.items.length||Date.now()-articleCache.at>30*60*1000)getArticles(false).catch(()=>{});}, 90*1000).unref();
});
