import {createHmac,timingSafeEqual} from 'node:crypto';
import pg from 'pg';
import {createStockBots} from './telegram_stock.js';
import {createBusinessMenu,mainKeyboard} from './telegram_menu.js';
const {Pool}=pg;
const warehouse='DEPOZIT RISCANI';
const retailNames=new Set(['PUDRA ORHEI','PUDRA GLODENI','PUDRA BALTI','PUDRA BALTI PINK']);
const label=n=>({'PUDRA ORHEI':'Оргеев','PUDRA GLODENI':'Глодяны','PUDRA BALTI':'Бельцы MAFIA','PUDRA BALTI PINK':'Бельцы PINK','DEPOZIT RISCANI':'Центральный склад Рышканы'}[n]||n);
const id=x=>typeof x==='string'?x:String(x?.Id??x?.id??'');
const time=d=>Date.parse(d.ApprovedOn??d.approvedOn??'');
const isRetail=d=>String(d.DocumentOperationType??d.documentOperationType).toLowerCase()==='outcomeregular'&&Number(d.DocumentActionType??d.documentActionType)===3;
const dep=d=>id(d.CreditDepot??d.creditDepot??d.DebitDepot??d.debitDepot);
const fmt=t=>new Intl.DateTimeFormat('ru-RU',{timeZone:'Europe/Chisinau',dateStyle:'short',timeStyle:'medium'}).format(t);
const same=(a,b)=>{const x=Buffer.from(String(a||'')),y=Buffer.from(String(b||''));return x.length>0&&x.length===y.length&&timingSafeEqual(x,y)};
const q=(d,a)=>Object.hasOwn(d.qty,a)?d.qty[a]:0;
const numeric=v=>v===null||v===undefined||String(v).trim()===''?null:Number.isFinite(Number(v))?Number(v):null;
const money=v=>new Intl.NumberFormat('ru-RU',{minimumFractionDigits:2,maximumFractionDigits:2}).format(v)+' MDL';
function priceLines(alert,a){
 const prices=alert.prices||[];
 const list=numeric(a.Price??a.price);
 const lines=[];
 if(list!==null)lines.push('🏷 Розничная цена: '+money(list));
 if(prices.length&&prices.every(p=>p.unit!==null)){
  const distinct=[...new Set(prices.map(p=>p.unit))];
  lines.push('Цена по чеку: '+(distinct.length===1?money(distinct[0])+' / шт.':distinct.map(money).join(' / ')+' (разные цены)'));
 }
 if(prices.length&&prices.every(p=>p.sum!==null))lines.push('Сумма за товар по чеку: '+money(prices.reduce((n,p)=>n+p.sum,0)));
 if(!lines.length)lines.push('Цена: нет данных в Provecta');
 return lines;
}
export function isGiftCertificate(a){
 const fields=[a?.Name,a?.name,a?.Group?.Name,a?.group?.name,typeof a?.Group==='string'?a.Group:'',typeof a?.group==='string'?a.group:''];
 return fields.some(v=>/(?:certificat(?:e|ul|ele)?\s+(?:cadou|valoric)|gift\s*(?:card|certificate)|(?:подарочн\w*\s+)?сертификат|voucher\s+cadou|card\s+cadou)/iu.test(String(v||'')));
}
export function classify(before,after,available,elsewhere=available){
 if(after<0)return '🔴 ПРОДАЖА В МИНУС';
 if(after===0&&before>0&&elsewhere>0)return '🟠 ПРОДАНА ПОСЛЕДНЯЯ ЕДИНИЦА';
 if(after===1&&before>=2&&available>0)return '🟡 ОСТАЛАСЬ 1 ШТ. — ПОПОЛНИТЬ';
 return null;
}
// Only call exact balances reconstructed when the two verified observations reconcile
// with sales and no other documented movement or uncertain boundary exists.
export function buildAlerts(previous,current,documents,lots,getArticle=()=>null){
 const docs=new Map(documents.filter(d=>id(d)&&Number.isFinite(time(d))).map(d=>[id(d),d]));
 const movements=new Map();
 for(const l of lots){
  const d=docs.get(id(l.Document??l.document??l.DocumentId)),a=id(l.Article??l.article??l.ArticleId);
  const units=Math.abs(Number(l.Quantity??l.quantity));
  if(isGiftCertificate(getArticle(a)||l.ArticleInfo||l.Article||{}))continue;
  if(!d||!a||!Number.isFinite(units)||!units)continue;
  const sale=isRetail(d);
  const locations=sale?[dep(d)]:[...new Set([id(d.CreditDepot),id(d.DebitDepot)].filter(Boolean))];
  for(const location of locations){
   const key=location+'|'+a;
   if(!movements.has(key))movements.set(key,{location,a,docs:new Map()});
   const group=movements.get(key).docs,di=id(d);
   if(!group.has(di))group.set(di,{d,sale,units:0,prices:[]});
   group.get(di).units+=units;
   if(sale)group.get(di).prices.push({unit:numeric(l.DebitPrice??l.debitPrice),sum:numeric(l.DebitSum??l.debitSum)});
  }
 }
 const warehouseNow=current.depots.find(d=>d.name===warehouse);
 const output=[];
 for(const {location,a,docs:rows} of movements.values()){
  const now=current.depots.find(d=>d.id===location),old=previous.depots.find(d=>d.id===location);
  if(!now||!old||!retailNames.has(now.name)||now.end<=old.end)continue;
  const all=[...rows.values()].filter(r=>time(r.d)>old.start&&time(r.d)<=now.end).sort((x,y)=>time(x.d)-time(y.d)||id(x.d).localeCompare(id(y.d)));
  const safe=all.filter(r=>time(r.d)>old.end&&time(r.d)<=now.start);
  // Determine which boundary events could have been included in either snapshot.
  // Accept reconstructed history only if a unique sequence matches the observed delta.
  const head=all.filter(r=>time(r.d)<=old.end).length;
  const tail=all.filter(r=>time(r.d)<=now.start).length;
  const candidates=[];
  if(all.every(r=>r.sale)&&all.every((r,i)=>!i||time(r.d)!==time(all[i-1].d))){
   for(let i=0;i<=head;i++)for(let j=tail;j<=all.length;j++){
    if(j<i)continue;
    const seq=all.slice(i,j);
    if(q(old,a)-seq.reduce((s,r)=>s+r.units,0)===q(now,a))candidates.push(seq);
   }
  }
  const exact=candidates.length===1;
  const available=warehouseNow?q(warehouseNow,a):0;
  const elsewhere=current.depots.some(d=>d.id!==location&&q(d,a)>0)?1:0;
  if(exact){
   let before=q(old,a);
   for(const r of candidates[0]){
    const after=before-r.units,title=classify(before,after,available,elsewhere);
    if(title)output.push({key:id(r.d)+'|'+a,article:a,location,doc:r.d,units:r.units,prices:r.prices,before,after,title,exact:true});
    before=after;
   }
  }else{
   // Report an observed low/negative current balance, not an invented sale-time balance.
   const candidates=all.filter(r=>r.sale&&time(r.d)<=now.start);
   const last=candidates.at(-1),observed=q(now,a);
   const title=observed<0?'🔴 ОТРИЦАТЕЛЬНЫЙ ОСТАТОК ПОСЛЕ ПРОДАЖИ':observed===0&&elsewhere>0?'🟠 НУЛЕВОЙ ОСТАТОК ПОСЛЕ ПРОДАЖИ':observed===1&&available>0?'🟡 ОСТАЛАСЬ 1 ШТ. — ПРОВЕРИТЬ ПОПОЛНЕНИЕ':null;
   if(last&&title)output.push({key:id(last.d)+'|'+a,article:a,location,doc:last.d,units:last.units,prices:last.prices,after:observed,title,exact:false});
  }
 }
 return output;
}

