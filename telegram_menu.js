// Private owner-only Telegram business menu. All business figures are read-only.
import {dailyWorkbook} from './telegram_xlsx.js';
const zone='Europe/Chisinau';
const stores=['PUDRA ORHEI','PUDRA GLODENI','PUDRA BALTI','PUDRA BALTI PINK'];
const label=n=>({'PUDRA ORHEI':'Оргеев','PUDRA GLODENI':'Глодяны','PUDRA BALTI':'Бельцы MAFIA','PUDRA BALTI PINK':'Бельцы PINK','DEPOZIT RISCANI':'Центральный склад'}[n]||n);
const id=x=>typeof x==='string'?x:String(x?.Id??x?.id??'');
const time=d=>Date.parse(d.ApprovedOn??d.approvedOn??'');
const money=x=>new Intl.NumberFormat('ru-RU',{maximumFractionDigits:2}).format(x)+' MDL';
const num=x=>new Intl.NumberFormat('ru-RU',{maximumFractionDigits:2}).format(x);
const stamp=x=>new Intl.DateTimeFormat('ru-RU',{timeZone:zone,dateStyle:'short',timeStyle:'medium'}).format(x);
const day=x=>new Intl.DateTimeFormat('en-CA',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit'}).format(x);
const isoDay=(d,delta)=>new Date(Date.parse(d+'T12:00:00Z')+delta*86400000).toISOString().slice(0,10);
const localMidnight=d=>{const raw=Date.parse(d+'T00:00:00Z');const off=new Intl.DateTimeFormat('en',{timeZone:zone,timeZoneName:'longOffset'}).formatToParts(new Date(raw)).find(p=>p.type==='timeZoneName')?.value||'GMT+00:00';const m=/GMT([+-])(\d\d):(\d\d)/.exec(off);return raw-(m?(m[1]==='-'?-1:1)*(Number(m[2])*60+Number(m[3]))*60000:0)};
export const mainKeyboard={keyboard:[['📊 Продажи','📦 Остатки'],['🔔 Уведомления','🎯 Планы'],['🚚 Пополнение','👥 Сотрудники'],['📈 Аналитика','⚙️ Настройки'],['📑 Отчёты','🔽 Скрыть меню'],['🏠 Главное меню']],resize_keyboard:true,is_persistent:false,input_field_placeholder:'Выберите раздел'};
const inline=rows=>({inline_keyboard:rows.map(r=>r.map(([text,callback_data])=>({text,callback_data})))});
const back=[['🏠 Главное меню','home']];
const menus={
 sales:[[['Сегодня','sales:today'],['Вчера','sales:yesterday']],[['Этот месяц','sales:month']],[['ТОП товаров сегодня','top:today']],[['📑 Отчёт по магазину','daily:choose']],back],
 stocks:[[['📷 Сканировать товар','scan']],[['🔍 Найти товар','search'],['🔴 Минусовые','stock:negative']],[['🟠 Нулевые','stock:zero'],['🟡 Осталась 1 шт.','stock:one']],back],
 alerts:[[['История уведомлений','history'],['Проверка доставки','test']],[['Настройки типов','alertsettings']],back],
 plans:[[['Выполнение за месяц','plans:show']],[['Установить план','plans:edit']],back],
 replenish:[[['Пополнить со склада','stock:replenish']],back],
 employees:[[['Кассиры сегодня','employees:today']],back],
 analytics:[[['Средний чек и выручка','analytics:today']],[['За месяц','analytics:month'],['ТОП товаров сегодня','top:today']],back],
 settings:[[['Статус подключения','status'],['Тест уведомления','test']],[['Типы уведомлений','alertsettings']],[['Пригласить продавца','stockinvite']],[['🔽 Скрыть меню','hide']],back]
};
const names={'📊 Продажи':'sales','📦 Остатки':'stocks','🔔 Уведомления':'alerts','🎯 Планы':'plans','🚚 Пополнение':'replenish','👥 Сотрудники':'employees','📈 Аналитика':'analytics','⚙️ Настройки':'settings'};
const titles={sales:'📊 ПРОДАЖИ',stocks:'📦 ОСТАТКИ',alerts:'🔔 УВЕДОМЛЕНИЯ',plans:'🎯 ПЛАНЫ ПРОДАЖ',replenish:'🚚 ПОПОЛНЕНИЕ',employees:'👥 СОТРУДНИКИ',analytics:'📈 АНАЛИТИКА',settings:'⚙️ НАСТРОЙКИ'};
export function createBusinessMenu({send,sendDocument,getSnapshot,getArticlesCached,getDocuments,getLots,getEmployeeName,pool,scannerMarkup}){
 const pending=new Map(),cache=new Map(),inflight=new Map(),dailyCache=new Map(),dailyInflight=new Map();
 const home=chat=>send(chat,'PUDRA | BUSINESS CONTROL\n\nВыберите нужный раздел. Данные продаж и остатков поступают из Provecta.',mainKeyboard);
 const section=(chat,key)=>{const markup=inline(menus[key]);if(key==='stocks'&&scannerMarkup)markup.inline_keyboard[0]=scannerMarkup('admin').inline_keyboard[0];return send(chat,titles[key]+'\nВыберите действие.',markup)};
 function window(period){
  const now=Date.now(),today=day(now),d=period==='yesterday'?isoDay(today,-1):period==='month'?today.slice(0,7)+'-01':today;
  const from=localMidnight(d),to=period==='yesterday'?localMidnight(today)-1:now;
  return {from,to,d,today};
 }
 async function docs(period){
  const w=window(period),key=period+'|'+w.d;
  const old=cache.get(key);if(old&&Date.now()-old.at<120000)return old;
  if(inflight.has(key))return inflight.get(key);
  const job=(async()=>{
   const snap=getSnapshot();
   if(!snap)throw Error('Нет полного снимка справочника магазинов');
   const locations=new Map(snap.depots.filter(d=>stores.includes(d.name)).map(d=>[d.id,d]));
   const raw=await getDocuments(new Date(w.from).toISOString(),new Date(w.to).toISOString());
   const unique=new Map();
   for(const d of raw){
    const op=String(d.DocumentOperationType??d.documentOperationType).toLowerCase(),action=Number(d.DocumentActionType??d.documentActionType),location=id(d.CreditDepot??d.DebitDepot);
    if(time(d)<w.from||time(d)>w.to||!locations.has(location)||action!==3||!['outcomeregular','returnregular'].includes(op))continue;
    unique.set(id(d),{d,location,sign:op==='returnregular'?-1:1});
   }
   const out={at:Date.now(),window:w,locations,docs:[...unique.values()]};
   cache.set(key,out);return out;
  })().finally(()=>inflight.delete(key));inflight.set(key,job);return job;
 }
 function totals(data){
  const rows=[...data.locations.values()].map(d=>({id:d.id,name:d.name,amount:0,receipts:0,returns:0}));
  const map=new Map(rows.map(r=>[r.id,r]));
  for(const {d,location,sign}of data.docs){
   const r=map.get(location),amount=Number(d.DebitSum??d.debitSum??d.PrimaryDebitSum);
   if(!Number.isFinite(amount))throw Error('В документе не указана сумма');
   r.amount+=sign*Math.abs(amount);if(sign>0)r.receipts++;else r.returns++;
  }return rows;
 }
 const periodName=p=>({today:'сегодня',yesterday:'вчера',month:'текущий месяц'}[p]||p);
 async function report(chat,p,analytics=false){
  const data=await docs(p),rows=totals(data);
  const revenue=rows.reduce((s,x)=>s+x.amount,0),receipts=rows.reduce((s,x)=>s+x.receipts,0);
  const lines=[(analytics?'📈 АНАЛИТИКА':'📊 ПРОДАЖИ')+' — '+periodName(p),'','Выручка по кассовым документам: '+money(revenue),'Чеков: '+receipts,'Возвратов: '+rows.reduce((s,x)=>s+x.returns,0),'Средняя чистая выручка на чек: '+(receipts?money(revenue/receipts):'—'),''];
  for(const r of rows)lines.push(label(r.name)+': '+money(r.amount)+' • '+r.receipts+' чек.',...(analytics?['На чек: '+(r.receipts?money(r.amount/r.receipts):'—')]:[]));
  lines.push('','Источник: Provecta. Получено '+stamp(data.at),'Учтены кассовые продажи и возвраты; обычные расходные документы исключены.');
  return send(chat,lines.join('\n'),inline(menus.sales));
 }
 function snapshot(){const s=getSnapshot();if(!s)throw Error('Остатки ещё синхронизируются');return s}
 const finite=v=>v===null||v===undefined||String(v).trim()===''?null:Number.isFinite(Number(v))?Number(v):null;
 const rounded=n=>Math.round(n*100)/100;
 const dailyButtons=()=>inline([...stores.map((n,i)=>[[label(n),'daily:store:'+i]]),back]);
 async function dailyLots(period){
  const data=await docs(period),key=period+'|'+data.window.d;
  const saved=dailyCache.get(key);if(saved&&saved.data===data)return saved;
  if(dailyInflight.has(key))return dailyInflight.get(key);
  const job=(async()=>{
   const rows=await getLots(new Date(data.window.from).toISOString(),new Date(data.window.to).toISOString());
   const seen=new Set(rows.map(l=>id(l.Document??l.document??l.DocumentId??l.documentId)));
   if(data.docs.some(r=>r.sign>0&&!seen.has(id(r.d))))throw Error('Incomplete receipt lines');
   const out={data,rows};dailyCache.set(key,out);return out;
  })().finally(()=>dailyInflight.delete(key));
  dailyInflight.set(key,job);return job;
 }
 async function dailyReport(chat,storeIndex,period){
  const s=snapshot(),name=stores[storeIndex],shop=s.depots.find(d=>d.name===name),warehouse=s.depots.find(d=>d.name==='DEPOZIT RISCANI');
  if(!shop||!warehouse)throw Error('Missing verified depot');
  const {data,rows}=await dailyLots(period),map=articleMap(),selected=new Map(data.docs.filter(r=>r.location===shop.id&&r.sign>0).map(r=>[id(r.d),r]));
  const groups=new Map();
  for(const l of rows){
   if(!selected.has(id(l.Document??l.document??l.DocumentId??l.documentId)))continue;
   const a=id(l.Article??l.article??l.ArticleId??l.articleId),n=Math.abs(Number(l.Quantity??l.quantity)),p=finite(l.DebitPrice??l.debitPrice),sum=finite(l.DebitSum??l.debitSum);
   if(!a||!Number.isFinite(n)||n===0)continue;
   const k=a+'|'+String(p),r=groups.get(k)||{a,p,n:0,sum:0,valid:true};
   r.n+=n;if(sum===null)r.valid=false;else r.sum+=sum;
   groups.set(k,r);
  }
  const items=[...groups.values()].sort((a,b)=>aname(map,a.a).localeCompare(aname(map,b.a),'ru'));
  const header=['Штрихкод','Название товара','Розничная цена, MDL','Продано, шт.','Остаток магазина, шт.','Остаток склада, шт.','Цена по чеку, MDL','Сумма продажи, MDL','Статус остатка'];
  const table=[header,...items.map(r=>{const n=quantity(shop,r.a);return [String(barcode(map,r.a)),aname(map,r.a),finite(map.get(r.a)?.Price??map.get(r.a)?.price)??'',r.n,n,quantity(warehouse,r.a),r.p??'',r.valid?rounded(r.sum):'',n<0?'МИНУС':n===0?'НОЛЬ':n===1?'1 шт.':'В наличии']})];
  const unique=new Set(items.map(r=>r.a));
  const meta=[['Параметр','Значение'],['Магазин',label(name)],['Дата продаж',data.window.d],['Продажи до',stamp(data.window.to)],['Остатки магазина на',stamp(shop.end)],['Остатки склада на',stamp(warehouse.end)],['Чеков',selected.size],['Уникальных проданных товаров',unique.size],['Продано единиц',items.reduce((n,r)=>n+r.n,0)],['Источник','Provecta, проведённые кассовые продажи'],['Важно','Остатки текущие на указанные моменты, не исторические на конец дня. Возвраты в список проданных товаров не включены.'],['Группировка','Один товар с разными ценами по чеку показан отдельными строками; остатки не суммировать.']];
  const filename='PUDRA_'+['ORHEI','GLODENI','MAFIA','PINK'][storeIndex]+'_'+data.window.d+'.xlsx';
  const zeros=[...unique].filter(a=>quantity(shop,a)===0).length,neg=[...unique].filter(a=>quantity(shop,a)<0).length;
  const caption='📑 '+label(name)+' — '+data.window.d+'\nЧеков: '+selected.size+' | товаров: '+unique.size+'\n🔴 Минус: '+neg+' | 🟠 Ноль: '+zeros+'\nОстатки магазина: '+stamp(shop.end)+'\nОстатки склада: '+stamp(warehouse.end)+'\nExcel содержит все проданные товары за выбранный день.';
  await sendDocument(chat,filename,dailyWorkbook(table,meta),caption);
 }
 const articleMap=()=>new Map((getArticlesCached()||[]).map(a=>[id(a),a]));
 const aname=(map,a)=>map.get(a)?.Name??map.get(a)?.name??a;
 const barcode=(map,a)=>map.get(a)?.Barcode??map.get(a)?.barcode??'—';
 const quantity=(d,a)=>Number(d.qty[a]??0);
 function productText(s,map,a){
  return ['📦 '+aname(map,a),'Штрихкод: '+barcode(map,a),'🏷 Цена: '+(finite(map.get(a)?.Price??map.get(a)?.price)===null?'нет данных':money(finite(map.get(a)?.Price??map.get(a)?.price))),'',...s.depots.map(d=>label(d.name)+': '+num(quantity(d,a))+' шт. ('+stamp(d.end)+')'),'','Остатки из Provecta; время обновления указано отдельно для каждого магазина.'].join('\n');
 }
 async function search(chat,query){
  const s=snapshot(),map=articleMap(),v=query.trim().toLowerCase();if(v.length<2)return send(chat,'Введите не менее двух символов или штрихкод.');
  const hits=[...map].filter(([a,r])=>[r.Barcode,r.barcode,r.Code,r.code,r.Name,r.name].some(x=>String(x??'').toLowerCase()===v));
  const matches=hits.length?hits:[...map].filter(([a,r])=>String(r.Name??r.name??'').toLowerCase().includes(v));
  if(!matches.length)return send(chat,'В загруженном каталоге ничего не найдено.',inline([[['Искать ещё','search']],back]));
  if(matches.length===1)return send(chat,productText(s,map,matches[0][0]),inline([[['Искать ещё','search']],back]));
  return send(chat,'Найдено: '+matches.length+'. Показано до 10. Выберите товар.',inline([...matches.slice(0,10).map(([a])=>[[aname(map,a).slice(0,60),'product:'+a]]),[['Новый поиск','search']],back]));
 }
 async function stockList(chat,kind){
  const s=snapshot(),map=articleMap(),w=s.depots.find(x=>x.name==='DEPOZIT RISCANI'),rows=[];
  for(const d of s.depots.filter(d=>stores.includes(d.name))){
   const keys=kind==='replenish'?Object.keys(w?.qty||{}):Object.keys(d.qty);
   for(const a of keys){const n=quantity(d,a),available=w?quantity(w,a):0;
    if(kind==='negative'&&n<0||kind==='zero'&&n===0||kind==='one'&&n===1||kind==='replenish'&&n>=0&&n<=1&&available>0)rows.push({d,a,n,available});
   }
  }
  rows.sort((a,b)=>a.n-b.n||b.available-a.available);
  const heading={negative:'🔴 ОТРИЦАТЕЛЬНЫЕ ОСТАТКИ',zero:'🟠 НУЛЕВЫЕ ОСТАТКИ (строки в выгрузке)',one:'🟡 ОСТАЛАСЬ 1 ШТ.',replenish:'🚚 КАНДИДАТЫ НА ПОПОЛНЕНИЕ'}[kind];
  const lines=[heading,'Найдено строк: '+rows.length,'Первые '+Math.min(12,rows.length)+':',''];
  for(const r of rows.slice(0,12))lines.push(label(r.d.name)+' • '+aname(map,r.a).slice(0,100)+' — '+num(r.n)+' шт.'+(kind==='replenish'?' | склад '+num(r.available):''));
  if(kind==='replenish')lines.push('','Это список кандидатов, а не готовое перемещение: ассортиментные ограничения и спрос требуют проверки.');
  lines.push('','Снимок: '+stamp(s.at));return send(chat,lines.join('\n'),inline([back]));
 }
 async function top(chat){
  const data=await docs('today'),lots=await getLots(new Date(data.window.from).toISOString(),new Date(data.window.to).toISOString()),map=articleMap(),signed=new Map(data.docs.map(r=>[id(r.d),r.sign])),qty=new Map();
  for(const l of lots){const sign=signed.get(id(l.Document??l.document)),a=id(l.Article??l.article),n=Math.abs(Number(l.Quantity??l.quantity));if(sign&&a&&Number.isFinite(n))qty.set(a,(qty.get(a)||0)+sign*n)}
  const rows=[...qty].sort((a,b)=>b[1]-a[1]).slice(0,15);
  return send(chat,['🏆 ТОП-15 ТОВАРОВ СЕГОДНЯ (шт., за вычетом возвратов)','',...rows.map(([a,n],i)=>(i+1)+'. '+aname(map,a).slice(0,95)+' — '+num(n)), '', 'Источник: Provecta; '+stamp(Date.now())].join('\n'),inline([back]));
 }
 async function employees(chat){
  const data=await docs('today'),m=new Map();
  for(const r of data.docs.filter(r=>r.sign>0)){const e=r.d.Employee??r.d.employee,k=r.location+'|'+id(e);if(!m.has(k))m.set(k,{e,location:r.location,n:0,amount:0});const x=m.get(k);x.n++;x.amount+=Number(r.d.DebitSum??r.d.PrimaryDebitSum??0)}
  const lines=['👥 КАССИРЫ — СЕГОДНЯ','','По проведённым кассовым чекам (не график смен):',''];
  for(const x of m.values())lines.push(label(data.locations.get(x.location).name)+' • '+(getEmployeeName(x.e)||'ID '+(id(x.e)||'не указан'))+' — '+x.n+' чек., '+money(x.amount));
  return send(chat,lines.join('\n').slice(0,3900),inline([back]));
 }
 async function plans(chat){
  const data=await docs('month'),rows=totals(data),p=await pool.query('SELECT store, target FROM pudra_telegram_plans WHERE month=$1',[data.window.today.slice(0,7)]),targets=new Map(p.rows.map(r=>[r.store,Number(r.target)])),lines=['🎯 ПЛАНЫ НА '+data.window.today.slice(0,7),''];
  const dt=new Date(data.window.today+'T12:00:00Z'),remaining=new Date(Date.UTC(dt.getUTCFullYear(),dt.getUTCMonth()+1,0)).getUTCDate()-dt.getUTCDate()+1;
  for(const r of rows){const t=targets.get(r.name);lines.push(label(r.name)+': '+money(r.amount));if(t>0){const gap=Math.max(0,t-r.amount);lines.push('План '+money(t)+' • '+num(r.amount/t*100)+'%','Осталось '+money(gap)+' • '+money(gap/remaining)+'/день (включая сегодня)')}else lines.push('План не задан');lines.push('')}
  return send(chat,lines.join('\n'),inline(menus.plans));
 }
 async function flags(chat){
  const v=await pool.query('SELECT kind,enabled FROM pudra_telegram_alert_preferences'),m=new Map(v.rows.map(x=>[x.kind,x.enabled]));
  return send(chat,'🔔 Настройки уведомлений\nНажмите для переключения.',inline([...[['negative','Продажи в минус'],['zero','Последняя единица'],['one','Осталась 1 шт.']].map(([k,t])=>[[(m.get(k)===false?'⚪ ':'🟢 ')+t,'toggle:'+k]]),back]));
 }
 async function history(chat){
  const r=await pool.query('SELECT body,created_at FROM pudra_telegram_alert_history ORDER BY created_at DESC LIMIT 8');
  if(!r.rows.length)return send(chat,'Реальных уведомлений в истории пока нет.',inline([back]));
  const lines=['🔔 ПОСЛЕДНИЕ УВЕДОМЛЕНИЯ','',...r.rows.map(x=>stamp(new Date(x.created_at))+'\n'+String(x.body).slice(0,330))];
  return send(chat,lines.join('\n\n').slice(0,3900),inline([back]));
 }
 async function handle(chat,text,callback=false){
  const v=String(text||'').trim();
  try{
   if(v==='🏠 Главное меню'||v==='/menu'||v==='home'){pending.delete(chat);await home(chat);return true}
   if(v==='🔽 Скрыть меню'||v==='/hide'||v==='hide'){pending.delete(chat);await send(chat,'Меню скрыто. Уведомления продолжают поступать. Чтобы вернуть меню, отправьте /menu.',{remove_keyboard:true});return true}
   if(v==='📑 Отчёты'||v==='/report'||v==='daily:choose'){pending.delete(chat);await send(chat,'📑 ДНЕВНОЙ ОТЧЁТ\nВыберите магазин.',dailyButtons());return true}
   if(/^daily:store:[0-3]$/.test(v)){const i=v.split(':')[2];await send(chat,'📑 '+label(stores[Number(i)])+'\nВыберите день.',inline([[['Сегодня','daily:file:'+i+':today'],['Вчера','daily:file:'+i+':yesterday']],[['Другой магазин','daily:choose']],back]));return true}
   if(/^daily:file:[0-3]:(today|yesterday)$/.test(v)){const [, ,i,p]=v.split(':');await dailyReport(chat,Number(i),p);return true}
   if(names[v]){pending.delete(chat);await section(chat,names[v]);return true}
   if(v==='search'||v==='/stock'){pending.set(chat,'search');await send(chat,'Введите название, артикул или штрихкод товара.',inline([back]));return true}
   if(v.startsWith('/stock ')){await search(chat,v.slice(7));return true}
   if(v==='plans:edit'){pending.set(chat,'plan');await send(chat,'Введите план в MDL: номер магазина и сумму.\n1 — Оргеев\n2 — Глодяны\n3 — Бельцы MAFIA\n4 — Бельцы PINK\nПример: 1 1500000',inline([back]));return true}
   if(!callback&&pending.has(chat)&&!v.startsWith('/')){
    const mode=pending.get(chat);pending.delete(chat);
    if(mode==='search'){await search(chat,v);return true}
    if(mode==='plan'){const m=/^([1-4])\s+([0-9 ]+)$/.exec(v);const amount=m?Number(m[2].replace(/ /g,'')):0;if(!m||!Number.isSafeInteger(amount)||amount<1||amount>1e9){await send(chat,'Неверный формат. Нажмите «Установить план» повторно.');return true}const month=day(Date.now()).slice(0,7);await pool.query('INSERT INTO pudra_telegram_plans(month,store,target) VALUES($1,$2,$3) ON CONFLICT(month,store) DO UPDATE SET target=EXCLUDED.target',[month,stores[Number(m[1])-1],amount]);await send(chat,'✅ План сохранён: '+label(stores[Number(m[1])-1])+' — '+money(amount),inline(menus.plans));return true}
   }
   if(/^sales:(today|yesterday|month)$/.test(v)){await report(chat,v.split(':')[1]);return true}
   if(/^analytics:(today|month)$/.test(v)){await report(chat,v.split(':')[1],true);return true}
   if(/^stock:(negative|zero|one|replenish)$/.test(v)){await stockList(chat,v.split(':')[1]);return true}
   if(v.startsWith('product:')){await send(chat,productText(snapshot(),articleMap(),v.slice(8)),inline([[['Новый поиск','search']],back]));return true}
   if(v==='top:today'){await top(chat);return true}
   if(v==='employees:today'){await employees(chat);return true}
   if(v==='plans:show'){await plans(chat);return true}
   if(v==='history'){await history(chat);return true}
   if(v==='alertsettings'){await flags(chat);return true}
   if(/^toggle:(negative|zero|one)$/.test(v)){const k=v.split(':')[1];await pool.query('INSERT INTO pudra_telegram_alert_preferences(kind,enabled) VALUES($1,false) ON CONFLICT(kind) DO UPDATE SET enabled=NOT pudra_telegram_alert_preferences.enabled',[k]);await flags(chat);return true}
   return false;
  }catch(e){console.warn('[Telegram menu] request failed',e?.status||e?.code||'data_unavailable');await send(chat,e?.status===429?'Provecta временно ограничила запросы. Попробуйте снова позднее.':'Не удалось получить подтверждённые данные. Попробуйте позже.');return true}
 }
 return {handle,home};
}
