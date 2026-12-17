import {createHmac,timingSafeEqual,randomBytes,createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {join} from 'node:path';
const label=n=>({'PUDRA ORHEI':'Оргеев','PUDRA GLODENI':'Глодяны','PUDRA BALTI':'Бельцы MAFIA','PUDRA BALTI PINK':'Бельцы PINK','DEPOZIT RISCANI':'Центральный склад'}[n]||n);
const id=x=>typeof x==='string'?x:String(x?.Id??x?.id??'');
const equal=(a,b)=>{const x=Buffer.from(String(a||'')),y=Buffer.from(String(b||''));return x.length>0&&x.length===y.length&&timingSafeEqual(x,y)};
const digest=s=>createHash('sha256').update(s).digest('hex');
export function verifyInitData(raw,token,now=Date.now()){
 if(!raw||!token||String(raw).length>16000)return null;
 try{
  const p=new URLSearchParams(raw),hash=p.get('hash'),auth=Number(p.get('auth_date'))*1000;
  if(!hash||!Number.isFinite(auth)||auth>now+60000||now-auth>12*3600000)return null;
  p.delete('hash');const fields=[...p].sort(([a],[b])=>a<b?-1:a>b?1:0).map(([k,v])=>k+'='+v).join('\n');
  const secret=createHmac('sha256','WebAppData').update(token).digest();
  if(!equal(hash,createHmac('sha256',secret).update(fields).digest('hex')))return null;
  const user=JSON.parse(p.get('user')||'null');return user&&/^\d+$/.test(String(user.id))?String(user.id):null;
 }catch{return null}
}
export function findStock(query,articles,snap,getCodes=()=>[]){
 if(!snap)return {error:'Остатки ещё синхронизируются. Повторите позже.'};
 if(!articles?.length)return {error:'Каталог товаров ещё загружается из Provecta. Повторите позже.'};
 const v=String(query||'').trim().toLowerCase();
 if(v.length<2||v.length>100)return {error:'Введите название, артикул или штрихкод.'};
 const main=articles.filter(a=>[a.Barcode,a.barcode,a.Code,a.code,...getCodes(id(a))].some(x=>String(x??'').toLowerCase()===v));
 const hits=main.length?main:articles.filter(a=>String(a.Name??a.name??'').toLowerCase().includes(v));
 return {count:hits.length,stale:Date.now()-snap.at>10*60000,products:hits.slice(0,20).map(a=>{
  const p=a.Price??a.price,price=p===null||p===undefined||p===''||!Number.isFinite(Number(p))?null:Number(p);
  return {name:String(a.Name??a.name??''),barcode:String(a.Barcode??a.barcode??''),code:String(a.Code??a.code??''),price,locations:snap.depots.map(d=>({name:label(d.name),quantity:Number(d.qty[id(a)]??0),updated:d.end})),updated:snap.at};
 })};
}
const fmt=t=>new Intl.DateTimeFormat('ru-RU',{timeZone:'Europe/Chisinau',dateStyle:'short',timeStyle:'short'}).format(t);
const stockText=p=>['📦 '+p.name,'Штрихкод: '+p.barcode,'🏷 Цена: '+(p.price===null?'нет данных':p.price.toFixed(2)+' MDL'),'',...p.locations.map(x=>x.name+': '+x.quantity+' шт.'),'','Снимок: '+fmt(p.updated)].join('\n');
export function createStockBots({adminToken,publicBase,pool,init,state,getSnapshot,getArticlesCached,getCodes,loadLookup=async()=>{}}){
 const configuredStaffToken=process.env.PUDRA_STOCK_TELEGRAM_TOKEN||'';
 const staffToken=configuredStaffToken!==adminToken?configuredStaffToken:'';
 const staffSecret=staffToken?createHmac('sha256',staffToken).update('pudra-stock-webhook-v1').digest('hex'):'';
 const base=new URL(publicBase);
 const scannerMarkup=role=>({inline_keyboard:[[{text:'📷 Сканировать / искать товар',web_app:{url:new URL('/telegram/stock/'+role,base).toString()}}]]});
 let staffName='',dbPromise;
 async function db(){await init();if(!dbPromise)dbPromise=(async()=>{
  await pool.query('CREATE TABLE IF NOT EXISTS pudra_telegram_stock_users (chat_id text PRIMARY KEY, created_at timestamptz NOT NULL DEFAULT now())');
  await pool.query('CREATE TABLE IF NOT EXISTS pudra_telegram_stock_invites (code_hash text PRIMARY KEY, expires_at timestamptz NOT NULL)');
 })().catch(e=>{dbPromise=null;throw e});return dbPromise}
 async function allowed(role,chat){if(role==='admin')return (await state()).owner_chat===chat;await db();return !!(await pool.query('SELECT 1 FROM pudra_telegram_stock_users WHERE chat_id=$1',[chat])).rowCount}
 async function staffApi(method,data){const r=await fetch('https://api.telegram.org/bot'+staffToken+'/'+method,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(data),signal:AbortSignal.timeout(15000)});if(!r.ok)throw Error('Staff Telegram HTTP '+r.status);const x=await r.json();if(!x.ok)throw Error('Staff Telegram API error');return x.result}
 const staffSend=(chat,text,markup)=>staffApi('sendMessage',{chat_id:chat,text:String(text).slice(0,4096),...(markup?{reply_markup:markup}:{})});
 async function staffHome(chat){return staffSend(chat,'PUDRA STOCK\n\nЦены и остатки товаров. Нажмите кнопку сканера или отправьте штрихкод / название.',scannerMarkup('staff'))}
 async function adminCommand(chat,text,send){
  if(text==='/scan'||text==='scan'){await send(chat,'📦 Поиск товара — сканируйте штрихкод камерой или введите название.',scannerMarkup('admin'));return true}
  if(text==='/stockinvite'||text==='stockinvite'){
   if(!staffToken){await send(chat,'Отдельный PUDRA STOCK пока не подключён. Нужен токен нового бота от BotFather.');return true}
   await db();if(!staffName)staffName=(await staffApi('getMe',{})).username;
   const code=randomBytes(24).toString('base64url');await pool.query('INSERT INTO pudra_telegram_stock_invites(code_hash,expires_at) VALUES($1,now()+interval \'24 hours\')',[digest(code)]);
   await send(chat,'Одноразовая ссылка для сотрудника (24 часа):\nhttps://t.me/'+staffName+'?start='+code+'\nТолько цены и остатки. Для каждого сотрудника создайте новую ссылку.');return true
  }
  if(text==='/stockusers'){await db();const r=await pool.query('SELECT chat_id,created_at FROM pudra_telegram_stock_users ORDER BY created_at');await send(chat,'Доступ к PUDRA STOCK:\n'+(r.rows.map(x=>x.chat_id+' • '+fmt(new Date(x.created_at))).join('\n')||'Никого нет')+'\nДля удаления: /stockrevoke ID');return true}
  if(/^\/stockrevoke \d+$/.test(text)){await db();await pool.query('DELETE FROM pudra_telegram_stock_users WHERE chat_id=$1',[text.split(' ')[1]]);await send(chat,'Доступ отозван.');return true}
  return false;
 }
 async function body(req){let raw='';for await(const c of req){raw+=c;if(raw.length>65536)throw Error('Body too large')}return JSON.parse(raw)}
 const json=(res,status,data)=>{res.writeHead(status,{'content-type':'application/json; charset=utf-8','cache-control':'no-store','x-content-type-options':'nosniff'});res.end(JSON.stringify(data))};
 async function handle(req,res,url){
  const p=url.pathname;
  if(p==='/telegram/stock/zxing.js'&&req.method==='GET'){try{const root=join(process.cwd(),'node_modules','@zxing','browser','umd');let b;for(const name of ['zxing-browser.min.js','zxing-browser.js','index.min.js','index.js']){try{b=await readFile(join(root,name));break}catch{}}if(!b){console.warn('[PUDRA STOCK] ZXing browser bundle not found');throw Error('Scanner bundle missing')}res.writeHead(200,{'content-type':'application/javascript','cache-control':'public, max-age=3600','x-content-type-options':'nosniff'});res.end(b)}catch{res.writeHead(404).end()}return true}
  const match=/^\/telegram\/stock\/(admin|staff)(\/lookup)?$/.exec(p);
  if(match){const role=match[1];if(!match[2]&&req.method==='GET'){try{const html=await readFile(new URL('./telegram_stock.html',import.meta.url));res.writeHead(200,{'content-type':'text/html; charset=utf-8','cache-control':'no-store','referrer-policy':'no-referrer','content-security-policy':"default-src 'none'; script-src 'self' https://telegram.org 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; media-src 'self' blob:; frame-ancestors https://web.telegram.org https://*.telegram.org; base-uri 'none'; form-action 'none'"});res.end(html)}catch{res.writeHead(503).end()}return true}
   if(match[2]&&req.method==='POST'){try{const b=await body(req),chat=verifyInitData(b.initData,role==='admin'?adminToken:staffToken);if(!chat||!await allowed(role,chat)){json(res,403,{error:'Нет доступа. Откройте сканер из своего авторизованного Telegram.'});return true}await loadLookup();json(res,200,findStock(b.query,getArticlesCached(),getSnapshot(),getCodes))}catch{json(res,503,{error:'Данные временно недоступны.'})}return true}
   json(res,405,{error:'Method not allowed'});return true
  }
  if(p!=='/telegram/pudra-stock')return false;
  if(!staffToken||req.method!=='POST'||!equal(req.headers['x-telegram-bot-api-secret-token'],staffSecret)){res.writeHead(403).end();return true}
  try{const u=await body(req),m=u.message;if(m?.chat?.type!=='private'){res.writeHead(200).end();return true}
   const chat=String(m.chat.id),t=String(m.text||'').trim();await db();
   if(!await allowed('staff',chat)){
    const code=/^\/start ([A-Za-z0-9_-]{32})$/.exec(t)?.[1];
    if(code){const c=await pool.query('WITH used AS (DELETE FROM pudra_telegram_stock_invites WHERE code_hash=$1 AND expires_at>now() RETURNING code_hash) INSERT INTO pudra_telegram_stock_users(chat_id) SELECT $2 FROM used ON CONFLICT DO NOTHING RETURNING chat_id',[digest(code),chat]);if(c.rowCount){await staffHome(chat);res.writeHead(200).end();return true}}
    await staffSend(chat,'Доступ закрыт. Попросите администратора PUDRA выдать одноразовую ссылку.');res.writeHead(200).end();return true
   }
   if(t.startsWith('/start')||t==='/menu'||t==='/scan'||!t)await staffHome(chat);
   else{await loadLookup();const result=findStock(t,getArticlesCached(),getSnapshot(),getCodes);await staffSend(chat,result.error||(result.products.length?(result.stale?'⚠️ Последние сохранённые остатки. Обновление продолжается.\n\n':'')+result.products.slice(0,5).map(stockText).join('\n\n———\n\n'):'Товар не найден.'),scannerMarkup('staff'))}
   res.writeHead(200).end()
  }catch{res.writeHead(503).end()}
  return true
 }
 async function setup(){if(!staffToken)return;try{await db();staffName=(await staffApi('getMe',{})).username;await staffApi('setWebhook',{url:new URL('/telegram/pudra-stock',base).toString(),secret_token:staffSecret,allowed_updates:['message']});await staffApi('setMyCommands',{commands:[{command:'menu',description:'Меню'},{command:'scan',description:'Сканировать товар'}]});console.log('[PUDRA STOCK Telegram] webhook registered')}catch{console.warn('[PUDRA STOCK Telegram] setup failed');setTimeout(setup,60000).unref()}}
 return {handle,setup,adminCommand,scannerMarkup};
}