export function createTelegramAlerts({getSnapshot,getDocuments,getLots,getArticle,getArticlesCached,getCodes,apiGet,asArray,publicBase}){
 const token=process.env.PUDRA_TELEGRAM_TOKEN||'',pair=process.env.PUDRA_TELEGRAM_PAIR_CODE||'';
 const db=process.env.PUDRA_TELEGRAM_DATABASE_URL||'';
 const enabled=!!(token&&pair&&publicBase);
 const secret=enabled?createHmac('sha256',token).update(pair).digest('hex'):'';
 const pool=enabled&&db?new Pool({connectionString:db,ssl:process.env.PUDRA_TELEGRAM_DB_SSL==='false'?false:{rejectUnauthorized:false},max:2,connectionTimeoutMillis:10000}):null;
 if(pool)pool.on('error',()=>console.warn('[Telegram] database connection error'));
 let monitorWork=null, savedSnapshot=null,savedCatalog=[],savedCodes=new Map(),savedCatalogAt=0,savedSnapshotAt=0,lookupLoaded=false,lookupLoadPromise=null;
 let initPromise,running=false,lastError='',lastCheck=0,employeeAt=0,employeeNames={},temporaryTestChat='',temporaryTests=new Set();
 try{employeeNames=JSON.parse(process.env.PUDRA_TELEGRAM_EMPLOYEES||'{}')}catch{}
 function init(){
  if(!pool)return Promise.reject(Object.assign(Error('Database not configured'),{code:'DB_NOT_CONFIGURED'}));
  if(!initPromise)initPromise=(async()=>{
   await pool.query('CREATE TABLE IF NOT EXISTS pudra_telegram_alert_state (id integer PRIMARY KEY, owner_chat text, baseline jsonb, paired_at timestamptz)');
   await pool.query('INSERT INTO pudra_telegram_alert_state(id) VALUES(1) ON CONFLICT DO NOTHING');
   await pool.query('CREATE TABLE IF NOT EXISTS pudra_telegram_alert_events (event_key text PRIMARY KEY, created_at timestamptz NOT NULL DEFAULT now())');
   await pool.query('CREATE TABLE IF NOT EXISTS pudra_telegram_alert_history (event_key text PRIMARY KEY, body text NOT NULL, created_at timestamptz NOT NULL DEFAULT now())');
   await pool.query('CREATE TABLE IF NOT EXISTS pudra_telegram_alert_preferences (kind text PRIMARY KEY, enabled boolean NOT NULL)');
   await pool.query('CREATE TABLE IF NOT EXISTS pudra_telegram_plans (month text NOT NULL, store text NOT NULL, target numeric NOT NULL, PRIMARY KEY(month,store))');
   await pool.query('CREATE TABLE IF NOT EXISTS pudra_telegram_lookup_cache (id integer PRIMARY KEY, snapshot jsonb, catalog jsonb, catalog_at bigint)');
   await pool.query('INSERT INTO pudra_telegram_lookup_cache(id) VALUES(1) ON CONFLICT DO NOTHING');
  })().catch(e=>{initPromise=null;throw e});
  return initPromise;
 }
 async function state(){await init();const s=(await pool.query('SELECT owner_chat,baseline,paired_at FROM pudra_telegram_alert_state WHERE id=1')).rows[0];if(s?.baseline?.depots?.length===5&&(!savedSnapshot||s.baseline.at>savedSnapshot.at))savedSnapshot=s.baseline;return s}
 async function loadLookup(){if(lookupLoaded)return;if(!lookupLoadPromise)lookupLoadPromise=(async()=>{await init();const x=(await pool.query('SELECT snapshot,catalog,catalog_at FROM pudra_telegram_lookup_cache WHERE id=1')).rows[0];if(x?.snapshot?.depots?.length===5){savedSnapshotAt=Number(x.snapshot.at)||0;if(!savedSnapshot||x.snapshot.at>savedSnapshot.at)savedSnapshot=x.snapshot}if(Array.isArray(x?.catalog)){savedCatalog=x.catalog;savedCatalogAt=Number(x.catalog_at)||0;savedCodes=new Map(savedCatalog.map(a=>[id(a),a.lookupCodes||[]]))}await state();lookupLoaded=true;console.log('[Telegram] lookup cache restored',savedCatalog.length,'articles',savedSnapshot?.at||0)})().finally(()=>{lookupLoadPromise=null});return lookupLoadPromise}
 const readSnapshot=()=>{const live=getSnapshot();return live?.depots?.length===5&&(!savedSnapshot||live.at>=savedSnapshot.at)?live:savedSnapshot};
 const readArticles=()=>{const live=getArticlesCached();return live?.length?live:savedCatalog};
 const readCodes=a=>[...new Set([...(getCodes?.(a)||[]),...(savedCodes.get(a)||[])])];
 async function saveLookup(){await loadLookup();const live=getSnapshot();if(live?.depots?.length===5&&live.at>savedSnapshotAt){await pool.query('UPDATE pudra_telegram_lookup_cache SET snapshot=$1::jsonb WHERE id=1',[JSON.stringify(live)]);savedSnapshot=live;savedSnapshotAt=live.at;console.log('[Telegram] lookup stock snapshot saved',live.at)}const items=getArticlesCached();if(items?.length&&Date.now()-savedCatalogAt>=300000){const catalog=items.map(a=>({Id:id(a),Name:a.Name??a.name??'',Barcode:a.Barcode??a.barcode??'',Code:a.Code??a.code??'',Price:a.Price??a.price??null,lookupCodes:getCodes?.(id(a))||[]})).filter(a=>a.Id);const at=Date.now();await pool.query('UPDATE pudra_telegram_lookup_cache SET catalog=$1::jsonb,catalog_at=$2 WHERE id=1',[JSON.stringify(catalog),at]);savedCatalog=catalog;savedCodes=new Map(catalog.map(a=>[a.Id,a.lookupCodes]));savedCatalogAt=at;console.log('[Telegram] lookup catalog saved',catalog.length)}}
 async function telegram(method,data){
  let r;
  try{r=await fetch('https://api.telegram.org/bot'+token+'/'+method,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(data),signal:AbortSignal.timeout(15000)});}catch{throw Error('Telegram transport failure')}
  if(!r.ok)throw Error('Telegram HTTP '+r.status);
  const x=await r.json();if(!x.ok)throw Error('Telegram API failure');return x.result;
 }
 const send=(chat,text,reply_markup)=>telegram('sendMessage',{chat_id:chat,text:String(text).slice(0,4096),link_preview_options:{is_disabled:true},...(reply_markup?{reply_markup}:{})});
 async function sendDocument(chat,filename,buffer,caption){
  const form=new FormData();form.append('chat_id',chat);form.append('caption',caption.slice(0,1024));form.append('document',new Blob([buffer],{type:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'}),filename);
  const r=await fetch('https://api.telegram.org/bot'+token+'/sendDocument',{method:'POST',body:form,signal:AbortSignal.timeout(60000)});
  if(!r.ok)throw Error('Telegram document delivery failed: '+r.status);
  const result=await r.json();if(!result.ok)throw Error('Telegram document delivery failed');return result.result;
 }
 const stockBots=createStockBots({adminToken:token,publicBase,pool,init,state,getSnapshot:readSnapshot,getArticlesCached:readArticles,getCodes:readCodes,loadLookup});
 const menu=createBusinessMenu({send,sendDocument,getSnapshot,getArticlesCached,getDocuments,getLots,getEmployeeName:e=>e?.Name??e?.name??employeeNames[id(e)],pool,scannerMarkup:stockBots.scannerMarkup});
 async function setup(){
  if(!enabled)return;
  try{await telegram('setWebhook',{url:new URL('/telegram/pudra',publicBase).toString(),secret_token:secret,allowed_updates:['message','callback_query']});console.log('[Telegram] webhook registered');await telegram('setMyCommands',{commands:[{command:'menu',description:'Главное меню'},{command:'status',description:'Статус Provecta и уведомлений'},{command:'test',description:'Пробное уведомление'},{command:'stock',description:'Поиск товара'},{command:'report',description:'Дневной Excel по магазину'},{command:'hide',description:'Скрыть клавиатуру'},{command:'scan',description:'Камера и цены товаров'},{command:'stockinvite',description:'Пригласить продавца в PUDRA STOCK'},{command:'stockusers',description:'Доступ сотрудников'}]});}
  catch(e){console.warn('[Telegram] setup failed',e?.code||'setup_error');setTimeout(setup,60000).unref()}
 }
 async function handle(req,res,url){
  if(url.pathname!=='/telegram/pudra')return stockBots.handle(req,res,url);
  const reply=(status)=>{res.writeHead(status,{'cache-control':'no-store'}).end()};
  if(!enabled||req.method!=='POST'||!same(req.headers['x-telegram-bot-api-secret-token'],secret)){reply(403);return true}
  try{
   let raw='';for await(const c of req){raw+=c;if(raw.length>65536){reply(413);return true}}
   const update=JSON.parse(raw),callback=update.callback_query,message=callback?.message??update.message;
   if(!message||message.chat?.type!=='private'){reply(200);return true}
   const chat=String(message.chat.id),text=String(callback?.data??message.text??'').trim();
   if(callback){try{await telegram('answerCallbackQuery',{callback_query_id:callback.id})}catch{}}
   let s;
   try{s=await state()}catch(e){
    // The database is not required for a private delivery-only test.
    // Never reveal sales or other store data without a persistent authorized owner.
    const validPair=same(text,'/start '+pair);
    if(validPair&&(!temporaryTestChat||temporaryTestChat===chat))temporaryTestChat=chat;
    if(temporaryTestChat===chat&&(validPair||text==='/test'||text==='/status')){
     const key=String(message.message_id);
     if(!temporaryTests.has(key)){
      await send(chat,'✅ PUDRA CONTROL — тестовое уведомление.\n\nДоставка Telegram работает!\n🏪 Оргеев (пример)\n📦 Тестовый товар\nОстаток: 2 → 1 шт.\nСклад: 24 шт.\n\nЭто не реальная продажа. Мониторинг пока отключён: база данных недоступна.');
      temporaryTests.add(key);
     }
    }
    console.warn('[Telegram] delivery-only mode',e?.code||'db_error');
    reply(200);return true;
   }
   if(!s.owner_chat&&same(text,'/start '+pair)){
    const r=await pool.query('UPDATE pudra_telegram_alert_state SET owner_chat=$1, paired_at=now(), baseline=NULL WHERE id=1 AND owner_chat IS NULL RETURNING owner_chat',[chat]);
    if(r.rowCount){await send(chat,'✅ Телефон привязан. Наблюдение начнётся после полного снимка остатков.',mainKeyboard);await menu.home(chat);reply(200);return true}
    s=await state();
   }
   if(s.owner_chat===chat){
    if(text==='/test'||text==='test')await send(chat,'✅ Тест Telegram: доставка работает. Это не реальное событие продажи.');
    else if(text.startsWith('/start')){await menu.home(chat);}
    else if(text==='/status'||text==='status'){
     const snap=getSnapshot();
     await send(chat,'PUDRA CONTROL\nТелефон подключён.\nСнимок остатков: '+(snap?fmt(snap.at):'ещё нет полного снимка')+'\nПоследняя проверка: '+(lastCheck?fmt(lastCheck):'ещё не выполнена')+'\n'+(lastError?'Последняя проверка: временная ошибка, повторю автоматически.':s.baseline?'Мониторинг активирован.':'Ожидается первый снимок.'));
    }else{
     // Acknowledge the webhook before slower Provecta reads; Telegram will not
     // retry an accepted menu command solely because the upstream is slow.
     reply(200);void (async()=>{if(await stockBots.adminCommand(chat,text,send))return;if(!await menu.handle(chat,text,!!callback))await menu.home(chat)})().catch(async()=>{console.warn('[Telegram menu] send failed');try{await send(chat,'Действие временно недоступно. Повторите позже.')}catch{}});return true;
    }
   }
   reply(200);
  }catch(e){console.warn('[Telegram] webhook processing failed',e?.code||'error');reply(503)}
  return true;
 }
 async function refreshEmployees(){
  if(Date.now()-employeeAt<12*3600000)return;
  employeeAt=Date.now();
  try{
   const rows=asArray(await apiGet('/v1/framework/owner/employee/select'));
   for(const r of rows){const name=r.Name??r.name??r.FullName??r.fullName;if(id(r)&&name)employeeNames[id(r)]=String(name)}
  }catch{console.warn('[Telegram] employee directory not available')}
 }
 function format(alert,snap){
  const d=alert.doc,a=getArticle(alert.article)||{},e=d.Employee??d.employee,employee=e?.Name??e?.name??employeeNames[id(e)];
  const here=snap.depots.find(x=>x.id===alert.location);
  const lines=[alert.title,'',fmt(time(d))+' (Молдова)','🏪 '+label(here.name),'👤 Кассир: '+(employee||('имя не получено; ID '+(id(e)||'не указан'))),'📦 '+(a.Name??a.name??alert.article),'Штрихкод: '+(a.Barcode??a.barcode??'нет данных'),'Чек: '+(d.Code??d.code??id(d)),'Продано: '+alert.units+' шт.',...priceLines(alert,a),alert.exact?'Остаток: '+alert.before+' → '+alert.after+' шт.':'Текущий остаток: '+alert.after+' шт. (исторический остаток не подтверждён)','', 'Остатки по сети (на момент проверки):'];
  for(const x of snap.depots)lines.push(label(x.name)+' — '+q(x,alert.article)+' шт.');
  lines.push('','Снимок: '+fmt(snap.at));
  if(!alert.exact)lines.push('⚠️ Возможны другие движения товара между снимками.');
  return lines.join('\n').slice(0,3900);
 }
 async function requestedTest(s){
  const request=process.env.PUDRA_TELEGRAM_TEST_REQUEST||'';
  if(!request||!s.owner_chat)return;
  const key='manual-test|'+request;
  const claimed=await pool.query('INSERT INTO pudra_telegram_alert_events(event_key) VALUES($1) ON CONFLICT DO NOTHING RETURNING event_key',[key]);
  if(!claimed.rowCount)return;
  try{await send(s.owner_chat,'🧪 ТЕСТОВОЕ УВЕДОМЛЕНИЕ PUDRA CONTROL\n\n🟡 Осталась 1 шт. — пополнить запас\n🏪 PUDRA ORHEI (пример)\n👤 Продавец: тест\n📦 Тестовый товар\nПродано: 1 шт.\n🏷 Розничная цена: 100,00 MDL\nЦена по чеку: 95,00 MDL / шт.\nСумма за товар по чеку: 95,00 MDL\nОстаток: 2 → 1 шт.\n\nЦентральный склад — 24 шт.\nОргеев — 1 шт.\nГлодяны — 5 шт.\nБельцы MAFIA — 2 шт.\nБельцы PINK — 3 шт.\n\nЭто тест, не реальная продажа.');console.log('[Telegram] requested test sent')}
  catch(e){await pool.query('DELETE FROM pudra_telegram_alert_events WHERE event_key=$1',[key]);throw e}
 }
 async function tick(){
  if(!enabled||running)return;running=true;
  try{
   const s=await state(),snap=monitorWork?.snap||getSnapshot();
   try{await saveLookup()}catch(e){console.warn('[Telegram] lookup cache persistence failed',e?.code||'error')}
   await requestedTest(s);
   if(s.owner_chat){
    const menuKey='business-menu-v1|'+s.owner_chat;
    const claimed=await pool.query('INSERT INTO pudra_telegram_alert_events(event_key) VALUES($1) ON CONFLICT DO NOTHING RETURNING event_key',[menuKey]);
    if(claimed.rowCount){try{await menu.home(s.owner_chat);console.log('[Telegram] business menu delivered')}catch{await pool.query('DELETE FROM pudra_telegram_alert_events WHERE event_key=$1',[menuKey]);}}
   }
   if(!s.owner_chat||!snap||Date.now()-snap.at<60000)return;
   if(!s.baseline){if(snap.at<Date.parse(s.paired_at))return;await pool.query('UPDATE pudra_telegram_alert_state SET baseline=$1::jsonb WHERE id=1',[JSON.stringify(snap)]);lastCheck=Date.now();lastError='';console.log('[Telegram] first baseline saved');return}
   const prev=s.baseline;
   if(snap.at<=prev.at)return;
   const from=Math.min(...prev.depots.map(d=>d.start)),to=Math.max(...snap.depots.map(d=>d.end));
   // Retain a baseline after an API failure; never advance it on a failed read.
   if(!monitorWork||monitorWork.prevAt!==prev.at||monitorWork.snap.at!==snap.at)monitorWork={prevAt:prev.at,snap,documents:null,lots:null};
   const documents=monitorWork.documents??(monitorWork.documents=await getDocuments(new Date(from).toISOString(),new Date(to).toISOString()));
   const relevant=documents.filter(d=>time(d)>from&&time(d)<=to);
   const retail=relevant.filter(d=>isRetail(d)&&snap.depots.some(x=>x.id===dep(d)&&retailNames.has(x.name)));
   if(retail.length){
    const lots=monitorWork.lots??(monitorWork.lots=await getLots(new Date(from).toISOString(),new Date(to).toISOString()));
    const withLots=new Set(lots.map(l=>id(l.Document??l.document??l.DocumentId??l.documentId)));
    if(retail.some(d=>!withLots.has(id(d)))){monitorWork.documents=null;monitorWork.lots=null;console.warn('[Telegram] incomplete receipt lines',retail.filter(d=>!withLots.has(id(d))).length,'of',retail.length);throw Error('Incomplete sales lines')}
    const alerts=buildAlerts(prev,snap,relevant,lots,getArticle).filter(a=>time(a.doc)>Date.parse(s.paired_at));
    if(alerts.length&&Date.now()-employeeAt>=12*3600000)await refreshEmployees();
    const flags=new Map((await pool.query('SELECT kind,enabled FROM pudra_telegram_alert_preferences')).rows.map(x=>[x.kind,x.enabled]));
    for(const a of alerts){
     const kind=a.after<0?'negative':a.after===0?'zero':'one';
     if(flags.get(kind)===false)continue;
     const claimed=await pool.query('INSERT INTO pudra_telegram_alert_events(event_key) VALUES($1) ON CONFLICT DO NOTHING RETURNING event_key',[a.key]);
     if(!claimed.rowCount)continue;
     const body=format(a,snap);
     try{await send(s.owner_chat,body,{inline_keyboard:[[{text:'📦 Остатки товара',callback_data:'product:'+a.article}],[{text:'🏠 Главное меню',callback_data:'home'}]]})}
     catch(e){await pool.query('DELETE FROM pudra_telegram_alert_events WHERE event_key=$1',[a.key]);throw e}
     try{await pool.query('INSERT INTO pudra_telegram_alert_history(event_key,body) VALUES($1,$2) ON CONFLICT DO NOTHING',[a.key,body])}catch{console.warn('[Telegram] alert history write failed')}
    }
   }
   await pool.query('UPDATE pudra_telegram_alert_state SET baseline=$1::jsonb WHERE id=1',[JSON.stringify(snap)]);
   monitorWork=null;lastCheck=Date.now();lastError='';console.log('[Telegram] monitoring check completed');
  }catch(e){lastError='check_failed';console.warn('[Telegram] monitor check failed',e?.status||e?.code||'error')}
  finally{running=false}
 }
 function start(){if(!enabled)return;void setup();void stockBots.setup();void loadLookup().catch(()=>console.warn('[Telegram] lookup cache restore failed'));void tick();setInterval(tick,60000).unref()}
 return {handle,start};
}
